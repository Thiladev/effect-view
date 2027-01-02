import { Effect, Scope } from "effect"
import { describe, expect, it, vi } from "vitest"
import * as ScopeRegistry from "./ScopeRegistry.js"


const options = (overrides: Partial<ScopeRegistry.ScopeRegistryService.register.Options> = {}): ScopeRegistry.ScopeRegistryService.register.Options => ({
    finalizerExecutionStrategy: "sequential",
    finalizerExecutionDebounce: "20 millis",
    scopeCommitTimeout: "20 millis",
    ...overrides,
})

const size = (registry: ScopeRegistry.ScopeRegistryServiceImpl) => Effect.sync(() => registry.entries.size)

/**
 * Runs `f` with a registry whose sweeper is running, and tracks when scopes get closed.
 */
const withRegistry = <A>(
    f: (
        registry: ScopeRegistry.ScopeRegistryServiceImpl,
        register: (
            options: ScopeRegistry.ScopeRegistryService.register.Options,
            finalizer?: Effect.Effect<void>,
        ) => Effect.Effect<{ closed: () => boolean, entry: ScopeRegistry.ScopeRegistryService.Entry }>,
    ) => Effect.Effect<A, unknown>,
    registryOptions?: ScopeRegistry.ScopeRegistryService.Options,
) => Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const registry = yield* ScopeRegistry.ScopeRegistryServiceImpl.make(registryOptions)
    yield* Effect.sleep("5 millis")

    return yield* f(registry, (options, finalizer) => Effect.gen(function*() {
        const entry = registry.register(options)
        let closed = false
        if (finalizer)
            yield* Scope.addFinalizer(entry.scope, finalizer)
        yield* Scope.addFinalizer(entry.scope, Effect.sync(() => { closed = true }))
        return { closed: () => closed, entry }
    }))
})))

