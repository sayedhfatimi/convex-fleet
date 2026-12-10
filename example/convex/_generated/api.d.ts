/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as bootScript from "../bootScript.js";
import type * as crons from "../crons.js";
import type * as fleet from "../fleet.js";
import type * as http from "../http.js";
import type * as probes from "../probes.js";
import type * as readmeExamples from "../readmeExamples.js";
import type * as referenceNames from "../referenceNames.js";
import type * as referenceSignatures from "../referenceSignatures.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  bootScript: typeof bootScript;
  crons: typeof crons;
  fleet: typeof fleet;
  http: typeof http;
  probes: typeof probes;
  readmeExamples: typeof readmeExamples;
  referenceNames: typeof referenceNames;
  referenceSignatures: typeof referenceSignatures;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  fleet: import("../../../src/component/_generated/component.js").ComponentApi<"fleet">;
};
