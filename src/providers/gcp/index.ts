import type { FleetAdapter } from "../types.js";
import { GCP_CAPABILITIES } from "./capabilities.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { reservedIps } from "./ips.js";
import { makeServers } from "./servers.js";

export { GCP_CAPABILITIES };

const notYet = (): never => {
  throw new Error("the GCP adapter is not built yet");
};

/** Google Compute Engine. The catalog is a placeholder until Task 4 of the plan lands (this branch only). */
export const gcpAdapter: FleetAdapter = {
  provider: "gcp",
  capabilities: GCP_CAPABILITIES,
  classify,
  servers: makeServers(GCP_CAPABILITIES),
  reservedIps,
  firewalls,
  catalog: { locations: notYet, types: notYet },
};
