# Mounting

How the component is mounted in your Convex app, and the type that describes its API.

## `convex.config`

```ts
import workpool from "@convex-dev/workpool/convex.config";
import { defineComponent } from "convex/server";

const component = defineComponent("fleet");
// One pool per provider: a pool's `maxParallelism` is per pool, so each
// provider gets its own ceiling. `callbacks` carries the app's handles.
component.use(workpool, { name: "hetzner" });
component.use(workpool, { name: "aws" });
component.use(workpool, { name: "vultr" });
component.use(workpool, { name: "linode" });
component.use(workpool, { name: "digitalocean" });
component.use(workpool, { name: "gcp" });
component.use(workpool, { name: "callbacks" });

export default component;
```

The component definition, the default export of `@sayedhfatimi/convex-fleet/convex.config` (also importable as `@sayedhfatimi/convex-fleet/convex.config.js`). Mount it in your app's `convex/convex.config.ts` with `app.use(fleet)` or `app.use(fleet, { name })`, where `fleet` is the imported default export and `app` comes from `defineApp()`.

**Parameters:** the second argument of `app.use`:

- `name` (`string`), optional. The name the component is mounted under: the key under `components` in your generated `api` file. Without it, `fleet`.

**Behaviour:**

- `components.<name>` is the `component` you pass to `new Fleet`, and `<name>` is the `name` you pass to [`register`](testing.md#register) in tests.
- The component installs seven Workpools of its own, named `hetzner`, `aws`, `vultr`, `linode`, `digitalocean`, `gcp` and `callbacks`, from `@convex-dev/workpool`. Each provider's calls run on its own pool, so each provider gets its own ceiling, on top of each account's `concurrency`; `callbacks` carries the calls to your `onEvent`. They are part of the component: you do not mount them.
- Construct one `Fleet` per mount. To run two fleets side by side in one deployment, mount the component twice under two names and construct one `Fleet` for each.

**See also:** [`Fleet`](fleet-client.md#fleet), [`ComponentApi`](#componentapi), [Get started](../get-started/README.md#install).

## `ComponentApi`

The type of the mounted component's API, imported as `import type { ComponentApi } from "@sayedhfatimi/convex-fleet/_generated/component.js"`. It is the type of the first argument of `new Fleet`; `components.<name>` from your generated `api` file has this shape.

- It takes an optional type parameter, `Name extends string | undefined`, defaulting to `string | undefined`. Plain `ComponentApi` is what `Fleet` expects.
- The component's functions are internal and can change in any release: call them through the `Fleet` class, not through `components.<name>` directly.

**See also:** [`component`](fleet-client.md#component).
