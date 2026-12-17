import type {
  GenericActionCtx,
  GenericDataModel,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import type { Fleet, FleetOptions } from "../../src/client/index.js";

/**
 * The public names the API reference must document. `reference.test.ts` checks
 * each has a heading in `docs/reference/`; the assertions at the bottom make
 * `tsc` fail when one of these lists drifts from the class or the options type.
 * This file holds only constants and types, no Convex functions.
 */

/** Every key of `Fleet`, including the public `component` and `options`. */
export const FLEET_MEMBERS = [
  "component",
  "options",
  "createServer",
  "delete",
  "power",
  "createReservedIp",
  "snapshot",
  "copy",
  "get",
  "list",
  "refresh",
  "usage",
  "usagePage",
  "bootedHandler",
  "tick",
  "sweep",
  "sweepReport",
  "adopt",
  "adoptReport",
  "protect",
  "unprotect",
  "syncCatalog",
  "catalog",
  "availability",
  "accounts",
  "capabilities",
] as const;

/** Every key of `FleetOptions`, documented as `options.<key>`. */
export const OPTIONS = [
  "fleetId",
  "accounts",
  "regions",
  "firewalls",
  "keySets",
  "credentials",
  "bootScript",
  "onEvent",
  "sweep",
  "retention",
  "bootDeadline",
  "bootUrlBase",
  "testEndpoints",
] as const;

/**
 * Which `ctx` each method of `Fleet` accepts, worded as the overview's table
 * in `docs/reference/README.md` words it. `reference.test.ts` checks the table
 * matches this; the assertions at the bottom make `tsc` fail when a label no
 * longer matches the method's real first parameter, or a method is missing.
 */
export const CONTEXTS = {
  createServer: "mutation or action",
  delete: "mutation or action",
  power: "mutation or action",
  createReservedIp: "mutation or action",
  snapshot: "mutation or action",
  copy: "mutation or action",
  get: "query, mutation or action",
  list: "query, mutation or action",
  refresh: "mutation or action",
  usage: "action only",
  usagePage: "query, mutation or action",
  bootedHandler: "no ctx",
  tick: "mutation or action",
  sweep: "mutation or action",
  sweepReport: "query, mutation or action",
  adopt: "mutation or action",
  adoptReport: "query, mutation or action",
  protect: "mutation or action",
  unprotect: "mutation or action",
  syncCatalog: "mutation or action",
  catalog: "query, mutation or action",
  availability: "query, mutation or action",
  accounts: "query, mutation or action",
  capabilities: "no ctx",
} as const;

export type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
export type Expect<T extends true> = T;

export type _members = Expect<
  Equals<keyof Fleet, (typeof FLEET_MEMBERS)[number]>
>;
export type _options = Expect<
  Equals<keyof FleetOptions, (typeof OPTIONS)[number]>
>;

/** Every callable member of `Fleet`. */
type CallableMember = Exclude<keyof Fleet, "component" | "options">;

/** Whether `F`'s first parameter accepts a real Convex context `C`. */
type Accepts<F, C> = F extends (ctx: infer P, ...rest: never[]) => unknown
  ? [C] extends [P]
    ? true
    : false
  : false;

type Q = GenericQueryCtx<GenericDataModel>;
type M = GenericMutationCtx<GenericDataModel>;
type A = GenericActionCtx<GenericDataModel>;

/** The table's wording for what `F` accepts; `never` for any other mix. */
type ContextLabel<F> = F extends () => unknown
  ? "no ctx"
  : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [true, true, true]
    ? "query, mutation or action"
    : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [false, true, true]
      ? "mutation or action"
      : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [
            false,
            false,
            true,
          ]
        ? "action only"
        : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [
              false,
              false,
              false,
            ]
          ? "no ctx"
          : never;

export type _contextKeys = Expect<
  Equals<keyof typeof CONTEXTS, CallableMember>
>;
export type _contexts = Expect<
  Equals<
    typeof CONTEXTS,
    { readonly [K in keyof typeof CONTEXTS]: ContextLabel<Fleet[K]> }
  >
>;
