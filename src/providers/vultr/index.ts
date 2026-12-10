import type { Capabilities } from "../../shared/types.js";
import type { FleetAdapter } from "../types.js";
import { VULTR_CAPABILITIES } from "./capabilities.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { sshKeys } from "./keys.js";
import { servers } from "./servers.js";

export { VULTR_CAPABILITIES };

export type VultrAdapterOptions = {
  /** Replaces the declared capabilities (tests, and Task 19's flags). */
  capabilities?: Capabilities;
  /** Between instance reads while a reserved IP waits to attach; default 5 s. */
  pollIntervalMs?: number;
  /** Instance reads before an attach gives up; default 36 (about 3 minutes). */
  pollAttempts?: number;
};

export function createVultrAdapter(
  opts: VultrAdapterOptions = {},
): FleetAdapter {
  // The declared constant itself (the client reads it too); an override is copied.
  const capabilities = opts.capabilities
    ? structuredClone(opts.capabilities)
    : VULTR_CAPABILITIES;
  return {
    provider: "vultr",
    capabilities,
    classify,
    servers: servers(capabilities),
    reservedIps: reservedIps({
      intervalMs: opts.pollIntervalMs ?? 5000,
      attempts: opts.pollAttempts ?? 36,
    }),
    firewalls: firewalls(),
    sshKeys: sshKeys(),
    images: images(),
    catalog: catalog(),
  };
}

export const vultrAdapter: FleetAdapter = createVultrAdapter();
