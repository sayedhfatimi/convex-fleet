import { deepFreeze } from "../../shared/freeze.js";
import type { Capabilities } from "../../shared/types.js";

/**
 * What the Vultr adapter declares (the audit's Vultr facts, and the Vultr API
 * v2 reference):
 * - reserved IPs attach after the instance is `active` (`attach` polls);
 *   `reserved_ipv4` at create is documented but proven only in Task 19, which
 *   flips `attach` to `atCreate`, the create already honouring it;
 * - one firewall group per instance, given at create (`firewall_group_id`);
 * - SSH keys are account objects (`sshkey_id[]`);
 * - snapshots are account-wide and have no copy; whether one reboots the
 *   instance is undocumented (declared false, Task 19);
 * - stock from `/regions/{id}/availability`; no limits API; prices in USD;
 * - `user_data` is base64; its size limit is undocumented: 64 KiB here, the
 *   other providers' ceiling, until Task 19 proves otherwise; no location gate
 *   is documented;
 * - carriers: tags on instances, the end of a reserved IP's label and an SSH
 *   key's name, the end of a firewall group's and a snapshot's description;
 * - capacity: a plan not offered in the region (400, recorded live in
 *   Task 19) fails over; quota is unrecorded, so it doesn't.
 */
export const VULTR_CAPABILITIES: Capabilities = deepFreeze({
  reservedIps: { attach: "afterReady", pinsLocation: true },
  scope: { firewall: "account", sshKey: "account" },
  // Group rules carry no outbound side (`firewalls.outbound` throws).
  firewalls: { attach: "atCreate", outbound: false, denyAllOutbound: false },
  sshKeys: "object",
  images: { regional: false, copy: false, snapshotReboots: false },
  power: true,
  stock: true,
  quotas: false,
  prices: "complete",
  bootScript: { encoding: "base64", maxBytes: 65536, gate: "none" },
  carriers: {
    server: "tags",
    reservedIp: "name",
    firewall: "description",
    sshKey: "name",
    image: "description",
  },
  failover: { capacity: true, quota: false },
});
