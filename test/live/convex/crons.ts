import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

/**
 * The tick only: reconciliation and the boot deadline. The catalog and the
 * sweep run on demand from the driver (`test/live/run.ts`), never on a
 * schedule, so nothing reads or deletes in the accounts between steps.
 */
const crons = cronJobs();
crons.interval("fleet tick", { minutes: 1 }, internal.fleet.tick);

export default crons;
