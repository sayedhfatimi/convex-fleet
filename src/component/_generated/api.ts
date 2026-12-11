/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as adopt from "../adopt.js";
import type * as boot from "../boot.js";
import type * as calls from "../calls.js";
import type * as catalog from "../catalog.js";
import type * as config from "../config.js";
import type * as credentials from "../credentials.js";
import type * as events from "../events.js";
import type * as leases from "../leases.js";
import type * as listing from "../listing.js";
import type * as materialise from "../materialise.js";
import type * as pinning from "../pinning.js";
import type * as queries from "../queries.js";
import type * as reconcile from "../reconcile.js";
import type * as regions from "../regions.js";
import type * as resources from "../resources.js";
import type * as retention from "../retention.js";
import type * as sweep from "../sweep.js";
import type * as usage from "../usage.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  adopt: typeof adopt;
  boot: typeof boot;
  calls: typeof calls;
  catalog: typeof catalog;
  config: typeof config;
  credentials: typeof credentials;
  events: typeof events;
  leases: typeof leases;
  listing: typeof listing;
  materialise: typeof materialise;
  pinning: typeof pinning;
  queries: typeof queries;
  reconcile: typeof reconcile;
  regions: typeof regions;
  resources: typeof resources;
  retention: typeof retention;
  sweep: typeof sweep;
  usage: typeof usage;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {
  hetzner: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"hetzner">;
  aws: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"aws">;
  vultr: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"vultr">;
  linode: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"linode">;
  digitalocean: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"digitalocean">;
  gcp: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"gcp">;
  callbacks: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"callbacks">;
};
