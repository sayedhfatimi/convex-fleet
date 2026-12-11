import { deepFreeze } from "../../shared/freeze.js";
import type { Capabilities } from "../types.js";

/**
 * What the AWS adapter declares (audit, Providers section):
 * - reservedIps: an Elastic IP is associated once the instance has left
 *   `pending` (RunInstances has no EIP parameter); it is regional, so it
 *   pins a create's location.
 * - firewalls: security groups are named in RunInstances (`SecurityGroupId.N`).
 * - sshKeys: key pairs are regional provider objects.
 * - images: AMIs are regional; CopyImage copies them; CreateImage reboots
 *   the instance unless `NoReboot`.
 * - stock: none (DescribeInstanceTypeOfferings says what a region offers,
 *   not whether it has capacity).
 * - quotas: Service Quotas `L-1216C47A` and `L-0263D0A3`.
 * - prices: the Price List API, best effort.
 * - bootScript: `UserData`, base64, 16 KB before encoding, every region.
 * - carriers: the two carrier tags on every kind, set at create.
 * - failover: the capacity and quota codes are documented.
 */
export const AWS_CAPABILITIES: Capabilities = deepFreeze({
  reservedIps: { attach: "afterReady", pinsLocation: true },
  // Security groups and key pairs belong to a region.
  scope: { firewall: "location", sshKey: "location" },
  firewalls: { attach: "atCreate", outbound: true, denyAllOutbound: true },
  sshKeys: "object",
  images: { regional: true, copy: "newObject", snapshotReboots: true },
  power: true,
  stock: false,
  quotas: true,
  prices: "bestEffort",
  bootScript: { encoding: "base64", maxBytes: 16384, gate: "none" },
  carriers: {
    server: "tags",
    reservedIp: "tags",
    firewall: "tags",
    sshKey: "tags",
    image: "tags",
  },
  failover: { capacity: true, quota: true },
});
