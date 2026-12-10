import type { FleetAdapter } from "../types.js";
import { AWS_CAPABILITIES } from "./capabilities.js";
import { catalog } from "./catalog.js";
import { classify } from "./errors.js";
import { firewalls } from "./firewalls.js";
import { images } from "./images.js";
import { reservedIps } from "./ips.js";
import { sshKeys } from "./keys.js";
import { servers } from "./servers.js";

/**
 * AWS (EC2), through signed `fetch` calls only: the EC2 Query API, Service
 * Quotas and the Price List API. Every call is regional: `location` is the
 * region (`eu-central-1`), and a region-scoped method without one is
 * `VALIDATION`. Credentials are `{ accessKeyId, secretAccessKey,
 * sessionToken? }`.
 */
export const awsAdapter: FleetAdapter = {
  provider: "aws",
  capabilities: AWS_CAPABILITIES,
  classify,
  servers,
  reservedIps,
  firewalls,
  sshKeys,
  images,
  catalog,
};
