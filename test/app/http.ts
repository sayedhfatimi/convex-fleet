import {
  componentsGeneric,
  httpRouter,
  makeFunctionReference,
} from "convex/server";
import { Fleet } from "../../src/client/index.js";
import type { ComponentApi } from "../../src/component/_generated/component.js";

/**
 * The test app mounts the booted handler as an app does. The handler reads
 * nothing from the options, so these need only be valid.
 */
const fleet = new Fleet(componentsGeneric().fleet as unknown as ComponentApi, {
  fleetId: "dev",
  accounts: [{ id: "main", provider: "hetzner" }],
  credentials: {
    query: makeFunctionReference<"query">("credentials:query") as never,
  },
  bootUrlBase: "https://app.example.test/fleet/booted",
});

const http = httpRouter();
http.route({
  path: "/fleet/booted",
  method: "POST",
  handler: fleet.bootedHandler(),
});
export default http;
