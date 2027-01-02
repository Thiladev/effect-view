import { Clock, Context, Duration, Effect, Exit, Fiber, HashSet, Latch, Layer, Predicate, Ref, Scope } from "effect"
import { Class, Hook } from "effect-class"


export const ScopeRegistryServiceTypeId: unique symbol = Symbol.for("@effect-view/ScopeRegistryService/ScopeRegistryService")
export type ScopeRegistryServiceTypeId = typeof ScopeRegistryServiceTypeId

export interface ScopeRegistryService {
    readonly [ScopeRegistryServiceTypeId]: ScopeRegistryServiceTypeId

    /** The entries whose scope is not closed. */
    readonly entries: ReadonlySet<ScopeRegistryService.Entry>

    /** Creates a scope, closed after `scopeCommitTimeout` unless it is committed. */
    register(options: ScopeRegistryService.register.Options): ScopeRegistryService.Entry

    /** Keeps the scope open until it is released. Returns `false` if it is already closed, or being closed. */
    commit(entry: ScopeRegistryService.Entry): boolean

    /** Closes the scope after `finalizerExecutionDebounce`, unless it is committed again. */
    release(entry: ScopeRegistryService.Entry): void
}

export declare namespace ScopeRegistryService {
    export interface Options {
        /**
         * How long to wait for the finalizers of a single scope before moving on to the next one, and how long the
         * disposal of the registry waits for the scopes being closed. A finalizer that exceeds it is abandoned: it
         * keeps running in the background but nothing waits for it.
         *
         * @default "5 seconds"
         */
        readonly finalizerTimeout?: Duration.Input
    }
    export namespace register {
        export interface Options {
            readonly finalizerExecutionStrategy: "sequential" | "parallel"
            readonly finalizerExecutionDebounce: Duration.Input
            readonly scopeCommitTimeout: Duration.Input
        }
    }
    export interface Entry {
        readonly scope: Scope.Closeable
        /** In milliseconds. */
        readonly finalizerExecutionDebounce: number
        /** When to close the scope, in milliseconds of the registry's clock. `null` while it is committed. */
        deadline: number | null
        /** Set before the finalizers of the scope run. */
        closed: boolean
    }
}
export const isScopeRegistryService = (u: unknown): u is ScopeRegistryService => Predicate.hasProperty(u, ScopeRegistryServiceTypeId)


/**
 * `register`, `commit` and `release` are called by every component that mounts and unmounts, so they are plain
 * functions over mutable state. Only the sweeper, which runs once per deadline, and the closing of scopes, which runs
 * finalizers, are Effects.
 *
 * `make` starts the sweeper in the current scope. Closing that scope stops it and disposes the registry.
 */
