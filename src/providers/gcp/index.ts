import { defaultClassify } from "../../shared/classify.js";
import type { FleetAdapter } from "../types.js";
import { GCP_CAPABILITIES } from "./capabilities.js";

export { GCP_CAPABILITIES };

const notYet = (): never => {
  throw new Error("the GCP adapter is not built yet");
};

/** Google Compute Engine. Placeholder methods until Tasks 3-4 of the plan land (this branch only). */
export const gcpAdapter: FleetAdapter = {
  provider: "gcp",
  capabilities: GCP_CAPABILITIES,
  classify: defaultClassify,
  servers: {
    create: notYet,
    get: notYet,
    list: notYet,
    findByToken: notYet,
    delete: notYet,
  },
  catalog: { locations: notYet, types: notYet },
};
