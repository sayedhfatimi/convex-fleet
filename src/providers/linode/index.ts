import type { FleetAdapter } from "../types.js";
import { LINODE_CAPABILITIES } from "./capabilities.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { servers } from "./servers.js";

export { LINODE_CAPABILITIES };

export const linodeAdapter: FleetAdapter = {
  provider: "linode",
  capabilities: LINODE_CAPABILITIES,
  classify,
  servers: servers(LINODE_CAPABILITIES),
  reservedIps: reservedIps(),
  firewalls: firewalls(),
  images: images(),
  catalog: catalog(),
};
