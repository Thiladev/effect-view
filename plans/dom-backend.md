# Plan: the DOM backend

Status: design in discussion, prototyped outside of the repo. Depends on the core split of
[framework-agnostic-core.md](./framework-agnostic-core.md).

## The idea

> A component is an `effect-class` whose state is made of `View`s and `Lens`es.
> Rendering it is running an Effect once, which yields a DOM node.

```tsx
class TodoRow extends Component.of((props: { readonly todo: View.View<Todo> }) => ({
    todo: Effect.succeed(props.todo),
    todos: TodosService,
    clicks: Effect.map(SubscriptionRef.make(0), Lens.fromSubscriptionRef),
})) {
    readonly click = () => Lens.update(this.clicks, n => n + 1)

    readonly template = Effect.succeed(
        <li>
            <button onclick={this.click}>{View.map(this.todo, todo => todo.title)}: {this.clicks}</button>
        </li>
    )
}

class TodoList extends Component.of({ todos: TodosService }) {
    readonly template = Effect.gen({ self: this }, function*() {
        return <section>
            <ul>{yield* Component.each(this.todos.all, todo => todo.id, todo => TodoRow.element({ todo }))}</ul>
            {yield* UserCard.element({ id: "1" }).pipe(
                Effect.catchTag("UserNotFound", () => Effect.succeed(<em>Unknown user</em>)),
            )}
        </section>
    })
}

const main = Dom.mount(TodoList.element(), document.body).pipe(
    Effect.andThen(Effect.never),
    Effect.scoped,
    Effect.provide(AppLayer),
)
```

There is no virtual DOM and no rendering loop. Components run once, then each `View` updates its own place in the page.

## Scope

This is a small frontend framework. Effect already provides the context, lifetimes, asynchrony and error handling, and
the core provides the state, `Query`, `Mutation` and the forms. What is left to own:

- creating the nodes, and binding `View`s to them
- lists and conditional content
- the types of the HTML tags

Out of scope: a compiler, a router, and server rendering.

**What it offers over the alternatives:**

- Over the React backend: no hooks, no dependency arrays, and typed errors through the tree.
- Over a builder-based Effect framework, such as Effect UI: JSX markup, local state, and a data layer shared with React.

## Principles

**One lifetime.** An instance has one `Scope`, for its fields, init hook, template and children. Fields can be scoped
or asynchronous, like in any `effect-class`. Rendering is never discarded or repeated, so `ScopeRegistry` is not needed.

**JSX for the HTML, `yield*` for the components.** TypeScript gives every JSX expression the same type, which loses `E`
and `R`. Components are yielded instead, so both are inferred by `Effect.gen`, up to the root:

```ts
TodoRow.element   // (props) => Effect<Node, never, TodosService | Scope>
UserCard.element  // (props) => Effect<Node, UserNotFound, UserRepo | Scope>
```

`Effect.catchTag` is then a typed error boundary, and a subtree gets its own services with `Effect.provide`.

**Not portable with the React backend.** A React body runs on every render, a template runs once.

## Pieces

| | Role |
|---|---|
| `Component.of(spec)` | `Class.of(spec)` plus the static `element`. `make` arguments are the props. |
| `template` | An Effect that yields the markup. Runs once. |
| `Child.element(props)` | Constructs the instance, runs its template, and yields the node. |
| `Component.each(view, key, f)` | Keyed list. Each row has its own scope and receives its item as a `View`. |
| `Component.match(view, f)` | Content that depends on a value. Each value has its own scope. |
| `Dom.mount(effect, target)` | Adds the node to the page, and removes it when the scope closes. |
| JSX runtime | HTML tags only. A `View` can be used as a child or attribute. |

Rules enforced by the types:

- Event handlers return `Effect<unknown, never, Scope>`. Services come from the fields, errors have to be handled.
- A `View` in the markup can neither fail nor require services.
- The `f` of `each` and `match` cannot fail: it runs again later, when no parent is left to recover.

## What the prototype showed

About 150 lines, tested with jsdom, using `effect-class` and the current core modules without any change to either.

- [x] Services and errors of nested children are inferred up to the root.
- [x] A missing service, an unhandled error, wrong props and a wrong attribute type are compile errors.
- [x] `catchTag` replaces a failed child.
- [x] Asynchronous and scoped fields.
- [x] `each` keeps the state and the DOM nodes of rows when reordering, and closes the scope of removed rows.
- [x] `mount` removes the nodes, then runs the finalizers of the components. Its error type is the one of the component.
- [x] `Query` and `Mutation` work, including a reactive query key.

`template` was first a generator method, `*template() {}`. In code without semicolons, it is parsed as a multiplication
when it follows a field. An Effect field avoids this, is written like the methods of an `effect-class`, and can be piped.

## Costs

- **`<Child />` is not available.** This is deliberate: it is what keeps `E` and `R`.
- **Lists need `each`.** `View.map` over an array creates every row again on each change.
- **Reading a `View` once is easy to do by mistake.** `yield* View.get(view)` in a template is not reactive.
- **The JSX types are ours to maintain**, including the ARIA attributes, SVG, and the attributes that are not
  properties.

## To discuss

These change how a component is written:

1. **Props.** `Effect.succeed(props.todo)` for each prop is noise. `Component.of` could add a `props` field.
2. **Local state.** `Effect.map(SubscriptionRef.make(0), Lens.fromSubscriptionRef)` is long for the most common field.
   A helper in the core would also serve the React backend.
3. **Values or `View`s as props.** A component has to choose, and its parent has to follow. Should `element` accept a
   plain value where a `View` is expected?
4. **Asynchronous children.** A parent currently waits for them. Add `Component.suspend(effect, fallback)`, and decide
   whether siblings load concurrently.
5. **Access to nodes.** Focus, measurements and third-party libraries need the actual element: a `ref`, or code that
   runs after mounting.
6. **Markup passed by the parent**, such as the content of a dialog: a prop that holds a node, or an Effect.

These do not:

7. **Styles.** Nothing specific, or a scoped solution.
8. **Fast Refresh.** Not explored.
9. **Builder functions** (`h.ul(...)`) next to JSX. They could accept Effects as nodes, and track the services used in
   event handlers. Possible later on the same base.

## Custom elements

Optional, and last. A `define` function can host a root component in a generated custom element, to use it from HTML or
another framework. The prototype covers it: attributes decoded with a `Schema` and passed as `View`s, and
`ScopeRegistry` to keep the instance when the element is moved.

The class is not itself the `HTMLElement`, because the browser would then construct it: synchronously, without
arguments, and once for several connections. Fields could be neither asynchronous nor scoped.

## Steps

- [ ] Settle the questions above that change how a component is written.
- [ ] Finish the core split, up to `FormInput`.
- [ ] Create `packages/dom` (`@effect-view/dom`) from the prototype.
- [ ] Bind a form with `FormInput`. It is the last part of the core not tested by the prototype.
- [ ] Test in real browsers, in particular focus and text selection when `each` reorders rows.
- [ ] Port a page of `packages/example`, and compare it with its React version.
- [ ] Decide whether custom elements are worth adding.
