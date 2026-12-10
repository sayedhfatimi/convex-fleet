import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

/**
 * The fleet's three schedules, each through an internal wrapper in
 * `fleet.ts`: `tick` every minute, the sweep daily and the catalog hourly.
 * Don't run sweeps closer together than one takes: nothing stops two from
 * overlapping.
 */
const crons = cronJobs();
crons.interval("fleet tick", { minutes: 1 }, internal.fleet.tick);
crons.daily("fleet sweep", { hourUTC: 3, minuteUTC: 30 }, internal.fleet.sweep);
crons.hourly("fleet catalog", { minuteUTC: 10 }, internal.fleet.syncCatalog);

export default crons;
