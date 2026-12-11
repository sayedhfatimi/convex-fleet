/// <reference types="vite/client" />
import {
  type GenericActionCtx,
  type GenericSchema,
  makeFunctionReference,
  type SchemaDefinition,
} from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import { vi } from "vitest";
import { Fleet, type FleetOptions } from "../src/client/index.js";
import {
  createFakeAdapter,
  type FakeAdapter,
  type FakeCapabilities,
} from "../src/providers/fake.js";
import { registerAdapter } from "../src/providers/registry.js";
import type { ProviderName } from "../src/shared/types.js";
import { register } from "../src/test.js";
import appSchema from "./app/schema.js";
import { script } from "./app/script.js";

const appModules = import.meta.glob("./app/**/*.*s");

/** The test app's handles (`test/app`), as an app passes them. */
export const credentialsQuery = makeFunctionReference<"query">(
  "credentials:query",
) as unknown as Extract<
  FleetOptions["credentials"],
  { query: unknown }
>["query"];
export const credentialsAction = makeFunctionReference<"action">(
  "credentials:action",
) as unknown as Extract<
  FleetOptions["credentials"],
  { action: unknown }
>["action"];
export const bootRender = makeFunctionReference<"query">(
  "boot:render",
) as unknown as Extract<
  NonNullable<FleetOptions["bootScript"]>,
  { query: unknown }
>["query"];
export const onEvent = makeFunctionReference<"mutation">(
  "hooks:onEvent",
) as unknown as NonNullable<FleetOptions["onEvent"]>;

const actRun = makeFunctionReference<"action">("act:run");

/**
 * Runs `fn` inside an app action (`test/app/act.ts`), with a real action
 * ctx: each `runQuery` there is its own transaction.
 */
export async function inAction<T>(
  t: TestConvex<SchemaDefinition<GenericSchema, boolean>>,
  fn: (ctx: GenericActionCtx<never>) => Promise<T>,
): Promise<T> {
  script.act = fn;
  return (await t.action(actRun, {})) as T;
}

export const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const BOOT_URL_BASE = "https://app.example.test/fleet/booted";

/** The component's pools, each with its batch worker. */
export const POOLS = [
  "hetzner",
  "aws",
  "vultr",
  "linode",
  "digitalocean",
  "gcp",
  "callbacks",
] as const;

/** The component, each pool, and each pool's batch worker. */
export const COMPONENT_PATHS = ["fleet"].concat(
  ...POOLS.map((pool) => [`fleet/${pool}`, `fleet/${pool}/batchWorker`]),
);

/**
 * How far `settle` looks ahead: past a create's lease requeues and a read's
 * retries, short of the reconciliation's own schedule.
 */
const SETTLE_MS = 30 * SECOND;

export type Row = Record<string, unknown> & { _id: string; status: string };
type Db = {
  get(id: string): Promise<Row | null>;
  insert(table: string, doc: Record<string, unknown>): Promise<string>;
  patch(id: string, fields: Record<string, unknown>): Promise<void>;
  query(table: string): { collect(): Promise<Row[]> };
  system: { query(table: string): { collect(): Promise<Row[]> } };
};
export type ComponentCtx = {
  db: Db;
  runMutation(ref: unknown, args: unknown): Promise<unknown>;
};
type InComponent = {
  runInComponent<T>(
    path: string,
    fn: (ctx: ComponentCtx) => Promise<T>,
  ): Promise<T>;
};

/**
 * Drives the app's and the component's scheduled work on fake timers,
 * reading when each scheduled function is due, so the clock moves exactly
 * from one to the next (convex-objects' harness).
 */
