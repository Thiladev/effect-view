# Plan: a framework-agnostic core

Status: proposed, not started. Target release: 0.7.0 (breaking).

## Goal

Separate the React implementation from the rest of the library, so that `Query`, `Mutation`, the forms and the other
peripheral modules can be used with other frameworks, or with a native DOM backend.

`Query`, `QueryClient`, `Mutation` and `Operation` contain no React code today. They only load React because they
import `Lens` and `View`, which combine `effect-lens` with React hooks.

## Decisions

- **`effect-view` becomes the core, and React moves to `@effect-view/react`.** React users have to change their
  imports. The alternative, keeping `effect-view` as the React package and adding `@effect-view/core`, breaks nobody
  but makes React the permanent default. The break is cheaper while the library is on 0.x.
- **One package per backend, not subpaths of `effect-view`.** Each backend has its own peer dependencies, JSX
  configuration, tests and versions.
- **`Component` is not abstracted.** See [What backends share](#what-backends-share).
- **Modules with React specifics are re-exported whole.** `Form`, `Lens`, `View`, `Stream` and `PubSub` from
  `@effect-view/react` contain everything from the module they extend, plus the React hooks. A React file never needs to
  import both versions: `Form.focusObjectOn` and `Form.useLiveInput` come from the same `Form`.
- **Modules without React specifics have one import path.** `Query`, `Mutation`, etc. are imported from `effect-view`,
  and `@effect-view/react` does not re-export them.

## Packages

```
packages/
  effect-view/           core: no React, no JSX
  react/                 @effect-view/react: peer dependencies on effect-view, effect and react
  dom/                   @effect-view/dom: native DOM backend (last step)
  vite-plugin/           stays React-only, targets @effect-view/react
  example/, docs/
```

`effect-fc` and `effect-fc-example` are not affected.

## Modules

| Today | Core (`effect-view`) | `@effect-view/react` |
|---|---|---|
| `Query`, `QueryClient`, `Mutation`, `Operation`, `AppFocus`, `AppConnectivity`, `MutationForm`, `LensForm`, `FormBuffers`, `FormPath` | moved as is, only imports change | – |
| `ScopeRegistry` | moved as is | used by `Component.useScope` |
| `Lens`, `View` | plain re-export of `effect-lens` | re-export plus the hooks |
| `Form` | `Form`, `FormImpl`, `focus*` | re-export plus `use*Input` and `useStatus` |
| `FormInput` (new) | input logic extracted from the `Form` hooks | – |
| `Stream`, `PubSub` | – (use `effect`) | re-export plus the hooks |
| `Component`, `Async`, `Memoized`, `ReactRuntime`, `Refreshable`, `SetStateAction` | – | moved as is |

The React `Lens`, `View` and `Form` are supersets of the core ones, with the `export *` pattern already in use:

```ts
import { Mutation, Query } from "effect-view"
import { Component, Form, Lens, View } from "@effect-view/react"
```

## `FormInput`

The input hooks of `Form` contain the synchronization, debounce and flush logic that every backend would otherwise
have to copy. It is already plain Effect code run inside `Component.useOnChange`, so it can be extracted. The names and
signatures below are a sketch:

```ts
// effect-view/FormInput
export interface FormInput<T> {
    readonly value: Lens.Lens<T>
    readonly flushed: View.View<boolean>
    /** Never fails: a value that can't be written is logged, as today. */
    readonly flush: Effect.Effect<void>
}

export interface OptionalFormInput<T> extends FormInput<T> {
    readonly enabled: Lens.Lens<boolean>
}

export const makeLive: (form, options?) => Effect<FormInput<I>, ER, Scope>
export const makeBuffered: (form) => Effect<FormInput<I>, ER, Scope>
export const makeOptionalLive: (form, options) => Effect<OptionalFormInput<I>, ER, Scope>
export const makeOptionalBuffered: (form, options) => Effect<OptionalFormInput<I>, ER, Scope>
```

The hooks become thin bindings, with the same public API as today:

```ts
// @effect-view/react/Form
export const useLiveInput = Effect.fnUntraced(function* (form, options) {
    const input = yield* Component.useOnChange(
        () => FormInput.makeLive(form, options),
        [form, options?.debounce],
    )
    const [value, setValue] = yield* Lens.useState(input.value)
    const [flushed] = yield* View.useAll([input.flushed])
    const flush = yield* Component.useCallbackPromise(() => input.flush, [input])
    return { value, setValue, flush, flushed }
})
```

The debounced views built by `Form.useStatus` move to the core in the same way.

## What backends share

There is no generic `Component` and no shared hooks interface. The body of a React component runs on every render,
while the body of a Solid, Vue or native DOM component would run once per instance. A shared API would hide that
difference. Application logic is portable between backends, component definitions are not.

A backend has to do four things. This is a documented contract, not an interface:

1. **Context:** get a `Context<R>` from a runtime or a provider.
2. **Lifetime:** tie a `Scope` to the component instance.
3. **Reactivity:** read a `View`, then push its `changes` into the state of the framework.
4. **Events:** run Effects from callbacks.

## Steps

### 1. Decouple in place

- [ ] Import `Lens` and `View` from `effect-lens` in the core modules.
- [ ] Split `Form` into its core and its hooks, internally.
- [ ] Keep the public exports the same, so this step is not breaking.

### 2. Extract `FormInput`

- [ ] First add tests for `useOptionalLiveInput` and `useOptionalBufferedInput`: `Form.test.tsx` only covers
      `useLiveInput` and `useBufferedInput`.
- [ ] Add `FormInput` and rewrite the four hooks on top of it.
- [ ] Move the debounced status views to the core.
- [ ] Test `FormInput` without React.

### 3. Create `packages/react` (breaking)

- [ ] Move the React modules, their tests and benchmarks, and `setup-tests.ts`.
- [ ] Keep in the core the tests that already run without React: `Query`, `Query.network`, `Mutation`,
      `MutationForm`, `FormBuffers`, `FormPath` and `ScopeRegistry`.
- [ ] Reduce the exports of `effect-view` to the core modules.

### 4. Enforce the boundary

- [ ] Remove React from the manifest of the core, and JSX from its `tsconfig.json`.
- [ ] Forbid imports of `react` in the core with a Biome restricted import rule.

### 5. Update what assumes a single package

- [ ] `packages/vite-plugin`: the package names it recognizes in `src/index.ts`, the imports of `src/runtime.ts`, and
      its peer dependency.
- [ ] `packages/docs`: the API page list in `docusaurus.config.ts`, which reads a single source directory, and the
      imports in the guides.
- [ ] `packages/example`: imports and dependencies.
- [ ] `README.md`, `AGENTS.md` and `ai-docs`: split between the two packages.
- [ ] `.gitea/workflows/publish.yaml`: publish the core, then `@effect-view/react`, then the Vite plugin.
- [ ] Write a migration note for the import changes.

### 6. Build the DOM backend

Do this before declaring the API of the core stable: a second backend is the best test of the split. Its design has its
own plan: [dom-backend.md](./dom-backend.md).

- [ ] Check that a query, a mutation and a form work without any change to the core.

## Open questions

- Should the type ids of the React modules be renamed, so that two backends can define a `Component` on the same page?
