import type { FleetAdapter } from "../types.js";
import { DIGITALOCEAN_CAPABILITIES } from "./capabilities.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { sshKeys } from "./keys.js";
import { makeServers } from "./servers.js";

export { DIGITALOCEAN_CAPABILITIES };

const capabilities = DIGITALOCEAN_CAPABILITIES;

export const digitaloceanAdapter: FleetAdapter = {
  provider: "digitalocean",
  capabilities,
  classify,
  servers: makeServers(capabilities),
  reservedIps,
  firewalls,
  sshKeys,
  images,
  catalog,
};