export function clock(t: TestConvex<SchemaDefinition<GenericSchema, boolean>>) {
  const nextDue = async (): Promise<number | undefined> => {
    const lists: Row[][] = [
      (await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      )) as unknown as Row[],
    ];
    for (const path of COMPONENT_PATHS) {
      lists.push(
        await (t as unknown as InComponent).runInComponent(path, (ctx) =>
          ctx.db.system.query("_scheduled_functions").collect(),
        ),
      );
    }
    let next: number | undefined;
    for (const f of lists.flat()) {
      if ((f.state as { kind: string }).kind !== "pending") continue;
      const at = f.scheduledTime as number;
      if (next === undefined || at < next) next = at;
    }
    return next;
  };

  /** Runs, in time order, every scheduled function due within `windowMs`. */
  const settle = async (windowMs = SETTLE_MS) => {
    const until = Date.now() + windowMs;
    for (let i = 0; i < 10_000; i++) {
      await t.finishInProgressScheduledFunctions();
      const next = await nextDue();
      if (next === undefined || next > until) return;
      vi.advanceTimersByTime(Math.max(0, next - Date.now()));
    }
    throw new Error("settle: scheduled work never ran out");
  };
  /** Runs everything due up to `at`, sets the clock to `at`, then settles. */
  const until = async (at: number) => {
    await settle(at - Date.now());
    if (Date.now() < at) vi.advanceTimersByTime(at - Date.now());
    await settle();
  };
  const advance = (ms: number) => until(Date.now() + ms);
  return { settle, until, advance };
}

export type SetupOptions = {
  /** The provider the fake stands in for; default `hetzner`. */
  provider?: ProviderName;
  capabilities?: FakeCapabilities;
  /** Items per fake `list` page; the fake's default otherwise. */
  pageSize?: number;
  /** Overrides of the default fleet options. */
  options?: Partial<FleetOptions>;
};

/**
 * A convex-test app with the component, the fake adapter for one provider
 * (account `main`), the test app's credentials query, boot-script query and
 * `onEvent` hook. Run with fake timers set to `NOW`.
 */
export function setup(o: SetupOptions = {}) {
  const provider = o.provider ?? "hetzner";
  const fake: FakeAdapter = createFakeAdapter({
    provider,
    ...(o.capabilities ? { capabilities: o.capabilities } : {}),
    ...(o.pageSize === undefined ? {} : { pageSize: o.pageSize }),
  });
  registerAdapter(provider, fake);
  const t = convexTest(appSchema, appModules);
  const component = register(t, "fleet");

  const defaults: FleetOptions = {
    fleetId: "dev",
    accounts: [{ id: "main", provider }],
    credentials: { query: credentialsQuery },
    bootScript: { query: bootRender },
    onEvent,
    bootUrlBase: BOOT_URL_BASE,
  };
  const makeFleet = (over: Partial<FleetOptions> = {}) =>
    new Fleet(component, {
      ...defaults,
      ...o.options,
      ...over,
    } as FleetOptions);
  const fleet = makeFleet();

  const inComponent = <T>(
    fn: (ctx: ComponentCtx) => Promise<T>,
    path = "fleet",
  ) => (t as unknown as InComponent).runInComponent<T>(path, fn);
  const row = (id: string) => inComponent((ctx) => ctx.db.get(id));
  const rows = (table: string, path = "fleet") =>
    inComponent((ctx) => ctx.db.query(table).collect(), path);
  const scheduled = (path: string) =>
    inComponent(
      (ctx) => ctx.db.system.query("_scheduled_functions").collect(),
      path,
    );

  const { settle, until, advance } = clock(t);

  /** A direct create's input (a region create is written out in full). */
  type CreateInput = Extract<
    Parameters<Fleet["createServer"]>[1],
    { account: string }
  >;
  /** Registers a server create (account `main`, `loc-a`, `small`); doesn't run it. */
  const create = (input: Partial<CreateInput> = {}, by: Fleet = fleet) =>
    t.run((ctx) =>
      by.createServer(ctx, {
        account: "main",
        location: "loc-a",
        serverType: "small",
        image: "base-debian",
        name: "web-1",
        ...input,
      }),
    );
  /** A `created` server: registered, then its create run. */
  const created = async (input: Partial<CreateInput> = {}, by = fleet) => {
    const id = await create(input, by);
    await settle();
    return id;
  };

  /** Runs `fn` with an app action's ctx. */
  const act = <T>(fn: (ctx: GenericActionCtx<never>) => Promise<T>) =>
    inAction(t, fn);

  return {
    t,
    act,
    component,
    fake,
    fleet,
    makeFleet,
    inComponent,
    row,
    rows,
    scheduled,
    settle,
    until,
    advance,
    create,
    created,
  };
}
