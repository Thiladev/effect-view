import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Context, type Duration, Effect, Layer, ManagedRuntime } from "effect"
import * as React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as Async from "./Async.js"
import * as Component from "./Component.js"
import * as ComponentInstance from "./ComponentInstance.js"
import * as Memoized from "./Memoized.js"
import * as ReactRuntime from "./ReactRuntime.js"
import * as Refreshable from "./Refreshable.js"
import * as ScopeRegistry from "./ScopeRegistry.js"


class ValueService extends Context.Service<ValueService, { readonly value: string }>()("ValueService") {}

class ParentService extends Context.Service<ParentService, { readonly prefix: string }>()("ParentService") {}

afterEach(() => {
    vi.useRealTimers()
})

const renderAsync = async (ui: React.ReactElement) => {
    let view!: ReturnType<typeof render>
    await act(async () => { view = render(ui) })
    return view
}

describe("Component", () => {
    it("provides a layer once per mounted component instance", async () => {
        const setup = vi.fn()
        const cleanup = vi.fn()
        const serviceLayer = Layer.effect(ValueService, Effect.gen(function*() {
            const parent = yield* ParentService
            yield* Effect.sync(setup)
            yield* Effect.addFinalizer(() => Effect.sync(cleanup))
            return { value: `${parent.prefix} value` }
        }))
        const runtime = ReactRuntime.make(Layer.succeed(ParentService, { prefix: "provided" }))

        const Probe = Component.make("ProvidedServiceProbe")(function*() {
            const service = yield* ValueService
            return <div>{service.value}</div>
        }).pipe(
            Component.provide(serviceLayer),
            Component.withContext(runtime.context),
        )

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe />
            </ReactRuntime.Provider>
        )

        expect(await screen.findByText("provided value")).toBeTruthy()
        expect(setup).toHaveBeenCalledTimes(1)

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe />
            </ReactRuntime.Provider>
        )

        expect(await screen.findByText("provided value")).toBeTruthy()
        expect(setup).toHaveBeenCalledTimes(1)

        view.unmount()
        await waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1))
    })

    it("does not rerun useOnMount across rerenders after Strict Mode initialization", async () => {
        const onMount = vi.fn(() => Effect.succeed("mounted"))
        const runtime = ReactRuntime.make(Layer.empty)

        const Probe = Component.make("UseOnMountProbe")(function*() {
            const value = yield* Component.useOnMount(onMount)
            return <div>{value}</div>
        }).pipe(
            Component.withContext(runtime.context)
        )

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe />
            </ReactRuntime.Provider>
        )

        await screen.findByText("mounted")
        expect(onMount).toHaveBeenCalledTimes(2)

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe />
            </ReactRuntime.Provider>
        )
        expect(await screen.findByText("mounted")).toBeTruthy()
        expect(onMount).toHaveBeenCalledTimes(2)

        view.unmount()
    })

    it("recomputes useOnChange only when dependencies change", async () => {
        const onChange = vi.fn((value: number) => Effect.succeed(`value:${value}`))
        const runtime = ReactRuntime.make(Layer.empty)

        const Probe = Component.make("UseOnChangeProbe")(function*(props: { readonly value: number }) {
            const result = yield* Component.useOnChange(() => onChange(props.value), [props.value], {
                finalizerExecutionDebounce: 0,
            })

            return <div>{result}</div>
        }).pipe(
            Component.withContext(runtime.context)
        )

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value={1} />
            </ReactRuntime.Provider>
        )

        await screen.findByText("value:1")
        expect(onChange).toHaveBeenCalledTimes(2)

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value={1} />
            </ReactRuntime.Provider>
        )

        expect(await screen.findByText("value:1")).toBeTruthy()
        expect(onChange).toHaveBeenCalledTimes(2)

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value={2} />
            </ReactRuntime.Provider>
        )

        await screen.findByText("value:2")
        expect(onChange).toHaveBeenCalledTimes(4)

        view.unmount()
    })

    it("closes the previous scope on dependency changes and unmount", async () => {
        const cleanup = vi.fn()
        const runtime = ReactRuntime.make(Layer.empty)

        const Probe = Component.make("ScopeCleanupProbe")(function*(props: { readonly value: string }) {
            const result = yield* Component.useOnChange(
                () => Effect.gen(function*() {
                    yield* Effect.addFinalizer(() => Effect.sync(() => cleanup(props.value)))
                    return props.value
                }),
                [props.value],
                { finalizerExecutionDebounce: 0 },
            )

            return <div>{result}</div>
        }).pipe(
            Component.withContext(runtime.context)
        )

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value="first" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("first")
        expect(cleanup).not.toHaveBeenCalled()

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value="second" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("second")
        await waitFor(() => expect(cleanup).toHaveBeenCalledWith("first"))
        expect(cleanup).toHaveBeenCalledTimes(1)

        view.unmount()

        await waitFor(() => expect(cleanup).toHaveBeenCalledWith("second"))
        expect(cleanup).toHaveBeenCalledTimes(2)
    })

    it("runs useReactEffect setup and cleanup when dependencies change", async () => {
        const lifecycle = vi.fn<(message: string) => void>()
        const runtime = ReactRuntime.make(Layer.empty)

        const Probe = Component.make("UseReactEffectProbe")(function*(props: { readonly value: string }) {
            yield* Component.useReactEffect(() =>
                Effect.gen(function*() {
                    yield* Effect.sync(() => lifecycle(`mount:${props.value}`))
                    yield* Effect.addFinalizer(() => Effect.sync(() => lifecycle(`cleanup:${props.value}`)))
                }),
            [props.value])

            return <div>{props.value}</div>
        }).pipe(
            Component.withContext(runtime.context)
        )

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value="first" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("first")
        await waitFor(() => expect(lifecycle).toHaveBeenCalledWith("mount:first"))

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value="second" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("second")
        await waitFor(() => expect(lifecycle).toHaveBeenCalledWith("cleanup:first"))
        await waitFor(() => expect(lifecycle).toHaveBeenCalledWith("mount:second"))

        view.unmount()

        await waitFor(() => expect(lifecycle).toHaveBeenCalledWith("cleanup:second"))
        expect(lifecycle.mock.calls.map(([message]) => message)).toEqual([
            "mount:first",
            "cleanup:first",
            "mount:first",
            "cleanup:first",
            "mount:second",
            "cleanup:second",
        ])
    })

    it("keeps useCallbackSync stable until dependencies change", async () => {
        const runtime = ReactRuntime.make(Layer.empty)
        const seenCallbacks: Array<(value: number) => string> = []

        const Probe = Component.make("UseCallbackSyncProbe")(function*(props: { readonly prefix: string }) {
            const callback = yield* Component.useCallbackSync(
                (value: number) => Effect.succeed(`${props.prefix}:${value}`),
                [props.prefix],
            )

            yield* Component.useOnMount(() => Effect.sync(() => {
                seenCallbacks.push(callback)
            }))

            React.useEffect(() => {
                seenCallbacks.push(callback)
            }, [callback])

            return <div>{callback(1)}</div>
        }).pipe(
            Component.withContext(runtime.context)
        )

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe prefix="a" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("a:1")
        const initialLength = seenCallbacks.length
        const initialCallback = seenCallbacks.at(-1)
        expect(initialCallback?.(2)).toBe("a:2")

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe prefix="a" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("a:1")
        expect(seenCallbacks).toHaveLength(initialLength)

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe prefix="b" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("b:1")
        await waitFor(() => expect(seenCallbacks.length).toBeGreaterThan(initialLength))
        expect(seenCallbacks.at(-1)).not.toBe(initialCallback)
        expect(seenCallbacks.at(-1)?.(2)).toBe("b:2")

        view.unmount()
    })

    it("delays cleanup according to finalizerExecutionDebounce", async () => {
        const cleanup = vi.fn()
        const runtime = ReactRuntime.make(Layer.empty)

        const Probe = Component.make("DebouncedCleanupProbe")(function*(props: { readonly value: string }) {
            const result = yield* Component.useOnChange(
                () => Effect.gen(function*() {
                    yield* Effect.addFinalizer(() => Effect.sync(() => cleanup(props.value)))
                    return props.value
                }),
                [props.value],
                { finalizerExecutionDebounce: "20 millis" },
            )

            return <div>{result}</div>
        }).pipe(
            Component.withContext(runtime.context)
        )

        // Fake timers must be installed before anything starts a timer: a real timer started earlier (the registry's
        // sweeper sleeping until a deadline) would never be advanced by the fake clock.
        vi.useFakeTimers()

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value="first" />
            </ReactRuntime.Provider>
        )

        await vi.advanceTimersByTimeAsync(1)
        expect(screen.getByText("first")).toBeTruthy()

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe value="second" />
            </ReactRuntime.Provider>
        )

        expect(screen.getByText("second")).toBeTruthy()
        expect(cleanup).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(19)
        expect(cleanup).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        expect(cleanup).toHaveBeenCalledWith("first")

        view.unmount()
        await vi.advanceTimersByTimeAsync(20)
        expect(cleanup).toHaveBeenCalledWith("second")
        vi.useRealTimers()
    })

    it("does not remount a component when only nonReactiveTags change", async () => {
        const mounts = vi.fn()
        const unmounts = vi.fn()
        const runtime = ReactRuntime.make(Layer.empty)

        const SubComponent = Component.make("NonReactiveSubComponent")(function*() {
            const service = yield* ValueService
            const [count, setCount] = React.useState(0)

            yield* Component.useOnMount(() => Effect.gen(function*() {
                yield* Effect.sync(() => mounts())
                yield* Effect.addFinalizer(() => Effect.sync(() => unmounts()))
            }))

            return <button type="button" onClick={() => setCount(value => value + 1)}>{`${service.value}:${count}`}</button>
        }).pipe(
            Component.withOptions({
                nonReactiveTags: [...Component.defaultOptions.nonReactiveTags, ValueService],
            })
        )

        const Parent = Component.make("NonReactiveParent")(function*(props: { readonly value: string }) {
            const serviceLayer = React.useMemo(
                () => Layer.succeed(ValueService, { value: props.value }),
                [props.value],
            )
            const context = yield* Component.useLayer(serviceLayer, {
                finalizerExecutionDebounce: 0,
            })
            const Child = yield* Effect.provide(SubComponent.bind, context)

            return <Child />
        }).pipe(
            Component.withContext(runtime.context)
        )

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Parent value="first" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("first:0")
        const initialMounts = mounts.mock.calls.length
        expect(initialMounts).toBeGreaterThan(0)
        expect(unmounts).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole("button", { name: "first:0" }))
        await screen.findByText("first:1")

        view.rerender(
            <ReactRuntime.Provider runtime={runtime}>
                <Parent value="second" />
            </ReactRuntime.Provider>
        )

        await screen.findByText("second:1")
        expect(mounts).toHaveBeenCalledTimes(initialMounts)
        expect(unmounts).not.toHaveBeenCalled()

        view.unmount()
        await waitFor(() => expect(unmounts).toHaveBeenCalledTimes(1))
    })

    it("does not commit effects or retain registered scopes for a discarded Suspense render", async () => {
        const setup = vi.fn()
        const runtime = ReactRuntime.make(Layer.empty)
        const managed = ManagedRuntime.make(ReactRuntime.preludeLayer)
        const effectRuntime = await managed.context()
        const scopeRegistry = Context.get(effectRuntime, ScopeRegistry.ScopeRegistry)
        const pending = new Promise<void>(() => {})

        const Probe = Component.make("DiscardedSuspenseProbe")(function*() {
            yield* Component.useReactEffect(() => Effect.sync(setup), [])
            React.use(pending)
            return <div>committed</div>
        }).pipe(
            Component.withOptions({ scopeCommitTimeout: "10 millis" }),
            Component.withContext(runtime.context)
        )

        let view!: ReturnType<typeof render>
        await act(async () => {
            view = render(
                <React.Suspense fallback={<div>fallback</div>}>
                    <runtime.context.Provider value={effectRuntime}>
                        <Probe />
                    </runtime.context.Provider>
                </React.Suspense>
            )
        })

        try {
            await screen.findByText("fallback")
            expect(setup).not.toHaveBeenCalled()
            await waitFor(() => expect(scopeRegistry.entries.size).toBe(0))
        }
        finally {
            view.unmount()
            await managed.dispose()
        }
    })

    it("keeps committed scopes alive without heartbeats", async () => {
        const acquisitions = vi.fn()
        const releases = vi.fn()
        const runtime = ReactRuntime.make(Layer.empty)
        const managed = ManagedRuntime.make(ReactRuntime.preludeLayer)
        const effectRuntime = await managed.context()
        const scopeRegistry = Context.get(effectRuntime, ScopeRegistry.ScopeRegistry)

        const Probe = Component.make("CommittedScopeProbe")(function*() {
            yield* Component.useOnMount(() => Effect.gen(function*() {
                yield* Effect.sync(acquisitions)
                yield* Effect.addFinalizer(() => Effect.sync(releases))
            }))

            return <div>committed</div>
        }).pipe(
            Component.withOptions({
                finalizerExecutionDebounce: "10 millis",
                scopeCommitTimeout: "10 millis",
            }),
            Component.withContext(runtime.context),
        )

        const view = render(
            <runtime.context.Provider value={effectRuntime}>
                <Probe />
            </runtime.context.Provider>
        )

        await screen.findByText("committed")
        await waitFor(() => expect(releases).toHaveBeenCalledTimes(acquisitions.mock.calls.length - 1))
        await new Promise(resolve => setTimeout(resolve, 30))

        expect(scopeRegistry.entries.size).toBe(1)
        expect(releases).toHaveBeenCalledTimes(acquisitions.mock.calls.length - 1)

        view.unmount()
        await waitFor(() => expect(releases).toHaveBeenCalledTimes(acquisitions.mock.calls.length))
        await waitFor(() => expect(scopeRegistry.entries.size).toBe(0))
        await managed.dispose()
    })

    it("does not expire a scope while a descendant is suspended past the finalizer debounce", async () => {
        const runtime = ReactRuntime.make(Layer.empty)
        let resolve!: () => void
        const pending = new Promise<void>(complete => {
            resolve = complete
        })

        const Suspended = () => {
            React.use(pending)
            return <div>committed</div>
        }

        let view!: ReturnType<typeof render>
        await act(async () => {
            view = render(
                <ReactRuntime.AsyncProvider runtime={runtime} fallback={<div>fallback</div>}>
                    <Suspended />
                </ReactRuntime.AsyncProvider>
            )
        })

        try {
            await screen.findByText("fallback")
            await new Promise(resolve => setTimeout(resolve, 150))
            await act(async () => {
                resolve()
                await pending
            })
            await screen.findByText("committed")
        }
        finally {
            view.unmount()
        }
    })

    it("clears ScopeRegistry after a suspended render retries, commits, and unmounts", async () => {
        const lifecycle = vi.fn<(message: string) => void>()
        const runtime = ReactRuntime.make(Layer.empty)
        const managed = ManagedRuntime.make(ReactRuntime.preludeLayer)
        const effectRuntime = await managed.context()
        const scopeRegistry = Context.get(effectRuntime, ScopeRegistry.ScopeRegistry)
        let resolve!: () => void
        const pending = new Promise<void>(complete => {
            resolve = complete
        })

        const Probe = Component.make("RetriedSuspenseProbe")(function*() {
            React.use(pending)
            yield* Component.useReactEffect(() => Effect.gen(function*() {
                yield* Effect.sync(() => lifecycle("mount"))
                yield* Effect.addFinalizer(() => Effect.sync(() => lifecycle("cleanup")))
            }), [])
            return <div>committed</div>
        }).pipe(
            Component.withOptions({ scopeCommitTimeout: "10 millis" }),
            Component.withContext(runtime.context)
        )

        let view!: ReturnType<typeof render>
        await act(async () => {
            view = render(
                <React.Suspense fallback={<div>fallback</div>}>
                    <runtime.context.Provider value={effectRuntime}>
                        <Probe />
                    </runtime.context.Provider>
                </React.Suspense>
            )
        })

        try {
            await screen.findByText("fallback")
            await act(async () => {
                resolve()
                await pending
            })
            await screen.findByText("committed")
            await waitFor(() => expect(lifecycle).toHaveBeenCalledWith("mount"))

            view.unmount()
            await waitFor(() => expect(scopeRegistry.entries.size).toBe(0))
            expect(lifecycle.mock.calls.filter(([message]) => message === "mount")).toHaveLength(2)
            expect(lifecycle.mock.calls.filter(([message]) => message === "cleanup")).toHaveLength(2)
        }
        finally {
            view.unmount()
            await managed.dispose()
        }
    })

    it("refreshes a registered body while preserving or resetting local state", async () => {
        const runtime = ReactRuntime.make(Layer.empty)

        const makeProbe = (label: string) => Component.make("RefreshProbe")(function*() {
            const [count, setCount] = React.useState(0)
            return <button type="button" onClick={() => setCount(value => value + 1)}>{label}:{count}</button>
        })
        const original = makeProbe("old")
        const cell = Refreshable.makeCell(original, "hooks", false)
        Refreshable.attach(original, cell)

        const Probe = Component.withContext(original, runtime.context)
        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Probe />
            </ReactRuntime.Provider>
        )

        fireEvent.click(await screen.findByRole("button"))
        expect(screen.getByRole("button").textContent).toBe("old:1")

        await act(async () => {
            cell.update(makeProbe("compatible"), "hooks", false)
            await Promise.resolve()
        })
        expect(screen.getByRole("button").textContent).toBe("compatible:1")

        await act(async () => {
            cell.update(makeProbe("reset"), "changed-hooks", false)
            await Promise.resolve()
        })
        expect(screen.getByRole("button").textContent).toBe("reset:0")

        view.unmount()
    })

    it("refreshes a component derived from a registered descriptor, which keeps its own traits", async () => {
        const runtime = ReactRuntime.make(Layer.empty)

        const makeBase = (label: string) => Component.make("RefreshAsyncBase")(function*() {
            yield* Effect.sleep("5 millis")
            return <div>{label}</div>
        })
        const base = makeBase("one")
        const cell = Refreshable.makeCell(base, "hooks", false)
        Refreshable.attach(base, cell)

        // Derived in a statement of its own, which the Vite plugin does not register.
        const Page = Component.withContext(base.pipe(Async.async), runtime.context)

        let view!: ReturnType<typeof render>
        await act(async () => {
            view = render(
                <ReactRuntime.Provider runtime={runtime}>
                    <Page fallback={<i>loading</i>} />
                </ReactRuntime.Provider>
            )
        })
        expect(await screen.findByText("one")).toBeTruthy()

        await act(async () => {
            cell.update(makeBase("two"), "hooks", false)
            await Promise.resolve()
        })
        expect(await screen.findByText("two")).toBeTruthy()

        view.unmount()
    })

    it("refreshes a child used with .bind, and remounts only the child when its hooks change", async () => {
        const runtime = ReactRuntime.make(Layer.empty)

        const makeChild = (label: string) => Component.make("RefreshChild")(function*() {
            const [count, setCount] = React.useState(0)
            return <button type="button" aria-label="child" onClick={() => setCount(value => value + 1)}>{label}:{count}</button>
        })
        const makeChildWithMoreHooks = (label: string) => Component.make("RefreshChild")(function*() {
            const [count, setCount] = React.useState(0)
            const [suffix] = React.useState("!")
            return <button type="button" aria-label="child" onClick={() => setCount(value => value + 1)}>{label}:{count}{suffix}</button>
        })
        const child = makeChild("one")
        const cell = Refreshable.makeCell(child, "one hook", false)
        Refreshable.attach(child, cell)

        const parent = Component.make("RefreshParent")(function*() {
            const [count, setCount] = React.useState(0)
            const Child = yield* child.bind

            return <>
                <button type="button" aria-label="parent" onClick={() => setCount(value => value + 1)}>parent:{count}</button>
                <Child />
            </>
        })
        // Only a parent with a cell follows the changes of hooks of its children.
        const Parent = Refreshable.attach(parent, Refreshable.makeCell(parent, "one hook", false)).pipe(
            Component.withContext(runtime.context),
        )

        const view = await renderAsync(
            <ReactRuntime.Provider runtime={runtime}>
                <Parent />
            </ReactRuntime.Provider>
        )

        fireEvent.click(await screen.findByLabelText("parent"))
        fireEvent.click(screen.getByLabelText("child"))
        expect(screen.getByLabelText("parent").textContent).toBe("parent:1")
        expect(screen.getByLabelText("child").textContent).toBe("one:1")

        await act(async () => {
            cell.update(makeChild("two"), "one hook", false)
            await Promise.resolve()
        })
        expect(screen.getByLabelText("child").textContent).toBe("two:1")

        await act(async () => {
            cell.update(makeChildWithMoreHooks("three"), "two hooks", false)
            await Promise.resolve()
        })
        expect(screen.getByLabelText("child").textContent).toBe("three:0!")
        expect(screen.getByLabelText("parent").textContent).toBe("parent:1")

        view.unmount()
    })

    describe("bind", () => {
        const makeCounter = (name: string) => Component.make(name)(function*(props: { readonly id: string }) {
            const { value } = yield* ValueService
            const [count, setCount] = React.useState(0)
            return <button type="button" aria-label={props.id} onClick={() => setCount(n => n + 1)}>{value}:{count}</button>
        })
        const text = (id: string) => screen.getByLabelText(id).textContent
        const makeRuntime = () => ReactRuntime.make(Layer.succeed(ValueService, { value: "root" }))

        it("can be yielded in conditions and loops, keeping the state of the children", async () => {
            const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
            const runtime = makeRuntime()
            const CounterView = makeCounter("UseCounter")
            const ExtraView = makeCounter("UseExtra")
            const Parent = Component.make("UseParent")(function*(props: {
                readonly ids: readonly string[]
                readonly extra: boolean
            }) {
                const children: React.ReactNode[] = []
                if (props.extra) {
                    const Extra = yield* ExtraView.bind
                    children.push(<Extra key="extra" id="extra" />)
                }
                for (const id of props.ids) {
                    const Counter = yield* CounterView.bind
                    children.push(<Counter key={id} id={id} />)
                }
                return <>{children}</>
            }).pipe(Component.withContext(runtime.context))
            const ui = (ids: readonly string[], extra: boolean) => <React.StrictMode>
                <ReactRuntime.Provider runtime={runtime}>
                    <Parent ids={ids} extra={extra} />
                </ReactRuntime.Provider>
            </React.StrictMode>

            const view = await renderAsync(ui(["a", "b"], false))
            fireEvent.click(screen.getByLabelText("a"))

            view.rerender(ui(["c", "b", "a"], true))
            expect([text("a"), text("b"), text("c"), text("extra")]).toEqual(["root:1", "root:0", "root:0", "root:0"])

            view.rerender(ui(["a"], false))
            expect(text("a")).toBe("root:1")
            expect(screen.queryByLabelText("extra")).toBeNull()
            expect(consoleError).not.toHaveBeenCalled()

            view.unmount()
            consoleError.mockRestore()
        })

        it("gives one function component per set of services", async () => {
            const runtime = makeRuntime()
            const CounterView = makeCounter("UseIdentity")
            const local = { value: "local" }
            const seen: unknown[][] = []
            const Parent = Component.make("UseIdentityParent")(function*() {
                const first = yield* CounterView.bind
                const second = yield* CounterView.bind
                const provided = yield* Effect.provideService(CounterView.bind, ValueService, local)
                seen.push([first, second, provided])
                return null
            }).pipe(Component.withContext(runtime.context))
            const ui = () => <ReactRuntime.Provider runtime={runtime}><Parent /></ReactRuntime.Provider>

            const view = await renderAsync(ui())
            view.rerender(ui())

            const [first, second, provided] = seen[0]
            expect(second).toBe(first)
            expect(provided).not.toBe(first)
            for (const components of seen.slice(-2))
                expect(components).toEqual([first, first, provided])

            view.unmount()
        })

        it("keeps the children of other services when those of one child keep changing", async () => {
            const runtime = makeRuntime()
            const CounterView = makeCounter("UseServices")
            const stable = { value: "stable" }
            const Parent = Component.make("UseServicesParent")(function*(props: { readonly value: string }) {
                const Inherited = yield* CounterView.bind
                const Stable = yield* Effect.provideService(CounterView.bind, ValueService, stable)
                const Changing = yield* Effect.provideService(CounterView.bind, ValueService, { value: props.value })
                return <><Inherited id="inherited" /><Stable id="stable" /><Changing id="changing" /></>
            }).pipe(Component.withContext(runtime.context))
            const ui = (value: number) => <ReactRuntime.Provider runtime={runtime}>
                <Parent value={`v${value}`} />
            </ReactRuntime.Provider>

            const view = await renderAsync(ui(0))
            for (const id of ["inherited", "stable", "changing"])
                fireEvent.click(screen.getByLabelText(id))

            for (let i = 1; i <= 50; i++)
                view.rerender(ui(i))
            expect([text("inherited"), text("stable"), text("changing")]).toEqual(["root:1", "stable:1", "v50:0"])

            view.unmount()
        })

        it("keeps the children when React discards renders that used other services", async () => {
            const runtime = makeRuntime()
            const CounterView = makeCounter("UseDiscarded")
            const services = new Map(["a", "b", "c", "d"].map(value => [value, { value }] as const))
            const never = new Promise<never>(() => {})
            let attempts = 0
            let setValue!: (value: string) => void
            let setTick!: (tick: number) => void

            const Suspend = (props: { readonly suspended: boolean }) => {
                if (props.suspended) {
                    attempts++
                    React.use(never)
                }
                return null
            }
            const Parent = Component.make("UseDiscardedParent")(function*() {
                const [value, set] = React.useState("a")
                const [tick, tickSet] = React.useState(0)
                setValue = set
                setTick = tickSet
                // biome-ignore lint/style/noNonNullAssertion: every value has a service
                const Counter = yield* Effect.provideService(CounterView.bind, ValueService, services.get(value)!)
                return <React.Suspense fallback={null}>
                    <Counter id="counter" />
                    <i>{tick}</i>
                    <Suspend suspended={value !== "a"} />
                </React.Suspense>
            }).pipe(Component.withContext(runtime.context))

            const view = await renderAsync(<ReactRuntime.Provider runtime={runtime}><Parent /></ReactRuntime.Provider>)
            fireEvent.click(screen.getByLabelText("counter"))

            // A transition that suspends is rendered, then put aside: what is on screen still uses "a".
            for (const value of ["b", "c", "d"])
                await act(async () => { React.startTransition(() => setValue(value)) })
            expect(attempts).toBeGreaterThanOrEqual(3)
            await act(async () => { setTick(1) })

            expect(screen.getByText("1")).toBeTruthy()
            expect(text("counter")).toBe("a:1")

            view.unmount()
        })

        it("can be yielded by an async component after it has suspended", async () => {
            const runtime = makeRuntime()
            const CounterView = makeCounter("UseAsyncCounter")
            const Parent = Component.make("UseAsyncParent")(function*() {
                yield* Effect.sleep("5 millis")
                const Counter = yield* CounterView.bind
                return <Counter id="nested" />
            }).pipe(Async.async, Component.withContext(runtime.context))

            const view = await renderAsync(<ReactRuntime.Provider runtime={runtime}><Parent /></ReactRuntime.Provider>)
            fireEvent.click(await screen.findByLabelText("nested"))
            expect(text("nested")).toBe("root:1")

            view.unmount()
        })

        it("keeps the state of the children when an update replaces their descriptors, without mixing them up", async () => {
            const runtime = makeRuntime()
            const makeView = (label: string) => Component.make("UseRefreshed")(function*(props: { readonly id: string }) {
                const [count, setCount] = React.useState(0)
                return <button type="button" aria-label={props.id} onClick={() => setCount(n => n + 1)}>{label}:{count}</button>
            })
            const first = makeView("one")
            const cell = Refreshable.makeCell(first, "hooks", false)
            const derive = (view: typeof first) => ({
                plain: Refreshable.attach(view, cell),
                get memoized() { return memoizedOf(this.plain) },
            })
            const cache = new Map<unknown, typeof first>()
            const memoizedOf = (view: typeof first) => {
                const cached = cache.get(view) ?? Memoized.memoized(view)
                cache.set(view, cached)
                return cached
            }
            let views = derive(first)
            const Parent = Component.make("UseRefreshedParent")(function*() {
                const Plain = yield* views.plain.bind
                const Memo = yield* views.memoized.bind
                return <><Plain id="plain" /><Memo id="memoized" /></>
            }).pipe(Component.withContext(runtime.context))
            const ui = () => <React.StrictMode>
                <ReactRuntime.Provider runtime={runtime}><Parent /></ReactRuntime.Provider>
            </React.StrictMode>
            const update = async (label: string, signature: string) => {
                const next = makeView(label)
                await act(async () => {
                    cell.update(next, signature, false)
                    views = derive(next)
                    view.rerender(ui())
                })
            }

            const view = await renderAsync(ui())
            fireEvent.click(screen.getByLabelText("plain"))
            fireEvent.click(screen.getByLabelText("memoized"))
            fireEvent.click(screen.getByLabelText("memoized"))

            await update("two", "hooks")
            expect([text("plain"), text("memoized")]).toEqual(["two:1", "two:2"])

            await update("three", "other hooks")
            expect([text("plain"), text("memoized")]).toEqual(["three:0", "three:0"])

            view.unmount()
        })

        it("forgets the components created inside of a body, and keeps the state of the others", async () => {
            const runtime = makeRuntime()
            const CounterView = makeCounter("BindStable")
            let instance!: ComponentInstance.ComponentInstance
            const Parent = Component.make("BindCreatedInBodyParent")(function*() {
                instance = Context.getUnsafe(yield* Effect.context<never>(), ComponentInstance.CurrentComponentInstance)
                const Stable = yield* CounterView.bind
                const Created = yield* makeCounter("BindCreatedInBody").bind
                return <><Stable id="stable" /><Created id="created" /></>
            }).pipe(Component.withContext(runtime.context))
            const ui = () => <ReactRuntime.Provider runtime={runtime}><Parent /></ReactRuntime.Provider>

            const view = await renderAsync(ui())
            fireEvent.click(screen.getByLabelText("stable"))
            fireEvent.click(screen.getByLabelText("created"))
            for (let i = 0; i < 50; i++)
                view.rerender(ui())

            // biome-ignore lint/complexity/useLiteralKeys: gives access to a private property
            expect(instance["children"].size).toBeLessThan(15)
            // As in React, a component created while rendering is a new one every time.
            expect([text("stable"), text("created")]).toEqual(["root:1", "root:0"])

            view.unmount()
        })

        it("fails with an explanation outside of the body of a component", () => {
            const CounterView = makeCounter("BindOutside")
            expect(() => Effect.runSync(Effect.provideService(CounterView.bind, ValueService, { value: "root" })))
                .toThrow("BindOutside was bound outside of the body of a component")
        })
    })

    describe("inside a hidden React.Activity", () => {
        const setup = async (options: { readonly finalizerExecutionDebounce: Duration.Input }) => {
            const log: string[] = []
            let acquired = 0
            const runtime = ReactRuntime.make(Layer.empty)
            const managed = ManagedRuntime.make(ReactRuntime.preludeLayer)
            const effectRuntime = await managed.context()
            const scopeRegistry = Context.get(effectRuntime, ScopeRegistry.ScopeRegistry)

            const Probe = Component.make("ActivityProbe")(function*() {
                const [count, setCount] = React.useState(0)
                const id = yield* Component.useOnMount(() => Effect.gen(function*() {
                    const id = ++acquired
                    log.push(`acquire ${id}`)
                    yield* Effect.addFinalizer(() => Effect.sync(() => { log.push(`release ${id}`) }))
                    return id
                }))

                return <button type="button" onClick={() => setCount(count + 1)}>probe {id}:{count}</button>
            }).pipe(
                // Under StrictMode the discarded render registers a scope that is never committed.
                Component.withOptions({ ...options, scopeCommitTimeout: "50 millis" }),
                Component.withContext(runtime.context),
            )

            const tree = (mode: "visible" | "hidden") => (
                <runtime.context.Provider value={effectRuntime}>
                    <React.Activity mode={mode}>
                        <Probe />
                    </React.Activity>
                </runtime.context.Provider>
            )
            const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
            const registrySize = () => scopeRegistry.entries.size

            return { log, tree, wait, registrySize, managed }
        }

        it("keeps the state of a component that is shown again before its scope is closed", async () => {
            const { log, tree, wait, managed } = await setup({ finalizerExecutionDebounce: "500 millis" })

            const view = render(tree("visible"))
            fireEvent.click(await screen.findByRole("button"))
            expect(screen.getByRole("button").textContent).toBe("probe 1:1")

            view.rerender(tree("hidden"))
            await wait(30)
            view.rerender(tree("visible"))
            await wait(30)

            expect(screen.getByRole("button").textContent).toBe("probe 1:1")
            expect(log).toEqual(["acquire 1"])

            view.unmount()
            await managed.dispose()
        })

        it("replaces the scope and acquires its resources again, keeping the state, when it is shown after its scope was closed", async () => {
            const { log, tree, wait, registrySize, managed } = await setup({ finalizerExecutionDebounce: "20 millis" })

            const view = render(tree("visible"))
            fireEvent.click(await screen.findByRole("button"))
            expect(screen.getByRole("button").textContent).toBe("probe 1:1")

            view.rerender(tree("hidden"))
            await wait(120)
            expect(log).toEqual(["acquire 1", "release 1"])
            expect(registrySize()).toBe(0)

            view.rerender(tree("visible"))
            await wait(60)

            expect(screen.getByRole("button").textContent).toBe("probe 2:1")
            expect(log).toEqual(["acquire 1", "release 1", "acquire 2"])
            expect(registrySize()).toBe(1)

            view.unmount()
            await wait(120)
            expect(log).toEqual(["acquire 1", "release 1", "acquire 2", "release 2"])
            expect(registrySize()).toBe(0)

            await managed.dispose()
        })

        it("computes a hook again, keeping the component, when only the scope of the hook was closed", async () => {
            const log: string[] = []
            let acquired = 0
            const runtime = ReactRuntime.make(Layer.empty)
            const managed = ManagedRuntime.make(ReactRuntime.preludeLayer)
            const effectRuntime = await managed.context()

            const Probe = Component.make("ActivityHookProbe")(function*() {
                const [count, setCount] = React.useState(0)
                const id = yield* Component.useOnChange(
                    () => Effect.gen(function*() {
                        const id = ++acquired
                        log.push(`acquire ${id}`)
                        yield* Effect.addFinalizer(() => Effect.sync(() => { log.push(`release ${id}`) }))
                        return id
                    }),
                    [],
                    { finalizerExecutionDebounce: "20 millis" },
                )

                return <button type="button" onClick={() => setCount(count + 1)}>hook {id}:{count}</button>
            }).pipe(
                // The scope of the component outlives the one of the hook.
                Component.withOptions({ finalizerExecutionDebounce: "5 seconds", scopeCommitTimeout: "50 millis" }),
                Component.withContext(runtime.context),
            )

            const tree = (mode: "visible" | "hidden") => (
                <runtime.context.Provider value={effectRuntime}>
                    <React.Activity mode={mode}>
                        <Probe />
                    </React.Activity>
                </runtime.context.Provider>
            )
            const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })

            const view = render(tree("visible"))
            fireEvent.click(await screen.findByRole("button"))
            expect(screen.getByRole("button").textContent).toBe("hook 1:1")

            view.rerender(tree("hidden"))
            await wait(120)
            expect(log).toEqual(["acquire 1", "release 1"])

            view.rerender(tree("visible"))
            await wait(60)

            expect(screen.getByRole("button").textContent).toBe("hook 2:1")
            expect(log).toEqual(["acquire 1", "release 1", "acquire 2"])

            view.unmount()
            await managed.dispose()
        })
        it("builds the layer of Component.provide again, keeping the state, when its scope was closed while hidden", async () => {
            const log: string[] = []
            let built = 0
            const runtime = ReactRuntime.make(Layer.empty)
            const managed = ManagedRuntime.make(ReactRuntime.preludeLayer)
            const effectRuntime = await managed.context()

            const ValueLayer = Layer.effect(ValueService, Effect.gen(function*() {
                const id = ++built
                log.push(`build ${id}`)
                yield* Effect.addFinalizer(() => Effect.sync(() => { log.push(`release ${id}`) }))
                return { value: `layer ${id}` }
            }))

            const Probe = Component.make("ActivityProvideProbe")(function*() {
                const service = yield* ValueService
                const [count, setCount] = React.useState(0)

                return <button type="button" onClick={() => setCount(count + 1)}>{service.value}:{count}</button>
            }).pipe(
                Component.provide(ValueLayer),
                Component.withOptions({ finalizerExecutionDebounce: "20 millis", scopeCommitTimeout: "50 millis" }),
                Component.withContext(runtime.context),
            )

            const tree = (mode: "visible" | "hidden") => (
                <runtime.context.Provider value={effectRuntime}>
                    <React.Activity mode={mode}>
                        <Probe />
                    </React.Activity>
                </runtime.context.Provider>
            )
            const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })

            const view = render(tree("visible"))
            fireEvent.click(await screen.findByRole("button"))
            expect(screen.getByRole("button").textContent).toBe("layer 1:1")

            view.rerender(tree("hidden"))
            await wait(120)
            expect(log).toEqual(["build 1", "release 1"])

            view.rerender(tree("visible"))
            await wait(60)

            expect(screen.getByRole("button").textContent).toBe("layer 2:1")
            expect(log).toEqual(["build 1", "release 1", "build 2"])

            view.unmount()
            await wait(120)
            expect(log).toEqual(["build 1", "release 1", "build 2", "release 2"])

            await managed.dispose()
        })
    })
})
