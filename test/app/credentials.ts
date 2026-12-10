import { internalActionGeneric, internalQueryGeneric } from "convex/server";
import { credentialsArgs } from "../../src/shared/validators.js";
import { script } from "./script.js";

/** Stands in for the app's `credentials` handle as a query. */
export const query = internalQueryGeneric({
  args: credentialsArgs,
  handler: async (_ctx, args) => {
    const call = { ...args, via: "query" as const };
    script.calls.push(call);
    return script.respond(call);
  },
});

/** Stands in for the app's `credentials` handle as an action. */
export const action = internalActionGeneric({
  args: credentialsArgs,
  handler: async (_ctx, args) => {
    const call = { ...args, via: "action" as const };
    script.calls.push(call);
    return script.respond(call);
  },
});
