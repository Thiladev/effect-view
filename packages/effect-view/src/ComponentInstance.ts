import { Context, Scope } from "effect"
import * as React from "react"
import type * as Component from "./Component.js"
import * as Refreshable from "./Refreshable.js"


/**
 * What a mounted component remembers between its renders, besides its React state: the function components of the
 * children it uses. Internal.
 *
 * It is a plain object and not React hooks, so that `Component.bind` can be yielded anywhere in a body, including in
 * conditions and loops.
 */
export class ComponentInstance {
    private readonly children = new Map<Component.ComponentImpl.Any, Child[]>()
    private renders = 0
    readonly refresh = new ChildrenRefresh(this.children)
    private body: {
        readonly input: Context.Context<any>
        readonly scope: Scope.Scope
        readonly context: Context.Context<any>
    } | null = null

    /** To be called once by every render, before `bind`. */
    startRender(): void {
        this.renders++
    }

    /**
     * The context the body of the component runs with. It is the same object as long as `input` and `scope` are, which
     * makes the comparison of the services of the children immediate.
     */
    contextOf<R>(input: Context.Context<R>, scope: Scope.Scope): Context.Context<R | Scope.Scope> {
        if (this.body?.input !== input || this.body.scope !== scope)
            this.body = {
                input,
                scope,
                context: input.pipe(
                    Context.add(Scope.Scope, scope),
                    Context.add(CurrentComponentInstance, this),
                ),
            }

        return this.body.context
    }

    /**
     * The function component of a child for the services of `context`. It is a different one when a reactive service
     * changes, which makes React mount the child again.
     */
    bind<P extends {}, A extends React.ReactNode, E, R, F extends Component.Component.Signature>(
        component: Component.ComponentImpl<P, A, E, R, F>,
        context: Context.Context<R>,
    ): F {
        const bound = this.children.get(component) ?? this.takeOver(component) ?? []
        const existing = bound.find(child => hasSameReactiveServices(
            child.contextRef.current,
            context,
            component.nonReactiveTags,
        ))

        if (existing && !isStale(component, existing)) {
            existing.contextRef.current = context
            existing.usedAt = this.renders
            return existing.functionComponent as F
        }

        const child = makeChild(component, context, this.renders)
        this.children.set(component, [...bound.filter(other => other !== existing), child])
        this.forgetUnused()
        this.refresh.watch(component)
        return child.functionComponent as F
    }

    /**
     * Forgets the function components that are not used any more: those of previous services, and those of components
     * created inside of the body, which are never used again after the render that created them.
     */
    private forgetUnused(): void {
        for (const [component, bound] of this.children) {
            const used = bound.filter(child => this.renders - child.usedAt <= maxUnusedRenders)
            if (used.length === 0)
                this.children.delete(component)
            else if (used.length < bound.length)
                this.children.set(component, used)
        }
    }

    /**
     * Development only: gives `component` the children of the descriptor it replaces after an update of its module, so
     * that they keep their state.
     */
    private takeOver(component: Component.ComponentImpl.Any): Child[] | undefined {
        if (!Refreshable.isRefreshable(component))
            return undefined

        for (const [previous, bound] of this.children) {
            if (
                Refreshable.isRefreshable(previous) &&
                previous[Refreshable.RefreshableTypeId] === component[Refreshable.RefreshableTypeId] &&
                previous[Refreshable.RevisionTypeId] < component[Refreshable.RevisionTypeId] &&
                bound.every(child => child.usedAt !== this.renders)
            ) {
                this.children.delete(previous)
                this.children.set(component, bound)
                return bound
            }
        }
        return undefined
    }
}

/**
 * Development only: renders a component again when the hooks of one of its children change, for `bind` to replace the
 * function component of the child. It does nothing when no child has a refresh cell.
 */
class ChildrenRefresh {
    private readonly cells = new Map<Refreshable.Cell, () => void>()
    private onChange: (() => void) | null = null
    private resets = 0

    constructor(private readonly children: ReadonlyMap<Component.ComponentImpl.Any, readonly Child[]>) {}