export class ScopeRegistryServiceImpl extends Class.of((options: ScopeRegistryService.Options = {}) => ({
    clock: Clock.Clock,
    /** Opened to wake the sweeper when an entry gets a deadline earlier than the one it is sleeping until. */
    wake: Latch.make(false),
    /** The batches of scopes being closed right now. `dispose` waits for them. */
    closing: Ref.make(HashSet.empty<Fiber.Fiber<unknown, unknown>>()),
    finalizerTimeout: Effect.succeed<Duration.Input>(options.finalizerTimeout ?? "5 seconds"),
})) implements ScopeRegistryService {
    readonly [ScopeRegistryServiceTypeId]: ScopeRegistryServiceTypeId = ScopeRegistryServiceTypeId

    readonly entries = new Set<ScopeRegistryService.Entry>()
    /** The entries with a deadline: the only ones the sweeper has to look at. */
    readonly expiring = new Set<ScopeRegistryService.Entry>()

    /** The deadline the sweeper is currently armed for. `Infinity` when there is nothing to expire. */
    armedAt = Number.POSITIVE_INFINITY

    private wall = this.clock.currentTimeMillisUnsafe()
    private time = this.wall

    override get [Class.init]() {
        return Hook.make(Effect.andThen(
            Effect.addFinalizer(() => this.dispose),
            Effect.forkScoped(this.sweep),
        ))
    }

    /**
     * The registry's own clock, in milliseconds. It follows the wall clock but ignores it going backwards (NTP
     * corrections, the user changing the system time). Deadlines computed from the raw wall clock would otherwise
     * not be reached until it caught up.
     */
    now(): number {
        const wall = this.clock.currentTimeMillisUnsafe()
        this.time += Math.max(0, wall - this.wall)
        this.wall = wall
        return this.time
    }

    register(options: ScopeRegistryService.register.Options): ScopeRegistryService.Entry {
        const entry: ScopeRegistryService.Entry = {
            scope: Scope.makeUnsafe(options.finalizerExecutionStrategy),
            finalizerExecutionDebounce: Duration.toMillis(options.finalizerExecutionDebounce),
            deadline: null,
            closed: false,
        }
        this.entries.add(entry)
        this.expireIn(entry, Duration.toMillis(options.scopeCommitTimeout))
        return entry
    }

    commit(entry: ScopeRegistryService.Entry): boolean {
        if (entry.closed)
            return false
        entry.deadline = null
        this.expiring.delete(entry)
        return true
    }

    release(entry: ScopeRegistryService.Entry): void {
        if (!entry.closed)
            this.expireIn(entry, entry.finalizerExecutionDebounce)
    }

    /**
     * Deadlines are almost always later than the one the sweeper is armed for (they are all `now + constant`), so it
     * is rarely woken up.
     */
    private expireIn(entry: ScopeRegistryService.Entry, delay: number): void {
        entry.deadline = this.now() + delay
        this.expiring.add(entry)
        if (entry.deadline < this.armedAt) {
            this.armedAt = entry.deadline
            this.wake.openUnsafe()
        }
    }

    /**
     * Sleeps until `armedAt`, the earliest deadline anyone has scheduled, unless the latch wakes it earlier because
     * `expireIn` lowered `armedAt`. Reaching the deadline closes the expired entries and looks for the next one.
     *
     * The latch is closed before `armedAt` is read, so a deadline scheduled in between either is the value read, or
     * leaves the latch open for the race below.
     */
    get sweep(): Effect.Effect<never> {
        return this.wake.close.pipe(
            Effect.andThen(Effect.suspend(() => Effect.raceFirst(
                Effect.as(this.sleepUntil(this.armedAt), true),
                Effect.as(this.wake.await, false),
            ))),
            Effect.flatMap(expired => expired
                ? Effect.andThen(this.closeExpired, Effect.sync(() => this.arm()))
                : Effect.void
            ),
            Effect.forever,
        )
    }

    /**
     * Targets the earliest pending deadline. Only needed once a deadline was reached.
     */
    arm(): void {
        this.armedAt = Number.POSITIVE_INFINITY
        for (const entry of this.expiring)
            if (entry.deadline !== null && entry.deadline < this.armedAt)
                this.armedAt = entry.deadline
    }

    sleepUntil(deadline: number): Effect.Effect<void> {
        return deadline === Number.POSITIVE_INFINITY
            ? Effect.never
            : Effect.suspend(() => {
                const remaining = deadline - this.now()
                return remaining > 0 ? Effect.sleep(remaining) : Effect.void
            })
    }

    /** Takes the entries out of the registry, so that they can't be committed any more. */
    private take(entries: Iterable<ScopeRegistryService.Entry>): readonly ScopeRegistryService.Entry[] {
        const taken = Array.from(entries)
        for (const entry of taken) {
            entry.closed = true
            this.entries.delete(entry)
            this.expiring.delete(entry)
        }
        return taken
    }

    get closeExpired(): Effect.Effect<void> {
        return this.closeBatch(Effect.sync(() => {
            const now = this.now()
            return this.take(Array.from(this.expiring).filter(entry => entry.deadline !== null && entry.deadline <= now))
        }))
    }

    /**
     * Closes the scopes of the entries returned by `take` in a fiber of their own, so that the sweeper never
     * waits for (or dies from) a finalizer.
     *
     * `take` removes the entries from the registry, and runs inside that fiber, which starts immediately. So
     * either the fiber never started (nothing was removed and the entries are still registered), or it owns the
     * scopes until they are closed. No interruption of the caller can leave scopes that nobody closes.
     *
     * The fiber is detached from any scope: it is tracked in `closing` so that `dispose` can wait for it, but
     * never for longer than `finalizerTimeout`.
     */
    closeBatch(take: Effect.Effect<Iterable<ScopeRegistryService.Entry>>): Effect.Effect<void> {
        const batch = Effect.withFiber(fiber => Ref.update(this.closing, HashSet.add(fiber))).pipe(
            Effect.andThen(take),
            Effect.flatMap(entries => Effect.forEach(
                entries,
                entry => this.closeWithinTimeout(entry.scope),
                { discard: true },
            )),
            Effect.ensuring(Effect.withFiber(fiber => Ref.update(this.closing, HashSet.remove(fiber)))),
        )

        return Effect.asVoid(Effect.forkDetach(batch, { startImmediately: true }))
    }

    /**
     * Closes a scope, whatever its finalizers do. A failing finalizer must not prevent other scopes from being
     * closed, so failures are logged and swallowed.
     */
    closeSafely(scope: Scope.Closeable): Effect.Effect<void> {
        return Effect.uninterruptible(Scope.close(scope, Exit.void)).pipe(
            Effect.catchCause(cause => Effect.logError("A finalizer of a component scope failed", cause)),
        )
    }

    /**
     * Closes a scope and waits for it, but no longer than `finalizerTimeout`. `closeSafely` is uninterruptible,
     * so it runs in a fiber of its own that is abandoned on timeout instead of being interrupted. This way a
     * finalizer that never completes cannot hold back the rest of its batch.
     */
    closeWithinTimeout(scope: Scope.Closeable): Effect.Effect<void> {
        return Effect.flatMap(
            Effect.forkDetach(this.closeSafely(scope), { startImmediately: true }),
            fiber => Effect.raceFirst(
                Fiber.await(fiber),
                Effect.sleep(this.finalizerTimeout).pipe(
                    Effect.andThen(Effect.logWarning(
                        `A component scope was still being closed after ${Duration.toMillis(this.finalizerTimeout)}ms, moving on without it`
                    )),
                ),
            ),
        )
    }

    /**
     * Closes every registered scope and waits for the scopes being closed.
     */
    get dispose(): Effect.Effect<void> {
        return this.closeBatch(Effect.sync(() => this.take(this.entries))).pipe(
            Effect.andThen(Effect.sync(() => { this.armedAt = Number.POSITIVE_INFINITY })),
            Effect.andThen(this.awaitClosing),
        )
    }

    /**
     * Waits for the scopes being closed, but no longer than `finalizerTimeout`, so that a finalizer that never
     * completes cannot hang the disposal of the runtime.
     */
    get awaitClosing(): Effect.Effect<void> {
        const abandon = Effect.sleep(this.finalizerTimeout).pipe(
            Effect.andThen(Effect.flatMap(Ref.get(this.closing), closing => Effect.logWarning(
                `${HashSet.size(closing)} component scope batch(es) were still being closed after ${Duration.toMillis(this.finalizerTimeout)}ms and were abandoned`
            ))),
        )

        return Effect.raceFirst(
            Effect.flatMap(Ref.get(this.closing), closing => Fiber.awaitAll(closing)),
            abandon,
        )
    }
}


/**
 * Internal Effect service that maintains a registry of scopes associated with React component instances.
 *
 * This service is used internally by the `Component.useScope` hook to manage the lifecycle of component scopes,
 * including tracking active scopes and coordinating their cleanup when components unmount or dependencies change.
 */
export class ScopeRegistry extends Context.Service<ScopeRegistry, ScopeRegistryService>()(
    "@effect-view/ScopeRegistry/ScopeRegistry"
) {}

export const layerWithOptions = (options: ScopeRegistryService.Options): Layer.Layer<ScopeRegistry> => Layer.effect(
    ScopeRegistry,
    ScopeRegistryServiceImpl.make(options),
)
export const layer: Layer.Layer<ScopeRegistry> = layerWithOptions({})
