import type { Capabilities, FleetAdapter } from "../types.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { servers } from "./servers.js";

/**
 * Linode (Akamai), API v4 over `fetch`. Facts from `linode-api-openapi`
 * 4.229.1 and the audit's provider section.
 */
export const LINODE_CAPABILITIES: Capabilities = {
  // `ipv4: [address]` on the instance create; one unassigned reserved IP,
  // same region.
  reservedIps: { attach: "atCreate", pinsLocation: true },
  // `firewall_id` on the instance create.
  scope: { firewall: "account", sshKey: "account" },
  firewalls: { attach: "atCreate", outbound: true },
  // `authorized_keys` inline; no key object, no rows.
  sshKeys: "inline",
  // Private images are account-wide; there is no copy; capture does not reboot.
  images: { regional: false, copy: false, snapshotReboots: false },
  // boot, shutdown, reboot.
  power: true,
  // `/regions/availability`.
  stock: true,
  // No limits API.
  quotas: false,
  // `/linode/types`: `price` and `region_prices` for every type.
  prices: "complete",
  bootScript: {
    encoding: "base64",
    // The spec: user data "can't exceed 65535 bytes when encoded". Read
    // strictly, as the encoded size: base64 of 49149 bytes is 65532.
    // Task 19 may find the raw size is what counts (then 65535).
    maxBytes: 49_149,
    // Only regions whose capabilities include `Metadata`.
    gate: "locationCapability",
  },
  carriers: {
    server: "tags",
    // Reserved-IP tags exist (GA 2026-07-01) and are sent at create, but are
    // declared only once Task 19 confirms them live.
    reservedIp: "none",
    firewall: "tags",
    // Keys go inline: no provider object to carry anything.
    sshKey: "none",
    image: "tags",
  },
  // No documented capacity or quota error: no matcher until Task 19.
  failover: { capacity: false, quota: false },
};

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
