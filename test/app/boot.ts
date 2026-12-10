import { internalQueryGeneric } from "convex/server";
import { bootScriptArgs } from "../../src/shared/validators.js";
import { script } from "./script.js";

/** Stands in for the app's `bootScript` handle: renders from the URL and params. */
export const render = internalQueryGeneric({
  args: bootScriptArgs,
  handler: async (_ctx, args) => {
    script.bootCalls.push(args);
    return script.render(args);
  },
});
