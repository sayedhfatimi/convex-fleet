// The registry pattern is ported from convex-objects 0.1.2
// (src/providers/registry.ts), same author, Apache-2.0; keyed here by
// provider name rather than adapter kind.
import type { ProviderName } from "../shared/types.js";
import { awsAdapter } from "./aws/index.js";
import { digitaloceanAdapter } from "./digitalocean/index.js";
import { gcpAdapter } from "./gcp/index.js";
import { hetznerAdapter } from "./hetzner/index.js";
import { linodeAdapter } from "./linode/index.js";
import type { FleetAdapter } from "./types.js";
import { vultrAdapter } from "./vultr/index.js";

/** Built-in adapters, one per provider. */
const builtIn: Record<ProviderName, FleetAdapter> = {
  hetzner: hetznerAdapter,
  aws: awsAdapter,
  vultr: vultrAdapter,
  linode: linodeAdapter,
  digitalocean: digitaloceanAdapter,
  gcp: gcpAdapter,
};

const registered = new Map<ProviderName, FleetAdapter>();

/**
 * Replaces a provider's adapter (tests and consumers plug the fake in
 * here). It is not a config option.
 */
export function registerAdapter(
  provider: ProviderName,
  adapter: FleetAdapter,
): void {
  registered.set(provider, adapter);
}

/** Drops every adapter `registerAdapter` set, restoring the built-in ones. */
export function resetAdapters(): void {
  registered.clear();
}

/** The adapter serving `provider`: a registered one, else the built-in one. */
export function adapterFor(provider: ProviderName): FleetAdapter {
  const adapter = registered.get(provider) ?? builtIn[provider];
  if (!adapter) throw new Error(`no ${provider} adapter registered`);
  return adapter;
}
