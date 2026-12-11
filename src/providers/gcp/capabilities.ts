import { deepFreeze } from "../../shared/freeze.js";
import type { Capabilities } from "../types.js";

/**
 * What Google Compute Engine can do, from the Compute Engine REST reference
 * and guides (read 2026-12-11) and the settled contract of the GCP adapter
 * plan. A fleet location is a zone (`europe-west4-a`); regional things
 * (addresses, region quotas) take the zone's region.
 */
export const GCP_CAPABILITIES: Capabilities = deepFreeze({
  // A static external address is regional; it is bound in the insert
  // (`accessConfigs[0].natIP`), so there is no window with an ephemeral
  // IP. It binds in any zone of its region, so the pin is the region
  // (`reservedIps.regionOf`, since 0.3.0).
  reservedIps: { attach: "atCreate", pinsLocation: true },
  // VPC firewall rules are global, so declared firewalls are made once per
  // account; key sets go inline and make no provider object.
  scope: { firewall: "account", sshKey: "account" },
  // A declared firewall is a group of VPC firewall rules applying to
  // instances that carry its selector network tag; egress rules and a
  // deny-all egress rule are both expressible.
  firewalls: { attach: "selectorTag", outbound: true, denyAllOutbound: true },
  // No key resource: `<user>:<key>` lines in the instance's `ssh-keys`
  // metadata, user `fleet`.
  sshKeys: "inline",
  // Custom images are global (no location pin, no copy); an image of a
  // running server is taken with `forceCreate` and reboots nothing.
  images: { regional: false, copy: false, snapshotReboots: false },
  // `instances.start`, `stop`, `reset`.
  power: true,
  // GCP has no stock signal: the catalog says `null`.
  stock: false,
  // `projects.get`'s project-wide quotas, read once account-wide, and the
  // region quotas of each candidate and catalog location (`regions.get`,
  // `catalog.locationQuotas`, since 0.3.0), stored at that location.
  quotas: true,
  // Built from the Cloud Billing Catalog's per-family core and RAM SKUs:
  // a type without one unambiguous price per region gets none.
  prices: "bestEffort",
  // Metadata `startup-script`: plain text, at most 256 KB a value, every
  // zone, run by the guest environment at every boot.
  bootScript: { encoding: "plain", maxBytes: 262_144, gate: "none" },
  carriers: {
    // Labels `convex-fleet-fleet`/`convex-fleet-token`, set in the insert.
    server: "labels",
    // An address's labels are set only by `setLabels` after the insert;
    // its name (unique per region) carries the carrier atomically.
    reservedIp: "name",
    // Firewall rules have no labels: each rule's description ends in it.
    firewall: "description",
    // Keys go inline: no provider object.
    sshKey: "none",
    // Labels in the image insert (UNVERIFIED until the recording run).
    image: "labels",
  },
  // From Google's documented codes (`ZONE_RESOURCE_POOL_EXHAUSTED…`,
  // `QUOTA_EXCEEDED`). The live test (2026-12-11) recorded and classed a
  // `QUOTA_EXCEEDED` refusal; no capacity refusal was provoked.
  failover: { capacity: true, quota: true },
});