    readonly getSnapshot = (): number => this.resets

    readonly subscribe = (onChange: () => void): (() => void) => {
        this.onChange = onChange
        for (const component of this.children.keys())
            this.watch(component)
        // A child may have changed between the render and the subscription.
        this.check()

        return () => {
            this.onChange = null
            for (const unsubscribe of this.cells.values())
                unsubscribe()
            this.cells.clear()
        }
    }

    watch(component: Component.ComponentImpl.Any): void {
        if (!this.onChange || !Refreshable.isRefreshable(component))
            return

        const cell = component[Refreshable.RefreshableTypeId]
        if (!this.cells.has(cell))
            this.cells.set(cell, cell.subscribe(this.check))
    }

    private readonly check = (): void => {
        for (const [component, children] of this.children) {
            if (children.some(child => isStale(component, child))) {
                this.resets++
                this.onChange?.()
                return
            }
        }
    }
}

interface Child {
    readonly contextRef: { current: Context.Context<any> }
    readonly functionComponent: Component.Component.Signature
    /** The `resetRevision` of the refresh cell of the component when it was made. */
    readonly resetRevision: number | undefined
    /** The last render of the parent that used it. */
    usedAt: number
}

/**
 * How many renders of the parent a function component may be unused for before it is forgotten. Forgetting one that is
 * still mounted would make it lose its state, and React may render a few times with other services, then discard these
 * renders.
 */
const maxUnusedRenders = 10

/** The instance of the component whose body is running. Internal: it is not part of the requirements of an Effect. */
export class CurrentComponentInstance extends Context.Service<CurrentComponentInstance, ComponentInstance>()(
    "@effect-view/ComponentInstance/CurrentComponentInstance"
) {}

/** The instance of `component`, which is rendering. */
export const useComponentInstance = (component: Component.Component.Any): ComponentInstance => {
    const [instance] = React.useState(() => new ComponentInstance())

    // Development only. A component without a cell does not follow the changes of hooks of its children.
    if (Refreshable.isRefreshable(component)) {
        const { subscribe, getSnapshot } = instance.refresh
        // biome-ignore lint/correctness/useHookAtTopLevel: a descriptor either has a cell or not for its whole life
        React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    instance.startRender()
    return instance
}


const makeChild = (
    component: Component.ComponentImpl.Any,
    context: Context.Context<any>,
    usedAt: number,
): Child => {
    const contextRef = { current: context }
    const f = component.asFunctionComponent(contextRef)
    component.setFunctionComponentName(f)

    return {
        contextRef,
        functionComponent: component.transformFunctionComponent(f),
        resetRevision: getResetRevision(component),
        usedAt,
    }
}

const getResetRevision = (component: Component.ComponentImpl.Any): number | undefined => Refreshable.isRefreshable(component)
    ? component[Refreshable.RefreshableTypeId].getSnapshot().resetRevision
    : undefined

/** Development only: whether the hooks of the component changed since `child` was made. */
const isStale = (component: Component.ComponentImpl.Any, child: Child): boolean => child.resetRevision !== getResetRevision(component)


const hasSameReactiveServices = (
    self: Context.Context<any>,
    that: Context.Context<any>,
    nonReactiveTags: readonly Context.Key<any, any>[],
): boolean => {
    if (self === that)
        return true

    const a = self.mapUnsafe
    const b = that.mapUnsafe
    if (a === b)
        return true
    if (reactiveSize(a, nonReactiveTags) !== reactiveSize(b, nonReactiveTags))
        return false

    for (const [key, value] of a) {
        if ((b.get(key) !== value || (value === undefined && !b.has(key))) && !nonReactiveTags.some(tag => tag.key === key))
            return false
    }
    return true
}

const reactiveSize = (services: ReadonlyMap<string, unknown>, nonReactiveTags: readonly Context.Key<any, any>[]): number =>
    services.size - new Set(nonReactiveTags.map(tag => tag.key).filter(key => services.has(key))).size
