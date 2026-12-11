import { deepFreeze } from "../../shared/freeze.js";
import type { Capabilities } from "../types.js";

/**
 * What DigitalOcean can do, from the audit (`digitalocean/openapi` main
 * `f2177fe`) and the API reference.
 */
export const DIGITALOCEAN_CAPABILITIES: Capabilities = deepFreeze({
  // No reserved-IP field at create: reserved to a region, then assigned
  // with an action, one IP to one droplet.
  reservedIps: { attach: "afterReady", pinsLocation: true },
  // A firewall can't be named in a droplet create; it selects droplets by tag.
  scope: { firewall: "account", sshKey: "account" },
  firewalls: { attach: "selectorTag", outbound: true, denyAllOutbound: true },
  sshKeys: "object",
  // Snapshots are held per region. A `transfer` adds a region to the same
  // image id (`sameObject`: no second row). A live snapshot doesn't reboot the droplet (product
  // docs, "Snapshot Droplets": taken "without powering off your Droplet").
  images: { regional: true, copy: "sameObject", snapshotReboots: false },
  power: true,
  // `available` on `/sizes` and `/regions`.
  stock: true,
  // `GET /v2/account`: `droplet_limit`, `floating_ip_limit`.
  quotas: true,
  // `/sizes` prices every size in USD.
  prices: "complete",
  // `user_data` "must be plain text and may not exceed 64 KiB"; only
  // regions whose `features` include `metadata` take it.
  bootScript: {
    encoding: "plain",
    maxBytes: 65_536,
    gate: "locationCapability",
  },
  carriers: {
    // Bare-string tags `convex-fleet-fleet:<id>`, `convex-fleet-token:<token>`
    // (tag names `^[a-zA-Z0-9_\-\:]+$`, ≤255), filterable with `?tag_name=`.
    server: "tags",
    // The reserved-IP model has nowhere to put anything.
    reservedIp: "none",
    // `name` only (`^[a-zA-Z0-9][a-zA-Z0-9\.-]+$`: the carrier fits).
    firewall: "name",
    sshKey: "name",
    // `name` at create (tags only afterwards).
    image: "name",
  },
  // Capacity recorded live in Task 19 (a size not in the region) fails
  // over; the quota (droplet limit) reply was not provoked, so it doesn't.
  failover: { capacity: true, quota: false },
});
