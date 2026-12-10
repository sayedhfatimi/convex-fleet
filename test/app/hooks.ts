import { internalMutationGeneric } from "convex/server";
import { onEventArgs } from "../../src/shared/validators.js";
import { script } from "./script.js";

/** Stands in for the app's `onEvent` hook: records each event it receives. */
export const onEvent = internalMutationGeneric({
  args: onEventArgs,
  handler: async (_ctx, { event }) => {
    script.events.push(event);
    return null;
  },
});

/** A second `onEvent` hook, for a config that changed its handler. */
export const onEventOther = internalMutationGeneric({
  args: onEventArgs,
  handler: async (_ctx, { event }) => {
    script.otherEvents.push(event);
    return null;
  },
});
