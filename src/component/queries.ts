import { v } from "convex/values";
import { query } from "./_generated/server.js";

/** Liveness probe: proves the component is mounted and callable. */
export const ping = query({
  args: {},
  returns: v.string(),
  handler: async () => "ok",
});
