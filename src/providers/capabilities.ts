// A companion of `registry.ts`: each built-in adapter's declarations, with
// none of its request code, so the client can read them without bundling
// the adapters. The adapters use these same constants.
import { deepFreeze } from "../shared/freeze.js";
import type { Capabilities, ProviderName } from "../shared/types.js";
import { AWS_CAPABILITIES } from "./aws/capabilities.js";
import { DIGITALOCEAN_CAPABILITIES } from "./digitalocean/capabilities.js";
import { GCP_CAPABILITIES } from "./gcp/capabilities.js";
import { HETZNER_CAPABILITIES } from "./hetzner/capabilities.js";
import { LINODE_CAPABILITIES } from "./linode/capabilities.js";
import { VULTR_CAPABILITIES } from "./vultr/capabilities.js";

/** What each built-in adapter declares. */
export const CAPABILITIES: Readonly<Record<ProviderName, Capabilities>> =
  deepFreeze({
    hetzner: HETZNER_CAPABILITIES,
    aws: AWS_CAPABILITIES,
    vultr: VULTR_CAPABILITIES,
    linode: LINODE_CAPABILITIES,
    digitalocean: DIGITALOCEAN_CAPABILITIES,
    gcp: GCP_CAPABILITIES,
  });
