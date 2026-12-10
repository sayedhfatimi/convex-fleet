import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { vFleetEvent } from "../../../src/client/index.js";

export default defineSchema({
  /** Every event the live fleets raised, for the driver to read back. */
  fleetEvents: defineTable({
    event: vFleetEvent,
    server: v.optional(v.string()),
    at: v.number(),
  }).index("by_server", ["server", "at"]),
});
