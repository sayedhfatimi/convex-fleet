import { httpRouter } from "convex/server";
import { fleet } from "./fleet";

const http = httpRouter();

/** Where a live-test server's boot script POSTs its token (`bootUrlBase`). */
http.route({
  path: "/fleet/booted",
  method: "POST",
  handler: fleet.bootedHandler(),
});

export default http;
