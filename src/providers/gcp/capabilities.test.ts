import { describe, expect, test } from "vitest";
import { CAPABILITIES } from "../capabilities.js";
import { GCP_CAPABILITIES } from "./capabilities.js";
import { gcpAdapter } from "./index.js";

describe("GCP capabilities", () => {
  test("declares exactly the settled contract", () => {
    expect(GCP_CAPABILITIES).toEqual({
      reservedIps: { attach: "atCreate", pinsLocation: true },
      scope: { firewall: "account", sshKey: "account" },
      firewalls: {
        attach: "selectorTag",
        outbound: true,
        denyAllOutbound: true,
      },
      sshKeys: "inline",
      images: { regional: false, copy: false, snapshotReboots: false },
      power: true,
      stock: false,
      quotas: true,
      prices: "bestEffort",
      bootScript: { encoding: "plain", maxBytes: 262_144, gate: "none" },
      carriers: {
        server: "labels",
        reservedIp: "name",
        firewall: "description",
        sshKey: "none",
        image: "labels",
      },
      failover: { capacity: true, quota: true },
    });
    expect(CAPABILITIES.gcp).toBe(GCP_CAPABILITIES);
    expect(gcpAdapter.capabilities).toBe(GCP_CAPABILITIES);
    expect(Object.isFrozen(GCP_CAPABILITIES.carriers)).toBe(true);
  });
});

describe("GCP adapter", () => {
  test("classifies with Google's codes", () => {
    expect(
      gcpAdapter.classify({
        status: 503,
        code: "ZONE_RESOURCE_POOL_EXHAUSTED",
        message: "",
      }),
    ).toBe("capacity");
  });
});
