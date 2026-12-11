# Testing

The test helper, imported from `@sayedhfatimi/convex-fleet/test`, for tests that use [`convex-test`](https://www.npmjs.com/package/convex-test): it registers the component and gives you an in-memory fake provider, scriptable call by call, to stand in for any provider. The export points at the package's TypeScript source, which uses `import.meta.glob`, so run it under Vitest or another bundler that supports that.

## `register`

```ts
export function register(
  t: TestConvex<SchemaDefinition<GenericSchema, boolean>>,
  name: string = "fleet",
) {
```

Registers the component and its seven Workpools in a `convex-test` instance. It needs no Convex `ctx`; call it once per test instance.

**Parameters:**

- `t` (`TestConvex<SchemaDefinition<GenericSchema, boolean>>`), required. The test instance, from calling `convexTest`.
- `name` (`string`), default `"fleet"`. The name the component is mounted under; it must be the `name` used in `app.use`.

**Returns:** a `ComponentApi`, to pass to `new Fleet` or to call through `ctx.runMutation`.

**Behaviour:**

- It registers the Workpools `<name>/hetzner`, `<name>/aws`, `<name>/vultr`, `<name>/linode`, `<name>/digitalocean`, `<name>/gcp` and `<name>/callbacks`, then the component itself under `name`.
- Provider calls, events and the sweep run on those Workpools in the background, as in a deployment. Use `vi.useFakeTimers()` and drain them with `await t.finishAllScheduledFunctions(vi.runAllTimers)`; that also runs the boot deadline, 15 minutes on.

**Example:**

```ts
/// <reference types="vite/client" />
import {
  createFakeAdapter,
  FAKE_ERRORS,
  register,
  registerAdapter,
  resetAdapters,
} from "@sayedhfatimi/convex-fleet/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

// `fleet.ts` reads FLEET_ID and CONVEX_SITE_URL when it loads. convex-test
// loads the app's modules on the first function call, after this runs; a
// test file that imports `./fleet` itself must set them in `vi.hoisted`.
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("FLEET_ID", "test");
  vi.stubEnv("CONVEX_SITE_URL", "https://test.convex.site");
  vi.stubEnv("HETZNER_TOKEN", "test-token");
});

afterEach(() => {
  resetAdapters();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

test("a capacity refusal fails over to the next candidate", async () => {
  const t = convexTest(schema, modules);
  register(t);
  const hetzner = createFakeAdapter({
    provider: "hetzner",
    catalog: {
      locations: [
        { code: "fsn1", bootScript: true },
        { code: "nbg1", bootScript: true },
      ],
      types: [
        {
          type: "cx22",
          cpus: 2,
          memoryMb: 4096,
          arch: "x86",
          locations: [
            { code: "fsn1", available: true },
            { code: "nbg1", available: true },
          ],
          currency: "EUR",
          pricesComplete: true,
        },
      ],
    },
  });
  registerAdapter("hetzner", hetzner);
  hetzner.fail("servers.create", 1, FAKE_ERRORS.capacity);

  const id = await t.mutation(internal.fleet.launch, {
    name: "web-1",
    role: "web",
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  const server = await t.query(internal.fleet.server, { id });
  expect(server).toMatchObject({ location: "nbg1", attemptOf: id });
  expect(hetzner.resources("server")).toHaveLength(1);
});
```

**See also:** [`convex.config`](mounting.md#convexconfig).

## `default`

```ts
export default { register, schema, modules };
```

The default export: `register`, the component's `schema`, and its `modules` (an `import.meta.glob` of the component's files), for registering it by hand.

## `registerAdapter`

```ts
export function registerAdapter(
  provider: ProviderName,
  adapter: FleetAdapter,
): void {
```

Makes every call the component makes for `provider` go to `adapter`, a fake from [`createFakeAdapter`](#createfakeadapter), until [`resetAdapters`](#resetadapters). It needs no `ctx`.

**Parameters:**

- `provider` ([`ProviderName`](types.md#providername)), required. The provider the adapter stands in for.
- `adapter` (`FleetAdapter`), required. The fake, or another implementation of the adapter interface.

**Behaviour:**

- It shares its registry with the component modules `register` loads, so it reaches them. It is not a config option, and nothing in a deployment calls it.
- Register one fake per provider your declared accounts use. [`capabilities`](catalog.md#capabilities) still reports the built-in adapter's declarations; pass them to the fake (`createFakeAdapter({ capabilities: fleet.capabilities("hetzner") })`) for it to behave the same way.

## `resetAdapters`

```ts
export function resetAdapters(): void {
  registered.clear();
}
```

Puts the built-in adapters back. Call it after each test.

## `createFakeAdapter`

```ts
export function createFakeAdapter(opts: FakeAdapterOptions = {}): FakeAdapter {
```

An in-memory provider: one independent fake per call. It makes, lists and deletes every kind of resource, carries fleet ids as the real adapters do, and keeps a catalog with prices, stock and limits.

**Parameters:**

- `opts` ([`FakeAdapterOptions`](#fakeadapteroptions)), default `{}`:
  - `provider` ([`ProviderName`](types.md#providername)), optional. The provider it stands in for.
  - `capabilities` ([`FakeCapabilities`](#fakecapabilities)), optional. What it declares; by default everything, carried in labels, with failover proven.
  - `catalog` (`{ locations?: CatalogLocation[]; types?: CatalogType[] }`), optional. Its catalog; by default three locations (`loc-a`, `loc-b`, and `loc-c`, which takes no boot script) and three types (`small`, `large` and `arm-small`), priced in EUR.
  - `pageSize` (`number`), default `50`. Items per listing page.
  - `onCall` (`(call: FakeCall) => void | Promise<void>`), optional. Called with each call before it takes effect.

**Returns:** a [`FakeAdapter`](#fakeadapter).

**Behaviour:**

- A create in a location or of a type its catalog doesn't offer is refused, as is one where `setStock` set `false` (capacity) or `setQuota("servers", …)` is reached (quota).

## `FakeAdapter`

```ts
export type FakeAdapter = FleetAdapter & {
  /** Every call that reached the fake, in order (not those refused adapter-side). */
  calls: FakeCall[];
  /** Called with each call before it takes effect; settable. */
  onCall?: (call: FakeCall) => void | Promise<void>;
  /** The next `times` calls of `method` reach the fake, then throw `error` without effect. */
  fail(method: FakeMethod, times: number, error: ProviderHttpError): void;
  /** The next call of `method` takes effect, then throws a status-0 (transient) error. */
  loseResponse(method: FakeMethod): void;
  /** The catalog's stock for a type in a location; `false` also refuses creates there on capacity. */
  setStock(location: string, type: string, available: boolean | null): void;
  setPrice(
    location: string,
    type: string,
    price: { hourly?: string; monthly?: string },
  ): void;
  /** An account limit; `"servers"` is enforced on create (quota). `null` removes it. */
  setQuota(name: string, limit: number | null): void;
  /** Deprecates a type, everywhere or at one location; `null` lifts it. */
  setDeprecation(
    type: string,
    deprecation: { announced: number; unavailableAfter: number } | null,
    location?: string,
  ): void;
  /** Stops offering a type at one location, or everywhere (creates there are then refused). */
  withdraw(type: string, location?: string): void;
  /** Puts a resource in place directly, with no call: any carrier, any `createdAt`. */
  seed<K extends ResourceKind>(kind: K, s?: FakeSeed<K>): FakeResources[K];
  /** Changes a resource in place (its `state`, say), with no call. */
  update<K extends ResourceKind>(
    kind: K,
    providerId: string,
    patch: Partial<Omit<FakeResources[K], "providerId" | "carrier">>,
  ): void;
  /** Copies of every resource of a kind, with the fake's own fields. */
  resources<K extends ResourceKind>(kind: K): FakeResources[K][];
};
```

The fake: an adapter, plus what a test scripts and reads.

- `calls`: every call that reached it, in order, as [`FakeCall`](#fakecall)s.
- `fail(method, times, error)`: the next `times` calls of `method` throw `error` (one of [`FAKE_ERRORS`](#fake_errors)) without effect.
- `loseResponse(method)`: the next call of `method` takes effect, then throws as if its reply were lost.
- `setStock`, `setPrice`, `setQuota`, `setDeprecation` and `withdraw`: change its catalog, for the next sync and for creates.
- `seed(kind, …)`: puts a resource in place with no call, with any carrier and creation time, as adoption and the sweep would find one.
- `update(kind, providerId, patch)`: changes a resource in place.
- `resources(kind)`: copies of every resource of a kind.

## `FakeAdapterOptions`

```ts
export type FakeAdapterOptions = {
  /** The provider it stands in for; defaults to the first provider name. */
  provider?: ProviderName;
  capabilities?: FakeCapabilities;
  /** Replaces the default catalog (`FAKE_LOCATIONS`, three types). */
  catalog?: { locations?: CatalogLocation[]; types?: CatalogType[] };
  /** Items per `list` page; default 50. */
  pageSize?: number;
  /** Called with each call as it reaches the fake, before it takes effect. */
  onCall?: (call: FakeCall) => void | Promise<void>;
};
```

What [`createFakeAdapter`](#createfakeadapter) takes.

## `FakeCapabilities`

```ts
export type FakeCapabilities = Partial<
  Omit<Capabilities, "carriers" | "failover" | "firewalls">
> & {
  firewalls?:
    | false
    | (Omit<Exclude<Capabilities["firewalls"], false>, "denyAllOutbound"> & {
        denyAllOutbound?: boolean;
      });
  carriers?: Partial<Capabilities["carriers"]>;
  failover?: Partial<Capabilities["failover"]>;
};
```

Declarations for a fake: any part of [`Capabilities`](types.md#capabilities), with `carriers` and `failover` partial too, and `firewalls.denyAllOutbound` optional: absent, it is the `outbound` given, so `{ attach: "atCreate", outbound: false }` declares Vultr's shape. Hetzner's shape gives it: `{ attach: "atCreate", outbound: true, denyAllOutbound: false }`. A full `Capabilities` fits.

## `FakeCall`

```ts
export type FakeCall = { method: FakeMethod; args: unknown[] };
```

A call that reached the fake: its method and arguments, copied.

## `FakeMethod`

```ts
export type FakeMethod =
  | `${Group}.${CommonOp}`
  | "servers.create"
  | "servers.power"
  | "reservedIps.create"
  | "reservedIps.attach"
  | "reservedIps.detach"
  | "firewalls.create"
  | "firewalls.update"
  | "firewalls.attach"
  | "firewalls.detach"
  | "sshKeys.create"
  | "images.snapshot"
  | "images.copy"
  | "images.resolveBase"
  | "catalog.locations"
  | "catalog.types"
  | "catalog.quotas";
```

The methods `calls`, `fail` and `loseResponse` name, such as `servers.create` or `firewalls.update`.

## `FAKE_ERRORS`

```ts
export const FAKE_ERRORS = {
  capacity: {
    status: 503,
    code: "capacity_unavailable",
    message: "no capacity for this server type in this location",
  },
  quota: {
    status: 403,
    code: "quota_exceeded",
    message: "the account's limit is reached",
  },
  busy: {
    status: 423,
    code: "locked",
    message: "the resource is locked by another action",
  },
  notFound: { status: 404, code: "not_found", message: "no such resource" },
  invalid: {
    status: 422,
    code: "invalid_input",
    message: "the request is invalid",
  },
  rateLimited: {
    status: 429,
    code: "rate_limited",
    message: "too many requests",
    retryAfter: 1,
  },
  credentials: {
    status: 401,
    code: "unauthorized",
    message: "the token is invalid",
  },
  transient: {
    status: 503,
    code: "unavailable",
    message: "the service is unavailable",
  },
  /** What `loseResponse` throws: the request went out, no reply came back. */
  lost: { status: 0, message: "the connection closed before the reply" },
} as const satisfies Record<string, ProviderHttpError>;
```

Provider errors to script with `fail`: each is classified as a real adapter would classify it, so `capacity` and `quota` fail a region over, `busy` and `rateLimited` are retried (a rate-limited server create is queued again, up to five attempts; a rate-limited reserved-IP, snapshot or copy create still fails at once), and `lost` is a reply that never came.
