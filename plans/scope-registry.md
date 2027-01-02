# Plan: a faster scope registry

Status: implemented.

## In short

Every mounted component has an Effect `Scope`, which closes when the component unmounts. The `ScopeRegistry` decides
when to close it. It works, but it runs several small Effects each time a component mounts or unmounts, and that is
most of what `effect-view` adds to the cost of mounting.

The plan is to do the same bookkeeping with plain synchronous code. What components do, and when their scopes close,
stays the same.

## Why there is a registry

Closing the scope when React unmounts the component is not enough, for two reasons:

1. **React can render a component and never mount it.** This happens in StrictMode, with Suspense and with concurrent
   rendering. The scope is created while rendering, and React never tells us that the render was thrown away.
2. **React can run the cleanup of a component that is coming back.** This happens in StrictMode, and when a
   `React.Activity` is hidden then shown. Closing the scope right away would break a component that is still in use.

So a scope is never closed directly. It gets a deadline, and is closed if nothing cancels the deadline in time:

| When | Call | Effect on the scope |
|---|---|---|
| The component renders for the first time | `register` | Closes in 1 minute, unless it is committed |
| The component is mounted | `commit` | No deadline: it stays open |
| The component is unmounted or hidden | `release` | Closes in 100 ms, unless it is committed again |

A background fiber, the sweeper, sleeps until the next deadline and closes the scopes that reached theirs.

## What is slow

`register`, `commit` and `release` only change a deadline, but each of them is an Effect, started with its own
`runSync` from a React hook. Each one also:

- replaces an entry in an immutable `HashMap`, held in a `Ref`;
- reads the time through an Effect, except `commit`, and computes with `DateTime` and `Option` values.

When a deadline is reached, the sweeper also goes through every mounted component, although only those with a deadline
can expire.

## The change

An entry becomes a small mutable object, and the registry keeps two sets of them:

```ts
interface Entry {
    readonly scope: Scope.Closeable
    readonly finalizerExecutionDebounce: number // milliseconds
    deadline: number | null                     // null: mounted, stays open
    closed: boolean
}

class ScopeRegistryServiceImpl {
    readonly entries = new Set<Entry>() // every open scope, for when the runtime is disposed
    readonly expiring = new Set<Entry>() // only those with a deadline, for the sweeper

    register(options: RegisterOptions): Entry {
        const entry = makeEntry(options)
        this.entries.add(entry)
        this.expireIn(entry, Duration.toMillis(options.scopeCommitTimeout))
        return entry
    }

    /** Returns false when the scope is already closed: the component needs a new one. */
    commit(entry: Entry): boolean {
        if (entry.closed)
            return false
        entry.deadline = null
        this.expiring.delete(entry)
        return true
    }

    release(entry: Entry): void {
        if (!entry.closed)
            this.expireIn(entry, entry.finalizerExecutionDebounce)
    }

    private expireIn(entry: Entry, delay: number): void {
        entry.deadline = this.now() + delay
        this.expiring.add(entry)
        // Wake the sweeper only if it is sleeping past this deadline.
        if (entry.deadline < this.armedAt) {
            this.armedAt = entry.deadline
            this.wake.openUnsafe()
        }
    }
}
```

The hook in `Component.ts` then calls it directly:

```ts
const entry = React.useMemo(() => registry.register(options), [...deps, generation])

React.useEffect(() => {
    if (!registry.commit(entry))
        return renew()
    return () => registry.release(entry)
}, [entry])
```

There is no key any more: the hook holds the entry itself, so nothing has to be looked up.

## What stays

- **The sweeper fiber.** It runs once per deadline, not once per component, so it can stay an Effect. It keeps using
  the Effect `Clock`.
- **Closing scopes.** Closing runs the user's finalizers, which are Effects. The code that closes them, logs their
  failures and gives up on those that never finish is kept.
- **Disposing the runtime** still closes every open scope and waits for them, up to `finalizerTimeout`.
- **Protection against the system clock going backwards.** `now()` keeps the same logic, with two numbers in place of
  a `Ref` of `DateTime`s.
- **The options**: `finalizerExecutionStrategy`, `finalizerExecutionDebounce` and `scopeCommitTimeout`.

One rule to respect: the sweeper must mark an entry as `closed` and remove it from both sets before it runs any
finalizer. Otherwise a component could commit a scope that is being closed.

## Measured gain

Measured on a working version of this plan, with nothing else changed. It mounts and unmounts 800 components with 30
services, in jsdom:

| | Time | Added by `effect-view` |
|---|---|---|
| Plain React | 15.7 ms | |
| Today | 47.9 ms | 32.2 ms |
| With this plan | 27.0 ms | 11.3 ms |

So mounting and unmounting costs about 65% less on top of React. Each number is the average of several runs, and the
runs agreed with each other.

Re-rendering takes the same time as before (about 13 ms, against 7 ms for plain React): it does not use the registry.

That version passes the whole test suite, with the tests adapted to the new calls.

## What can break

`ScopeRegistry` is exported and in the API docs, although it is described as internal. Code that calls it directly
would have to change:

- `register`, `commit` and `release` return values, not Effects;
- `register` takes no key and `makeKey` is removed;
- `ref` is removed.

Applications that only use components are not affected.

## Steps

- [x] Rewrite the bookkeeping in `ScopeRegistry.ts`, keeping the code that closes scopes.
- [x] Update `useScopeWith` in `Component.ts`. `useOnChange`, `useLayer` and `Async` go through it, so they follow.
- [x] Adapt the tests. Those of `ScopeRegistry.test.ts` keep their scenarios and use the new calls. Those of
      `Component.test.tsx` and `Async.test.tsx` that count open scopes read `entries.size`.
- [x] Add a test for a scope that is committed while it is being closed: `commit` returns `false`.
- [x] Adapt `ScopeRegistry.bench.tsx` to the new calls, and run the benchmarks again to confirm the gain.
