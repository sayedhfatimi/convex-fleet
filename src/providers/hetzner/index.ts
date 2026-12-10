import type { FleetAdapter } from "../types.js";
import { HETZNER_CAPABILITIES } from "./capabilities.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { sshKeys } from "./keys.js";
import { servers } from "./servers.js";

export { HETZNER_CAPABILITIES };

/** The Hetzner Cloud adapter: every call through `fetch`, no SDK. */
export const hetznerAdapter: FleetAdapter = {
  provider: "hetzner",
  capabilities: HETZNER_CAPABILITIES,
  classify,
  servers,
  reservedIps,
  firewalls,
  sshKeys,
  images,
  catalog,
};
