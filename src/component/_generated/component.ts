/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    adopt: {
      adopt: FunctionReference<
        "mutation",
        "internal",
        {
          account: string;
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          cost?: { currency: string; hourly?: string; monthly?: string };
          group?: string;
          kind: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
          match: {
            ids?: Array<string>;
            label?: Array<string>;
            namePrefix?: string;
          };
          tenant?: string;
        },
        string,
        Name
      >;
      protect: FunctionReference<
        "mutation",
        "internal",
        { id: string },
        null,
        Name
      >;
      report: FunctionReference<
        "query",
        "internal",
        { runId: string },
        null | {
          account: string;
          adopted: number;
          failure?: string;
          findings: Array<{
            action: "adopted" | "noCarrier" | "skipped";
            at: number;
            id?: string;
            location?: string;
            providerId: string;
            reason: string;
          }>;
          finishedAt?: number;
          incomplete?: string;
          kind: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
          more: boolean;
          noCarrier: number;
          pending: number;
          runId: string;
          skipped: number;
          startedAt: number;
        },
        Name
      >;
      unprotect: FunctionReference<
        "mutation",
        "internal",
        { id: string },
        null,
        Name
      >;
    };
    boot: {
      booted: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          tokenHash: string;
        },
        boolean,
        Name
      >;
    };
    catalog: {
      accounts: FunctionReference<
        "query",
        "internal",
        {
          accounts: Array<{
            id: string;
            provider:
              "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
          }>;
        },
        Array<{
          checkedAt?: number;
          id: string;
          provider:
            "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
          status: "configured" | "notConfigured" | "unchecked";
        }>,
        Name
      >;
      availability: FunctionReference<
        "query",
        "internal",
        {
          candidates: Array<{
            account: string;
            location: string;
            provider:
              "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
            serverType: string;
          }>;
          region: string;
        },
        {
          candidates: Array<{
            account: string;
            available: boolean | null;
            index: number;
            location: string;
            provider:
              "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
            quotas: Array<{
              headroom: number | null;
              limit: number;
              location?: string;
              name: string;
              syncedAt: number;
              used?: number;
            }>;
            serverType: string;
          }>;
          region: string;
        },
        Name
      >;
      read: FunctionReference<
        "query",
        "internal",
        { account?: string; location?: string; type?: string },
        {
          locations: Array<{
            account: string;
            bootScript: boolean;
            city?: string;
            code: string;
            continent?: string;
            country?: string;
            lat?: number;
            lon?: number;
            syncedAt: number;
          }>;
          more: boolean;
          types: Array<{
            account: string;
            arch: "x86" | "arm";
            cpus: number;
            currency: string;
            deprecation?: { announced: number; unavailableAfter: number };
            diskGb?: number;
            family?: string;
            locations: Array<{
              available: boolean | null;
              code: string;
              deprecation?: { announced: number; unavailableAfter: number };
              gross?: { hourly?: string; monthly?: string };
              hourly?: string;
              monthly?: string;
            }>;
            memoryMb: number;
            pricesComplete: boolean;
            syncedAt: number;
            type: string;
          }>;
        },
        Name
      >;
      sync: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
        },
        null,
        Name
      >;
    };
    queries: {
      ping: FunctionReference<"query", "internal", {}, string, Name>;
    };
    reconcile: {
      tick: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
        },
        null,
        Name
      >;
    };
    resources: {
      copy: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          image: string;
          location: string;
        },
        string,
        Name
      >;
      createReservedIp: FunctionReference<
        "mutation",
        "internal",
        {
          account: string;
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          location: string;
          name?: string;
          protected?: boolean;
          tenant?: string;
        },
        string,
        Name
      >;
      createServer: FunctionReference<
        "mutation",
        "internal",
        {
          account?: string;
          bootParams?: Record<string, any>;
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          cost?: { currency: string; hourly?: string; monthly?: string };
          expiresAt?: number;
          firewalls?: Array<string>;
          image?: string | { base: string };
          keySets?: Array<string>;
          location?: string;
          name: string;
          protected?: boolean;
          region?: string;
          reservedIp?: string;
          serverType?: string;
          tenant?: string;
        },
        string,
        Name
      >;
      delete: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          id: string;
        },
        null,
        Name
      >;
      get: FunctionReference<
        "query",
        "internal",
        { id: string },
        {
          account: string;
          adopted: boolean;
          attempt?: { index: number; of: number };
          attemptOf?: string;
          bootedAt?: number;
          costAtCreation?: {
            currency?: string;
            hourly?: string;
            monthly?: string;
            source: "catalog" | "app" | "unknown";
          };
          createdAt: number;
          deletedAt?: number;
          expiresAt?: number;
          failure?: string;
          fleetId: string;
          group?: string;
          id: string;
          image?: string;
          imageLocations?: Array<string>;
          ip?: string;
          keySetNames?: Array<string>;
          kind: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
          location?: string;
          name: string;
          observed?: {
            at: number;
            missing?: true;
            missingSince?: number;
            state: string;
          };
          pendingLocations?: Array<string>;
          protected: boolean;
          provider:
            "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
          providerId?: string;
          region?: string;
          reservedIp?: string;
          serverType?: string;
          startedAt?: number;
          status:
            | "requested"
            | "creating"
            | "unknown"
            | "created"
            | "booted"
            | "deleting"
            | "deleted"
            | "failed";
          tenant?: string;
        } | null,
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          account?: string;
          group?: string;
          kind?: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          region?: string;
          status?:
            | "requested"
            | "creating"
            | "unknown"
            | "created"
            | "booted"
            | "deleting"
            | "deleted"
            | "failed";
          tenant?: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            account: string;
            adopted: boolean;
            attempt?: { index: number; of: number };
            attemptOf?: string;
            bootedAt?: number;
            costAtCreation?: {
              currency?: string;
              hourly?: string;
              monthly?: string;
              source: "catalog" | "app" | "unknown";
            };
            createdAt: number;
            deletedAt?: number;
            expiresAt?: number;
            failure?: string;
            fleetId: string;
            group?: string;
            id: string;
            image?: string;
            imageLocations?: Array<string>;
            ip?: string;
            keySetNames?: Array<string>;
            kind: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
            location?: string;
            name: string;
            observed?: {
              at: number;
              missing?: true;
              missingSince?: number;
              state: string;
            };
            pendingLocations?: Array<string>;
            protected: boolean;
            provider:
              "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
            providerId?: string;
            region?: string;
            reservedIp?: string;
            serverType?: string;
            startedAt?: number;
            status:
              | "requested"
              | "creating"
              | "unknown"
              | "created"
              | "booted"
              | "deleting"
              | "deleted"
              | "failed";
            tenant?: string;
          }>;
        },
        Name
      >;
      power: FunctionReference<
        "mutation",
        "internal",
        {
          action: "on" | "off" | "reboot";
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          id: string;
        },
        null,
        Name
      >;
      refresh: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          id: string;
        },
        "queued" | "alreadyQueued" | "nothingToRead" | "otherFleet",
        Name
      >;
      snapshot: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
          name: string;
          noReboot?: boolean;
          protected?: boolean;
          server: string;
          tenant?: string;
        },
        string,
        Name
      >;
    };
    sweep: {
      report: FunctionReference<
        "query",
        "internal",
        { runId: string },
        null | {
          account: string;
          deleted: number;
          dryRun: boolean;
          failure?: string;
          findings: Array<{
            action: "deleted" | "wouldDelete" | "reported";
            at: number;
            id?: string;
            location?: string;
            providerId: string;
            reason: string;
          }>;
          finishedAt?: number;
          incomplete?: string;
          kind: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
          more: boolean;
          notConfigured?: true;
          reported: number;
          runId: string;
          startedAt: number;
          wouldDelete: number;
        },
        Name
      >;
      start: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            accounts: Array<{
              aws?: {
                metadata?: {
                  hopLimit?: number;
                  tokens?: "required" | "optional";
                };
              };
              catalog?: { locations?: Array<string>; types?: Array<string> };
              concurrency?: number;
              endpoint?: string;
              gcp?: { network: string; subnetworks?: Record<string, string> };
              id: string;
              provider:
                "hetzner" | "aws" | "vultr" | "linode" | "digitalocean" | "gcp";
              simulated?: true;
            }>;
            bootDeadline?: string;
            bootScript?: { handle: string; kind: "query" | "action" };
            bootUrlBase?: string;
            credentials: { handle: string; kind: "query" | "action" };
            firewalls?: Array<{
              inbound: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
              name: string;
              outbound?: Array<{
                ports?: string;
                protocol: "tcp" | "udp" | "icmp";
                sources: Array<string>;
              }>;
            }>;
            fleetId: string;
            hash: string;
            keySets?: Array<{ name: string; publicKeys: Array<string> }>;
            onEvent?: string;
            regions?: Array<{
              candidates: Array<{
                account: string;
                image?: string;
                location: string;
                serverType: string;
              }>;
              name: string;
            }>;
            retention?: { rows?: string; sweep?: string };
            sweep?: { dryRun?: boolean; grace?: string };
            testEndpoints?: Record<string, string>;
          };
        },
        Array<string>,
        Name
      >;
    };
    usage: {
      page: FunctionReference<
        "query",
        "internal",
        {
          cursor?: {
            kind: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
            page: string | null;
            to: number;
          };
          from: number;
          kind?: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
          tenant?: string;
          to: number;
        },
        {
          cursor?: {
            kind: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
            page: string | null;
            to: number;
          };
          done: boolean;
          from: number;
          parts: Array<{
            account: string;
            currency?: string;
            kind: "server" | "reservedIp" | "firewall" | "sshKey" | "image";
            ms: number;
            resources: number;
            tenant?: string;
            units?: string;
          }>;
          to: number;
          unpriced: Array<string>;
        },
        Name
      >;
    };
  };
