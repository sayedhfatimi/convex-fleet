import { deepFreeze } from "../../shared/freeze.js";
import type { Capabilities } from "../types.js";

/**
 * What the Hetzner Cloud API can do, as the audit's Providers section and
 * the API reference (https://docs.hetzner.cloud/) establish it.
 */
export const HETZNER_CAPABILITIES: Capabilities = deepFreeze({
  // Primary IPs, bound at create through `public_net.ipv4` (assigning
  // later needs the server off); same location only.
  reservedIps: { attach: "atCreate", pinsLocation: true },
  scope: { firewall: "account", sshKey: "account" },
  // `firewalls: [{ firewall }]` on POST /servers. With no outbound rules a
  // firewall allows all outbound, so `outbound: []` (deny all) has no form.
  firewalls: { attach: "atCreate", outbound: true, denyAllOutbound: false },
  sshKeys: "object",
  // Snapshots are global (no location) and are not copied; create_image
  // does not reboot the server (the reference recommends shutting it down
  // first for a consistent disk).
  images: { regional: false, copy: false, snapshotReboots: false },
  power: true,
  // `server_types[].locations[].available`, "only an indicator".
  stock: true,
  // No limits API; an exceeded limit is a 403 resource_limit_exceeded.
  quotas: false,
  // Every server type lists hourly and monthly prices per location.
  prices: "complete",
  // `user_data`, plain, "limited to 32KiB"; no location gate (the API
  // takes it for system images only, which no location flag expresses).
  bootScript: { encoding: "plain", maxBytes: 32768, gate: "none" },
  // Key/value labels on every kind, filterable by label selector.
  carriers: {
    server: "labels",
    reservedIp: "labels",
    firewall: "labels",
    sshKey: "labels",
    image: "labels",
  },
  // 412 resource_unavailable and 403 resource_limit_exceeded are documented.
  failover: { capacity: true, quota: true },
});
