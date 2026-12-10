import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { vFleetEvent } from "../../src/client/index.js";

export default defineSchema({
  /**
   * Every event the fleet raised (`fleet.ts`'s `onEvent`), with `server`:
   * the id the app holds for it (`attemptOf ?? id`).
   */
  fleetEvents: defineTable({
    event: vFleetEvent,
    server: v.optional(v.string()),
    at: v.number(),
  }).index("by_server", ["server", "at"]),
});
