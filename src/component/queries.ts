import { query } from "./_generated/server.js";

/** Liveness probe: proves the component is mounted and callable. */
export const ping = query({
  args: {},
  handler: async () => "ok",
});
