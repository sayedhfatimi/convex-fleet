import type { Capabilities, FleetAdapter } from "../types.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { sshKeys } from "./keys.js";
import { makeServers } from "./servers.js";

/**
 * What DigitalOcean can do, from the audit (`digitalocean/openapi` main
 * `f2177fe`) and the API reference.
 */
const capabilities: Capabilities = {
  // No reserved-IP field at create: reserved to a region, then assigned
  // with an action, one IP to one droplet.
  reservedIps: { attach: "afterReady", pinsLocation: true },
  // A firewall can't be named in a droplet create; it selects droplets by tag.
  scope: { firewall: "account", sshKey: "account" },
  firewalls: { attach: "selectorTag", outbound: true },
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
  // Capacity and quota errors are undocumented: nothing fails over on them
  // until a matcher is proven live (Task 19).
  failover: { capacity: false, quota: false },
};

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
