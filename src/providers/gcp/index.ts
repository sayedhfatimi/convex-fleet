import type { FleetAdapter } from "../types.js";
import { GCP_CAPABILITIES } from "./capabilities.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { makeServers } from "./servers.js";

export { GCP_CAPABILITIES };

/**
 * Google Compute Engine: a location is a zone; SSH keys go inline, so
 * there is no `sshKeys` group (as on Linode).
 */
export const gcpAdapter: FleetAdapter = {
  provider: "gcp",
  capabilities: GCP_CAPABILITIES,
  classify,
  servers: makeServers(GCP_CAPABILITIES),
  reservedIps,
  firewalls,
  images,
  catalog,
};
