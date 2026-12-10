import { type GenericActionCtx, internalActionGeneric } from "convex/server";
import { script } from "./script.js";

/**
 * Stands in for an app action: runs whatever the test set in `script.act`
 * with a real action ctx (each `runQuery` its own transaction).
 */
export const run = internalActionGeneric({
  args: {},
  handler: async (ctx: GenericActionCtx<never>) => await script.act(ctx),
});