describe("ScopeRegistry", () => {
    it("closes a scope that is never committed after the commit timeout", () => withRegistry(
        (registry, register) => Effect.gen(function*() {
            const probe = yield* register(options())

            yield* Effect.sleep("5 millis")
            expect(probe.closed()).toBe(false)

            yield* Effect.sleep("60 millis")
            expect(probe.closed()).toBe(true)
            expect(yield* size(registry)).toBe(0)
        })
    ))

    it("keeps a committed scope alive and closes it after the debounce once released", () => withRegistry(
        (registry, register) => Effect.gen(function*() {
            const probe = yield* register(options())
            registry.commit(probe.entry)

            yield* Effect.sleep("60 millis")
            expect(probe.closed()).toBe(false)
            expect(yield* size(registry)).toBe(1)

            registry.release(probe.entry)
            yield* Effect.sleep("60 millis")
            expect(probe.closed()).toBe(true)
            expect(yield* size(registry)).toBe(0)
        })
    ))

    it("cancels a pending release when the scope is committed again", () => withRegistry(
        (registry, register) => Effect.gen(function*() {
            const probe = yield* register(options())
            registry.commit(probe.entry)
            registry.release(probe.entry)
            registry.commit(probe.entry)

            yield* Effect.sleep("60 millis")
            expect(probe.closed()).toBe(false)
            expect(yield* size(registry)).toBe(1)
        })
    ))

    it("wakes the sweeper for a deadline earlier than the one it is sleeping until", () => withRegistry(
        (_registry, register) => Effect.gen(function*() {
            const late = yield* register(options({ scopeCommitTimeout: "10 seconds" }))
            yield* Effect.sleep("10 millis")
            const early = yield* register(options({ scopeCommitTimeout: "20 millis" }))

            yield* Effect.sleep("70 millis")
            expect(early.closed()).toBe(true)
            expect(late.closed()).toBe(false)
        })
    ))

    it("wakes an idle sweeper when the first entry is registered", () => withRegistry(
        (_registry, register) => Effect.gen(function*() {
            yield* Effect.sleep("20 millis")
            const probe = yield* register(options())

            yield* Effect.sleep("70 millis")
            expect(probe.closed()).toBe(true)
        })
    ))

    it("closes every registered scope when the registry is disposed", async () => {
        const closed: boolean[] = []

        await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
            const registry = yield* ScopeRegistry.ScopeRegistryServiceImpl.make()
            yield* Effect.sleep("5 millis")

            for (let i = 0; i < 3; i++) {
                const entry = registry.register(options({ scopeCommitTimeout: "10 seconds" }))
                const index = closed.push(false) - 1
                yield* Scope.addFinalizer(entry.scope, Effect.sync(() => { closed[index] = true }))
            }
        })))

        expect(closed).toEqual([true, true, true])
    })

    it("keeps closing scopes after a finalizer dies", () => withRegistry(
        (_registry, register) => Effect.gen(function*() {
            yield* register(options(), Effect.die("boom"))
            yield* Effect.sleep("1 second")

            const probe = yield* register(options())
            yield* Effect.sleep("80 millis")
            expect(probe.closed()).toBe(true)
        })
    ))

    it("does not make a scope wait for a slow finalizer of an earlier batch", () => withRegistry(
        (_registry, register) => Effect.gen(function*() {
            yield* register(options(), Effect.sleep("500 millis"))
            yield* Effect.sleep("40 millis")

            const probe = yield* register(options())
            yield* Effect.sleep("100 millis")
            expect(probe.closed()).toBe(true)
        })
    ))

    it("does not let a finalizer that never completes hold back later scopes", () => withRegistry(
        (_registry, register) => Effect.gen(function*() {
            yield* register(options(), Effect.never)
            yield* Effect.sleep("40 millis")

            const probe = yield* register(options())
            yield* Effect.sleep("100 millis")
            expect(probe.closed()).toBe(true)
        }),
        { finalizerTimeout: "50 millis" },
    ))

    it("does not let a finalizer that never completes hold back the rest of its batch", () => withRegistry(
        (registry, register) => Effect.gen(function*() {
            // One of the scopes hangs. The order they are closed in is not defined, so there are enough of them
            // for the hanging one not to be last.
            const hanging = yield* register(options({ scopeCommitTimeout: "10 seconds" }), Effect.never)
            const probes: Effect.Success<ReturnType<typeof register>>[] = []
            for (let i = 0; i < 8; i++)
                probes.push(yield* register(options({ scopeCommitTimeout: "10 seconds" })))

            // Expire them all at once, while the sweeper sleeps, so that they end up in the same batch.
            for (const { entry } of [hanging, ...probes])
                entry.deadline = registry.now()
            yield* registry.closeExpired
            yield* registry.awaitClosing

            expect(probes.every(probe => probe.closed())).toBe(true)
        }),
        { finalizerTimeout: "30 millis" },
    ))

    it("does not hang the disposal because of a finalizer that never completes", async () => {
        const started = Date.now()

        await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
            const registry = yield* ScopeRegistry.ScopeRegistryServiceImpl.make({ finalizerTimeout: "50 millis" })
            yield* Effect.sleep("5 millis")

            const entry = registry.register(options({ scopeCommitTimeout: "10 seconds" }))
            yield* Scope.addFinalizer(entry.scope, Effect.never)
        })))

        expect(Date.now() - started).toBeLessThan(1000)
    }, 3000)

    it("still expires scopes after the wall clock jumps backwards", () => withRegistry(
        (_registry, register) => Effect.gen(function*() {
            const probe = yield* register(options())

            const realNow = Date.now.bind(Date)
            const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() - 3_600_000)
            try {
                yield* Effect.sleep("150 millis")
                expect(probe.closed()).toBe(true)
            }
            finally {
                spy.mockRestore()
            }
        })
    ))

    it("does not rescan the registry on every lifecycle event when they are spread out", () => withRegistry(
        (registry, register) => Effect.gen(function*() {
            let scans = 0
            const arm = registry.arm.bind(registry)
            registry.arm = () => {
                scans++
                arm()
            }

            const probes: Effect.Success<ReturnType<typeof register>>[] = []
            for (let i = 0; i < 300; i++) {
                probes.push(yield* register(options({ scopeCommitTimeout: "10 seconds" })))
                yield* Effect.yieldNow
            }
            for (const probe of probes) {
                registry.commit(probe.entry)
                yield* Effect.yieldNow
            }
            for (const probe of probes) {
                registry.release(probe.entry)
                yield* Effect.yieldNow
            }

            expect(scans).toBeLessThan(30)

            yield* Effect.sleep("100 millis")
            expect(probes.every(probe => probe.closed())).toBe(true)
            expect(yield* size(registry)).toBe(0)
        })
    ))

    it("closes the scopes registered before the sweeper had a chance to start", async () => {
        let closed = false

        await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
            const registry = yield* ScopeRegistry.ScopeRegistryServiceImpl.make()
            const entry = registry.register(options())
            yield* Scope.addFinalizer(entry.scope, Effect.sync(() => { closed = true }))
        })))

        expect(closed).toBe(true)
    })

    it("can't commit a scope that is being closed", () => withRegistry(
        (registry, register) => Effect.gen(function*() {
            let finished = false
            const probe = yield* register(options(), Effect.andThen(
                Effect.sleep("200 millis"),
                Effect.sync(() => { finished = true }),
            ))
            yield* Effect.sleep("60 millis")
            expect(probe.entry.closed).toBe(true)
            expect(finished).toBe(false)
            expect(registry.commit(probe.entry)).toBe(false)
            registry.release(probe.entry)
            expect(registry.expiring.size).toBe(0)
        })
    ))
})
