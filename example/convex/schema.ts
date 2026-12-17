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
  // sample: omit start
  // The fleet's declarations as a user last saved them, for the docs' app
  // whose users bring their own accounts (`readmeExamples.ts`'s
  // `savedFleet`); the get-started page's schema leaves it out. Not
  // validated here: the `Fleet` constructor checks them on each call.
  fleetSettings: defineTable({ declarations: v.any() }),
  // sample: omit end
});
