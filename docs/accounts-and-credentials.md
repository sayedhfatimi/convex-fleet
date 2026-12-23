# Accounts and credentials

This page covers declared accounts, the `credentials` handle that hands the component a provider token for each call, what each provider's token needs, and the two stand-ins for a provider: simulated accounts and test endpoints.

## Accounts

An account is a provider account, declared in code with an id your app chooses and its provider: one of `hetzner`, `aws`, `vultr`, `linode`, `digitalocean` and `gcp`. A deployment may declare several per provider, two Hetzner projects, say:

```ts
  accounts: [
    {
      id: "hetzner-main",
      provider: "hetzner",
      catalog: { locations: ["fsn1", "nbg1"] },
    },
    {
      id: "aws-main",
      provider: "aws",
      catalog: { types: ["t3.*"], locations: ["eu-central-1"] },
    },
  ],
```

- **The id** is what every row records, what region candidates and calls name (`account: "hetzner-main"`), and what the `credentials` handle is asked about. Account ids must be unique; the constructor refuses a duplicate. Keep an account declared while rows use it: the sweep and the catalog visit declared accounts only, so an account no longer declared is never swept.
- **`catalog`** narrows what the catalog sync holds for the account, by server type (`"t3.*"` ends in one `*` for a prefix) and by location. It limits what the catalog holds, not what can be created. Without a `locations` filter, a synced catalog holds every location, and a direct create in one it doesn't hold is refused ([Catalog and prices](catalog-and-prices.md#what-the-catalog-holds)).
- **`concurrency`** caps how many provider calls the component makes for the account at once, across every kind of work (creates, deletes, the sweep's pages, the catalog). It defaults to 4. A job that finds every slot taken waits a few seconds and queues itself again.

The sweep visits every declared account, including those with no rows left, and the catalog syncs every one. An app whose users bring their own accounts declares them per call, from their saved settings ([Declarations your users enter](what-your-app-writes.md#declarations-your-users-enter)).

## The credentials handle

The component calls your `credentials` handle before every provider call, with three arguments ([`CredentialsArgs`](reference/types.md#credentialsargs)):

- `account`: the declared account's id;
- `purpose`: what the call is for (below);
- `fleetId`: the fleet id of the configuration the job runs under.

It returns the account's [`ProviderCredentials`](reference/types.md#providercredentials), `{ token }` for Hetzner, Vultr, Linode and DigitalOcean, `{ accessKeyId, secretAccessKey, sessionToken? }` for AWS, and for GCP either `{ serviceAccountKey, projectId? }` or `{ accessToken, projectId }`, or `null` when the account has no credentials on this deployment. The answer is used in memory for that one call and never written to a table, a job, a log line, an event or an error message; provider error texts are scrubbed of it before they are kept.

An answer of the wrong shape, or a throw, fails the call with `CREDENTIALS`. Whatever the handle throws is dropped, since its message might carry a secret: only the component's own text (`CREDENTIALS: credentials callback failed`) reaches the row. `null` is not an error: it says the account has no credentials here, which background work skips quietly and an explicit call refuses with `NOT_CONFIGURED` ([Accounts with no credentials](#accounts-with-no-credentials)). So a handle answers `null` only when that is true, for every purpose: when it can't tell (its secret store is down, a variable it needs is missing), it throws. Before 0.4.0, `null` failed every call with `CREDENTIALS`.

### Purposes

Each call names its purpose, so a handle can hand out narrower tokens where the provider has them (Hetzner's read-only project tokens, an AWS role per purpose):

| Purpose   | Used for                                                                                                                                                                |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`  | every create (servers, reserved IPs, firewalls, keys, snapshots), attaching IPs and firewalls, image copies, firewall rule updates, and adoption's in-place label write |
| `read`    | finding a create whose reply was lost, by its token, and reading a pending image                                                                                        |
| `delete`  | deletes, from a call or the sweep                                                                                                                                       |
| `power`   | power on, off and reboot                                                                                                                                                |
| `list`    | the sweep's and adoption's listings                                                                                                                                     |
| `catalog` | the catalog sync: locations, server types, prices and base images                                                                                                       |
| `quota`   | the catalog sync's account limits                                                                                                                                       |
| `price`   | reserved; prices currently arrive with `catalog` credentials                                                                                                            |

A handle that hands out a read-only token where reading is all the call does:

```ts
/** The purposes a read-only token can serve. */
const READS: CredentialPurpose[] = ["read", "list", "catalog", "quota"];
```

```ts
/**
 * A `credentials` handle that hands out a read-only token where reading is
 * all the call does, and the read-write one otherwise. It refuses jobs
 * carrying another deployment's fleet id first. `null` means the account
 * has no credentials here, so it answers `null` for every purpose or for
 * none: with no read-write token, none; a read-only token alone is a
 * mistake, and throws.
 */
export const scopedCredentials = internalQuery({
  args: credentialsArgs,
  handler: async (_ctx, args): Promise<ProviderCredentials | null> => {
    const own = process.env.FLEET_ID;
    if (!own) throw new Error("FLEET_ID is not set");
    if (args.fleetId !== own) return null;
    if (args.account !== "hetzner-main") return null;
    const write = process.env.HETZNER_TOKEN;
    const read = process.env.HETZNER_READ_TOKEN;
    if (!write) {
      if (read) throw new Error("HETZNER_TOKEN is not set");
      return null;
    }
    return { token: READS.includes(args.purpose) && read ? read : write };
  },
});
```

### The fleet id check

Every call carries the fleet id of the configuration its job runs under. A handle should compare it with the deployment's own and return `null` on a mismatch: a job that arrived in a data import from another deployment then gets no credentials and makes no provider call. [`envCredentials`](reference/hooks.md#envcredentials) does this for you: its `fleetId` option names the environment variable that holds the deployment's fleet id, and it returns `null` when that differs. It throws when the variable is unset (before 0.4.0 it returned `null`): a deployment without its fleet id is broken, not one whose accounts have no credentials. It returns `null` for an account whose every mapped variable is unset (missing or empty), and throws naming the unset ones when only some are set, optional ones (`sessionToken`, `projectId`) included.

```ts
/**
 * The only place a secret is read. The component calls it for each
 * provider call, with the account, the purpose and the fleet id of the
 * config the job runs under, uses the answer in memory and keeps nothing.
 * A job carrying another deployment's fleet id (imported data) gets `null`.
 */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials(
    {
      "hetzner-main": { token: "HETZNER_TOKEN" },
      "aws-main": {
        accessKeyId: "AWS_ACCESS_KEY_ID",
        secretAccessKey: "AWS_SECRET_ACCESS_KEY",
      },
    },
    { fleetId: "FLEET_ID" },
  ),
});
```

### Credentials that need a network call

A handle may be an action, for credentials fetched from a secret store or minted by a token service. Declare it with `{ action }` instead of `{ query }`:

```ts
/**
 * Credentials from the app's own secret store, over the network: an action
 * handle, declared as `credentials: { action: internal.readmeExamples.vaultCredentials }`.
 * The store answers 200 with `null` when it has no entry for the account
 * (it has no credentials here). Any other answer that isn't a success
 * throws, a 404 included: a wrong URL or an undeployed route also gives
 * one, and taking that for "no credentials" would quietly skip every
 * account. So an outage of the store is never taken for accounts with none.
 */
export const vaultCredentials = internalAction({
  args: credentialsArgs,
  handler: async (_ctx, args): Promise<ProviderCredentials | null> => {
    const own = process.env.FLEET_ID;
    if (!own) throw new Error("FLEET_ID is not set");
    if (args.fleetId !== own) return null;
    const response = await fetch(
      `${process.env.SECRETS_URL}/fleet/${encodeURIComponent(args.account)}`,
      { headers: { authorization: `Bearer ${process.env.SECRETS_TOKEN}` } },
    );
    if (!response.ok) {
      throw new Error(`the secret store answered ${response.status}`);
    }
    return (await response.json()) as ProviderCredentials | null;
  },
});
```

Every provider call already runs in an action, so an action handle costs one more function call per provider call, nothing else.

## Accounts with no credentials

An app can declare every provider it may use once and give keys to only some of them on each deployment. An account whose `credentials` handle answers `null` has no credentials here (since 0.4.0):

- **The catalog and quota syncs skip it quietly:** no failure and no "stopped" warning (one log line when its status changes, below), and nothing in its catalog is written or removed. A catalog synced while it had credentials is kept, and [`catalog`](reference/catalog.md#catalog) and [`availability`](reference/catalog.md#availability) still return it.
- **Its status is recorded at every catalog sync**, and [`accounts`](reference/catalog.md#accounts) returns it for every declared account: `configured`, `notConfigured`, or `unchecked` before any sync has reached it. One log line is written when it changes: a warning when it becomes `notConfigured`, an info line when it has credentials again. A handle that throws records nothing. The status is read from the catalog sync only, and it can lag by one sync interval.
- **The sweep is quiet only when that is safe.** A run on the account ends with no failure and no findings when the register holds no row of the run's kind there that may still exist (a live row, or an ended one whose resource a sweep still listed). Otherwise it ends with a `failure` naming the account and the count. Either way its report has `notConfigured: true` ([The sweep](the-sweep.md#an-account-with-no-credentials)). Resources with no row at all can't be counted, so a quiet sweep can't see them.
- **A region create passes over its candidates** recorded `notConfigured`, and an attempt that meets `null` when it runs fails over to the next candidate ([Regions and failover](regions-and-failover.md#what-is-passed-over)).
- **An explicit call refuses** with `NOT_CONFIGURED`: a direct create is accepted and its row fails, as before with `CREDENTIALS`.

What stays loud, because those resources may still exist: `tick` keeps looking up `unknown` rows (a `failure` on the row each time), retries `deleting` rows every 15 minutes with a `deleteStuck` event and a warning, polls pending images, and backs off firewall updates with a warning; the sweep's orphan deletes are reported `refused`.

A job carrying another deployment's fleet id ([The fleet id check](#the-fleet-id-check)) gets `null` too, so it is skipped the same way: in the background it goes quiet wherever an account with no credentials would, and explicit calls and the account status show it. After a data import, an account can read `notConfigured` until the next catalog sync, and a region create passes over its candidates meanwhile.

`null` is per account, not per purpose: a handle that can serve some purposes but not others throws for the rest, so an account is never half configured.

To offer users only the providers that have credentials on this deployment:

```ts
/**
 * Declare every provider the app may use, once, and give keys to some: offer
 * users only the providers whose accounts have credentials on this
 * deployment. An account with none is skipped quietly by the catalog sync
 * and the sweep. The status is as of the last catalog sync, so an account
 * given keys is offered once the next sync has run, and after a first
 * deploy nothing is offered until one has: run `syncCatalog` once then.
 */
export const offeredProviders = query({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx): Promise<ProviderName[]> => {
    const accounts = await fleet.accounts(ctx);
    const configured = accounts.filter((a) => a.status === "configured");
    return [...new Set(configured.map((a) => a.provider))];
  },
});
```

## What each account needs

The component calls each provider's HTTP API directly with `fetch`; there is no SDK and no Node runtime. What each provider's credentials must allow:

- **Hetzner Cloud:** a project API token, read and write. One fleet per Hetzner project, or a distinct SSH key per fleet: Hetzner refuses a second key with the same fingerprint in one project, and names are unique per project. A read-only token serves the `read`, `list`, `catalog` and `quota` purposes.
- **AWS:** an IAM user's or role's access keys (with a `sessionToken` for temporary ones). The adapter calls these EC2 actions: `RunInstances`, `DescribeInstances`, `CreateTags`, `StartInstances`, `StopInstances`, `RebootInstances`, `TerminateInstances`, `ModifyInstanceAttribute`, `AllocateAddress`, `AssociateAddress`, `DisassociateAddress`, `DescribeAddresses`, `ReleaseAddress`, `CreateSecurityGroup`, `DescribeSecurityGroups`, `AuthorizeSecurityGroupIngress`, `AuthorizeSecurityGroupEgress`, `RevokeSecurityGroupIngress`, `RevokeSecurityGroupEgress`, `DeleteSecurityGroup`, `ImportKeyPair`, `DescribeKeyPairs`, `DeleteKeyPair`, `CreateImage`, `CopyImage`, `DescribeImages`, `DeregisterImage` (with its snapshots), `DescribeInstanceTypes`, `DescribeInstanceTypeOfferings` and `DescribeRegions`. The catalog's prices use `pricing:GetProducts`, and its limits `servicequotas:GetServiceQuota` and `servicequotas:GetAWSDefaultServiceQuota`.
  - **Instance metadata (since 0.7.0).** Every server the fleet creates on AWS requires IMDSv2: its `RunInstances` sends `MetadataOptions.HttpTokens=required`, `MetadataOptions.HttpPutResponseHopLimit=1` and `MetadataOptions.HttpEndpoint=enabled`, which win over the account's EC2 defaults and the image's `ImdsSupport`. A process on the server must fetch a session token before it reads the metadata service (a plain IMDSv1 `GET` gets `401`), and with a hop limit of 1 a container behind a bridge network can't fetch one. What that keeps from such a container is the server's user data (so its boot script and boot token), its identity document and its public keys; the fleet attaches no instance profile, so there are no role credentials there either way. The endpoint stays on, since the boot script is read through it.
  - **Loosening it.** An account may set either field in its `aws` field, each replacing only its own default, as in `{ id: "aws-main", provider: "aws", aws: { metadata: { hopLimit: 2 } } }`. The two are not the same opening: `hopLimit` (1 to 64) lets a container behind a bridge fetch a token, as a container's AWS SDK does, while `tokens: "optional"` lets every process and container read the metadata service with a plain `GET`, whatever the hop limit, as an IMDSv1-only tool needs. Either way, such a container can read the boot script. A change applies to creates registered afterwards only: a create already queued (every attempt of a region create included) runs under the config it was registered with, and servers already made, adopted ones and images keep their settings.
  - **Refusals.** With IMDSv2 enforced on the account (`HttpTokensEnforced`, set in the account or by an AWS Organizations declarative policy), a create with `tokens: "optional"` is refused with `UnsupportedOperation`: the create fails, and doesn't fail over, with the row's `failure` reading `validation: You can't launch instances with IMDSv1 because httpTokensEnforced is enabled for this account. Either launch the instance with httpTokens=required or contact your account owner to disable httpTokensEnforced using the ModifyInstanceMetadataDefaults API or the account settings in the EC2 console.` (EC2's message as AWS's troubleshooting guide documents it; the class assumes EC2 answers with a 400, which no live run has checked). An IAM policy or SCP with a condition on `ec2:MetadataHttpTokens` or `ec2:MetadataHttpPutResponseHopLimit` refuses a create it doesn't allow with `UnauthorizedOperation`, class `credentials`. The defaults pass both; drop the opt-out, or the enforcement, to create again.
- **Vultr:** a personal API key. Don't turn on Vultr's API IP allowlist for it: Convex's functions call out from addresses that change, so an allowlist breaks the fleet's calls at random (see [Security](security.md#provider-ip-allowlists)).
- **Linode:** a personal access token that can read and write Linodes, IPs, firewalls and images.
- **DigitalOcean:** a personal access token with read and write.
- **Google Compute Engine (GCP):** a service account, as its JSON key file's text (`serviceAccountKey`), or as an OAuth access token your app mints for it (`accessToken`, with the `projectId` it acts on). With a key, the project is the key's `project_id` unless `projectId` names another.
  - **A key or an access token.** With a key, the adapter signs an RS256 JWT for the service account (scope `https://www.googleapis.com/auth/cloud-platform`; IAM, not the scope, limits what it may do) and exchanges it at Google's token endpoint for an access token. That token is cached in memory, in the running isolate only, and minted again fifteen minutes before it expires; it is never stored. An access token is used as given, so your app mints a new one before it expires (Google's last an hour). Organisations may forbid service-account keys (the `iam.disableServiceAccountKeyCreation` policy): then an access token is the only way in.
  - **Two APIs** enabled in the project: `compute.googleapis.com`, and `cloudbilling.googleapis.com` for the catalog's prices. Without the Cloud Billing API the catalog sync warns and prices nothing; everything else works. Prices need no IAM permission: the Cloud Billing Catalog's `services.skus.list` lists none, and GCP's live test priced the catalog (373 types) with the Compute-only role below. Google's guides document the call with an API key; the adapter makes it with the account's own token instead. With a key whose `project_id` differs from the `projectId` the account names, enable the API in the key's project too (unverified: the token is billed to the key's project).
  - **A custom role with Compute permissions only**, granted to the service account on the project. These are what the adapter's calls need, each checked against the permissions Google's API reference lists for the method it calls; a group's permissions are needed only when your app uses that part:
    - **Servers:** `compute.instances.{create,get,list,delete,setLabels,setMetadata,setTags}`, `compute.disks.create`, `compute.networks.get` (every create reads its network first), `compute.subnetworks.{use,useExternalIp}` (every server gets an external address) and `compute.zoneOperations.get` (a create and a delete wait on their operation). `start`, `stop` and `reset` (`compute.instances.{start,stop,reset}`) for `power`. A server booted from one of your own images also needs `compute.images.useReadOnly`; a public image (`debian-cloud/debian-12`) needs nothing on your project. On the `default` network the create names no subnetwork, so whether Google checks `compute.subnetworks.use` there is unverified; keep it. Google's reference also lists `compute.networks.use` for the network a create names and `compute.instances.setServiceAccount` for its (empty) service-account list: neither is needed on a VPC network with no service account, as the live test showed with neither granted. A project whose `default` network is a legacy (non-VPC) network would need `compute.networks.{use,useExternalIp}` instead of the subnetwork pair (untested).
    - **Reserved IPs:** `compute.addresses.{create,get,list,delete,use}` and `compute.regionOperations.get`.
    - **Firewalls:** `compute.firewalls.{create,get,list,update,delete}`, `compute.networks.updatePolicy` and `compute.globalOperations.get`; attaching one to a server and detaching it use `compute.instances.{get,setTags}`.
    - **Images:** `compute.images.{create,get,list,delete,setLabels}`, `compute.instances.get` and `compute.disks.useReadOnly` (a snapshot reads the server, then is taken from its boot disk) and `compute.globalOperations.get`. A base image named in your own project (`<your-project>/<family>`) also needs `compute.images.getFromFamily`; a public family is read on its own project.
    - **Catalog:** `compute.zones.list`, `compute.machineTypes.list`, `compute.projects.get` (the project's quotas) and `compute.regions.get` (region quotas, since 0.3.0).
    - SSH keys go inline in the server's metadata (`compute.instances.setMetadata`, above) and need nothing more. Servers run with no service account of their own, so the fleet's needs no `iam.serviceAccounts.actAs`, and a key's token exchange needs no IAM permission.

    GCP's live test (2026-12-11) passed with a role holding all of these and a few more: `compute.disks.{get,list}`, `compute.zones.get`, `compute.regions.list` and `compute.machineTypes.get`, which no adapter call needs (no method the adapter calls lists them; unverified for `compute.machineTypes.get` on a create, so keep it if a create is refused for it), and `compute.snapshots.list` and `compute.globalAddresses.list`, which only the test harness used. The minimum above has not itself been run live.
  - **The network.** Servers go on the project's `default` network: in a project without one, every server create fails with `VALIDATION`, naming the missing network. An account may name another VPC network of its project instead, and a subnetwork per region, in its `gcp` field (since 0.3.0), as in `{ id: "gcp-web", provider: "gcp", gcp: { network: "web", subnetworks: { "us-central1": "web-us" } } }`. A server then goes on that network, with the subnetwork declared for its zone's region, or else the only one the network has in that region (an auto-mode network has one per region). A missing network, or a region with no subnetwork or several and none declared, fails the create with `VALIDATION` before any instance is made. A legacy (non-VPC) network has no subnetworks, so it is refused. The fleet's firewall rule groups are made on the same network. A network in another project (Shared VPC) is not supported: its firewall rules belong to the host project. To move to another network, declare a new account rather than changing `gcp.network`: servers and rule groups already made stay on the old network ([Firewalls and keys](firewalls-and-keys.md#gcp-rule-groups-and-inline-keys)).

The scopes above follow each provider's documentation; the live tests (2026-12-10, [Verified live](verified-live.md)) ran with them, and GCP's (2026-12-11) with a role holding the permissions above and the few more listed there. One gap showed: a Linode token without the account scope can't read or delete tags, so it leaves deleted resources' empty `convex-fleet-token:` tags behind ([Providers](providers/README.md#notes-by-provider)).

## Simulated accounts

A simulated account talks to a stand-in for its provider's API, never to the provider. It is for demos and staging: a deployment that should show the fleet at work without a provider account behind it.

```ts
/**
 * A demo deployment's account: it talks to a stand-in for Hetzner's API at
 * `endpoint`, never to Hetzner, and the app's `credentials` handle is never
 * asked for it.
 */
export const demoAccounts: AccountDecl[] = [
  {
    id: "demo",
    provider: "hetzner",
    simulated: true,
    endpoint: "https://hetzner-sim.example.com",
  },
];
```

- `simulated: true` and `endpoint` go together; the constructor refuses either without the other. The endpoint is any `http` or `https` URL without a query or fragment, and it must speak the provider's own API, since the provider's adapter talks to it.
- The app's `credentials` handle is never called for a simulated account. Every call gets a fixed placeholder credential in its provider's shape instead, so no real credential can reach the stand-in. A simulated GCP account's placeholder is an access token, never a service-account key: a stand-in needs no private key.
- Never point a simulated account at a real provider's API, and never use simulated accounts with real credentials: the placeholder is all a simulated account ever sends.
- Don't reuse a simulated account's id for a real account. Its rows would then be acted on with real credentials: a later delete of an old simulated row would go to the real provider.

## Test endpoints

`testEndpoints` sends a **real** account's calls to a stand-in, for CI and probes against a mock provider. The app's real credentials go with each call, so the rule is strict: only `http://` to a private IP literal (`10/8`, `172.16/12`, `192.168/16`, `127/8`, `::1`, `fc00::/7`) or to a single-label host name (a container's name on a CI network) is accepted, checked when the fleet is constructed and again before every call. A public host, `https`, link-local addresses (the cloud metadata address among them) and anything with credentials in the URL are refused with `VALIDATION`, before the handle is asked.

```ts
/** CI: a real account's calls go to a mock on the job's own network, with the app's real credentials. */
export const ciEndpoints: FleetOptions["testEndpoints"] = {
  "hetzner-main": "http://hetzner-mock:4010",
};
```

A single-label name is accepted because Convex's runtime has no DNS lookup with which to check where a name leads. The residual risk is a network whose resolver answers a single-label name with a public address (a search domain, say): keep test endpoints to networks you control. A simulated account takes its `endpoint` instead; naming one in `testEndpoints` is refused.
