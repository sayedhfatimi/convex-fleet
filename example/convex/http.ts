import { httpRouter } from "convex/server";
import { fleet } from "./fleet";

const http = httpRouter();

/**
 * Where a booted server reports in: the path of `bootUrlBase`. The handler
 * answers `204` once per server and a bodiless `404` to anything else.
 */
http.route({
  path: "/fleet/booted",
  method: "POST",
  handler: fleet.bootedHandler(),
});

export default http;
