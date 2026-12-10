import {
  componentsGeneric,
  httpRouter,
  makeFunctionReference,
} from "convex/server";
import { Fleet, type FleetOptions } from "../../src/client/index.js";
import type { ComponentApi } from "../../src/component/_generated/component.js";

/** The mounted fleet's options: the harness's defaults (`test/harness.ts`). */
export const MOUNTED_OPTIONS: FleetOptions = {
  fleetId: "dev",
  accounts: [{ id: "main", provider: "hetzner" }],
  credentials: {
    query: makeFunctionReference<"query">("credentials:query") as never,
  },
  bootScript: {
    query: makeFunctionReference<"query">("boot:render") as never,
  },
  onEvent: makeFunctionReference<"mutation">("hooks:onEvent") as never,
  bootUrlBase: "https://app.example.test/fleet/booted",
};

/**
 * The test app mounts the booted handler as an app does. A test changes
 * `mounted.options` to stand for a deployment whose config changed (the
 * handler passes the config the fleet builds from them on each request).
 */
export const mounted = new Fleet(
  componentsGeneric().fleet as unknown as ComponentApi,
  MOUNTED_OPTIONS,
);

const http = httpRouter();
http.route({
  path: "/fleet/booted",
  method: "POST",
  handler: mounted.bootedHandler(),
});
export default http;
