import type { FirewallDecl, RegionDecl } from "../../../src/client/index.js";

/**
 * GCP's declarations for Task 13 of the GCP adapter plan, shared by the
 * live fleet (`fleet.ts`) and the driver (`../steps.ts`), which checks
 * each firewall's rule group against them. No Convex functions here.
 */

/** A location is a zone: two of `us-central1`, the second for the region case. */
export const GCP_REGION = {
  name: "cflt-gcp",
  candidates: [
    {
      account: "gcp",
      location: "us-central1-a",
      serverType: "e2-micro",
      image: "debian-cloud/debian-12",
    },
    {
      account: "gcp",
      location: "us-central1-b",
      serverType: "e2-micro",
      image: "debian-cloud/debian-12",
    },
  ],
} satisfies RegionDecl;

export const GCP_FIREWALLS = [
  // SSH only from TEST-NET-3, so SSH as `fleet` from anywhere real is
  // refused; 80 from anywhere; `outbound` omitted (an explicit allow-all).
  {
    name: "cflt-gcpfw",
    inbound: [
      { protocol: "tcp", ports: "22", sources: ["203.0.113.0/24"] },
      { protocol: "tcp", ports: "80", sources: ["0.0.0.0/0", "::/0"] },
    ],
  },
  // Every outbound packet denied (`outbound: []`), so the booted call fails.
  {
    name: "cflt-gcpdeny",
    inbound: [{ protocol: "tcp", ports: "22", sources: ["203.0.113.0/24"] }],
    outbound: [],
  },
] satisfies FirewallDecl[];

/** Task 13's price sample, compared with Google's pricing page. */
export const GCP_PRICE_SAMPLE = ["e2-micro", "e2-small", "n2-standard-2"];

/** The regions the price sample is read in. */
export const GCP_PRICE_REGIONS = ["us-central1", "europe-west4"];
