# Provider fixtures

Recorded provider replies that adapter tests parse. They let the tests run
offline against what a provider really sends.

## The rule

Every fixture is a real reply, from one of three sources:

- **Recorded**: captured from the provider's live API by the integration
  run (`bun run test:integration`, with `FLEET_TEST_ACCOUNTS` set), by a
  live test, or by a recording run (for GCP, each call made once with
  `gcloud … --log-http` against a throwaway project, then redacted).
- **Documented**: copied from the provider's own documented example for the
  operation, and extended only with elements the same reply documents
  elsewhere. Where the reference gives no example, the reply is built from
  its documented fields, and the test's header marks it UNVERIFIED until a
  recording or a live test replaces it. The fixture's entry below says so.

- **Field evidence**: an error body taken from the provider's own GitHub
  issues or community answers, used only where the docs give none, and
  listed by name below. It is the weakest class: it shows what a provider
  was seen to send, not what it documents.

A fixture is never written by hand from memory, and is never edited to make
a test pass.

## Naming

`<provider>/<operation>[.<case>].json|xml`

- `<provider>`: the provider's name as in `ProviderName` (`hetzner`, `aws`,
  `vultr`, `linode`, `digitalocean`, `gcp`).
- `<operation>`: the provider's own name for the call, in camelCase
  (`describeInstances`, `listServers`).
- `<case>`: optional, for a second reply of the same call (`.empty`,
  `.capacityError`, `.page2`).
- The extension is the reply's own format.

## Redaction

Before a reply is committed, replace in it:

- every credential, token, signature and session id (also inside URLs, and
  in base64 or percent-encoded form);
- account, project and owner ids, with the provider's documented example
  values where it has them (`123456789012` for an account id);
- public IP addresses, with the documentation ranges (`192.0.2.0/24`,
  `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`);
- e-mail addresses and personal names, with `user@example.com` and
  neutral names;
- request ids, with a fixed value ending `-example`.

**The documented-example exception:** a reply copied from the provider's
own documented example keeps the example values the provider published
(its account ids, IPs, request ids and resource ids), even where they fall
outside the ranges above: they are public, invented by the provider, and
not anyone's live resource. Only values added to such a reply follow the
rules above.

Keep everything else byte for byte: element order, whitespace (or its
absence), nesting and unknown fields are what the parsers must cope with.
Fleet carriers (`convex-fleet/fleet`, `convex-fleet/token`, GCP's
`convex-fleet-fleet` and `convex-fleet-token`, `cf-<fleet>-<token>`)
stay, with the fleet id and token of the test run.

## Fixtures

| File | Source |
| --- | --- |
| `aws/describeInstances.xml` | Documented: adapted from the EC2 API Reference example for `DescribeInstances`. Extended with a second reservation holding a stopped instance, written unindented with its elements in a different order (a `stateReason` before its `instanceState`); the fleet's carrier tags in the first instance's `tagSet`; and a `groupSet` per instance and per reservation. |

### From the live run (Task 19, 2026-12-10)

| File | Source |
| --- | --- |
| `aws/associateAddress.alreadyAssociated.xml` | Recorded (eu-central-1): `AssociateAddress` sent within 26 s of the address's instance being terminated; status 400. Redacted: the allocation and association ids are the EC2 reference's example ids, and the request id ends `-example`. |
| `vultr/attachReservedIp.alreadyAttached.json` | Recorded, byte for byte: `POST /v2/reserved-ips/{id}/attach` for an IP already attached; status 400. The same reply came through the release lag after the IP's server was deleted. |
| `vultr/createInstance.reservedIpAttached.json` | Recorded, byte for byte: `POST /v2/instances` with `reserved_ipv4`, 27 s after the reserved IP's last server was deleted; status 400. |
| `digitalocean/createDroplet.subnetUnavailable.json` | Field evidence, not byte for byte: the run kept only the classified failure, `notFound: subnet status is not available`, from `POST /v2/droplets` (a first create in fra1 on a new account). The body is DigitalOcean's documented error shape (`id`, `message`) with that `id` and message; the status, 404, follows from the class. |
| `vultr/createInstance.planUnavailable.json` | Recorded, byte for byte: `POST /v2/instances` for `vc2-1c-0.5gb` in `fra`, which doesn't offer it; status 400. |
| `vultr/deleteInstance.locked409.json` | Recorded, byte for byte: `DELETE /v2/instances/{id}` sent while the instance was still being made; status 409. |
| `linode/postLinodeInstance.regionRestricted.json` | Recorded, byte for byte: `POST /v4/linode/instances` for `g7-dedicated-4-2` in `eu-west`; status 400. |
| `digitalocean/createDroplet.sizeUnavailable.json` | Recorded, byte for byte: `POST /v2/droplets` for `s-1vcpu-1gb-amd` in `fra1`, which doesn't offer it; status 422. |
| `linode/postShutdownLinodeInstance.busy.json` | Recorded, byte for byte: `POST /v4/linode/instances/{id}/shutdown` sent right after a reboot: status 400, this body byte for byte. Linode kept answering it for about 50 s. |

### GCP, built from documented fields

Every GCP fixture is built from the documented fields of the Compute Engine
v1 REST reference or the Cloud Billing Catalog v1 API reference (read
2026-12-11), not recorded: each test's header marks it UNVERIFIED until the
recording run replaces it with a Recorded reply. Project `proj-1`, sample
values throughout, public addresses from the documentation ranges.

| File | Source |
| --- | --- |
| `gcp/instancesGet.json` | Built: the `compute#instance` resource from `instances.get`, `RUNNING` in `us-central1-a`, with an external `natIP`, a boot disk, and the test run's carrier in its name and labels. |
| `gcp/instancesGet.foreign.json` | Built: the same resource for another fleet's instance, `TERMINATED` in `europe-west4-a`, with no external IP. |
| `gcp/instancesAggregatedList.json` | Built: `instances.aggregatedList`'s `compute#instanceAggregatedList`, both instances above under their zones and a `NO_RESULTS_ON_PAGE` warning scope. |
| `gcp/addressesGet.json` | Built: the `compute#address` resource from `addresses.get`, `IN_USE` in `us-central1`, its name ending in the test run's carrier and `users` naming the instance above. |
| `gcp/addressesGet.foreign.json` | Built: an address with no carrier, `RESERVED` in `europe-west4`, used by nothing. |
| `gcp/addressesAggregatedList.json` | Built: `addresses.aggregatedList`, with the fleet's external address, an `INTERNAL` address (never a reserved IP), the foreign address and a warning scope. |
| `gcp/firewallsList.json` | Built: `firewalls.list`'s `compute#firewallList`, with the `default` network's `default-allow-ssh` (priority 65534) and one rule group of the test run's (`web`: inbound 22 from `0.0.0.0/0`, its deny-all ingress rules, and the allow-all egress rules of `outbound` omitted). |
| `gcp/imagesGet.json` | Built: the `compute#image` resource from `images.get`, `READY`, the test run's carrier in its name and labels. |
| `gcp/imagesList.json` | Built: `images.list`, with the image above and a foreign image labelled `team: ops`. |
| `gcp/imagesGetFromFamily.json` | Built: `images.getFromFamily` for `debian-cloud/debian-12`, the family's current image. |
| `gcp/zonesList.json` | Built: `zones.list`'s `compute#zoneList`, three zones `UP` and one `DOWN`. |
| `gcp/machineTypesAggregatedList.json` | Built: `machineTypes.aggregatedList`'s `compute#machineTypeAggregatedList` over three zones and a warning scope: a shared-core type (`isSharedCpu`), x86 types, an `ARM64` type, an Arm type without an `architecture` field, a type with `accelerators`, and a type deprecated in every zone it is in, each zone with its own dates. |
| `gcp/projectsGet.json` | Built: `projects.get`'s `compute#project`, with its project-wide `quotas[]` (`metric`, `limit`, `usage`). |
| `gcp/regionsGet.quotaWarning.json` | Built: `regions.get`'s `compute#region` for us-central1 with an empty `quotas[]` and the documented `quotaStatusWarning` (`code`, `message`, `data[]`; sample values), as Google returns when it can't read a region's quotas. |
| `gcp/networksGet.auto.json` | Built: `networks.get`'s `compute#network`, an auto-mode network (`autoCreateSubnetworks: true`) listing one subnetwork per region as full URLs (the shape the recorded reply below confirms). |
| `gcp/networksGet.custom.json` | Built: a custom-mode network (`autoCreateSubnetworks: false`) with two subnetworks in us-central1 and one in europe-west4. |
| `gcp/servicesSkusList.json` | Built from the Cloud Billing Catalog API reference: one `services.skus.list` page of Compute Engine's SKUs (service `6F81-5844-456A`), with descriptions after the SKU names Google's pricing pages use and sample prices, not Google's: E2, N1 predefined and N2 core and RAM SKUs per region, an ambiguous pair, a core with no RAM, and Spot, commitment, sole-tenancy, custom, extended-memory and GPU SKUs that must never match. |

### GCP, recorded

Recorded on 2026-12-11 by Task 12's recording run: each call made once with `gcloud … --log-http` in project `proj-1` (redacted), us-central1, on resources named `cflt-rec-*` carrying the live test's fleet id `livetest`, then deleted; the response bodies are kept byte for byte after redaction (project id and number, e-mail, public IPs). `src/providers/gcp/recorded.test.ts` reads each one through the adapter. They confirm the documented-field fixtures above (kept for the scenario tests): image labels set at insert stick, a 404 carries reason `notFound` and a 409 `alreadyExists`, a deny-all rule on `::/0` is accepted on the `default` network, and machine types carry no `architecture` field.

| Fixture | Call |
| --- | --- |
| `gcp/instancesInsert.recorded.json`, `operationsWait.zone.recorded.json` | `instances.insert` (e2-micro, debian-12 family, labels, network tag, no service account) and its zone operation's `wait` (`DONE`). |
| `gcp/instancesGet.recorded.json`, `.terminated`, `.notFound` | `instances.get`: running with an external IP, after a stop, and a 404. |
| `gcp/instancesList.recorded.json`, `instancesAggregatedList.recorded.json` | `instances.list` in one zone; `instances.aggregatedList` (with `includeAllScopes`, so one `NO_RESULTS_ON_PAGE` warning scope per zone). |
| `gcp/instancesSetTags.recorded.json`, `instancesSetLabels.recorded.json`, `instancesStop.recorded.json`, `instancesStart.recorded.json`, `instancesReset.recorded.json`, `instancesDelete.recorded.json` | Each call's accepted operation. |
| `gcp/imagesInsert.recorded.json`, `operationsWait.global.recorded.json`, `imagesGet.recorded.json`, `imagesList.recorded.json` | `images.insert` from the boot disk with `forceCreate`, its global operation `DONE`, the image `READY` with its labels, and the project's images. |
| `gcp/addressesInsert.recorded.json`, `operationsWait.region.recorded.json`, `addressesInsert.alreadyExists.recorded.json`, `addressesGet.recorded.json`, `addressesAggregatedList.recorded.json` | A static external address in us-central1, its region operation, the 409 of a second insert, the address `RESERVED`, and the aggregated list. |
| `gcp/firewallsInsert.recorded.json`, `firewallsGet.recorded.json`, `.v6`, `.egress`, `firewallsPatch.recorded.json`, `firewallsList.recorded.json` | Firewall rules on the `default` network: a deny-all ingress on `0.0.0.0/0` and on `::/0`, an allow-all egress on `::/0`, a priority patch, and the project's rules (the `default-allow-*` four with the test's). |
| `gcp/regionsGet.recorded.json`, `projectsGet.recorded.json`, `zonesList.recorded.json` | us-central1 with its region quotas; the project with its project-wide quotas; the zones of us-central1. |
| `gcp/networksGet.custom.recorded.json` | Recorded by the 0.3.0 live run (2026-12-11, project and id redacted): `networks.get` of the custom-mode network `cflt-net` with its one subnetwork `cflt-sub` in us-central1, as the adapter read it before a server create. |
| `gcp/machineTypesAggregatedList.recorded.json` | The first page (500 entries over 174 scopes) of `machineTypes.aggregatedList`. |
| `gcp/instancesInsert.ipInUse.recorded.json`, `instancesDelete.running.recorded.json`, `operationsWait.zone.delete.recorded.json` | The live test's step 2 finding, reproduced: an insert binding an address another instance still holds (400 `invalidResourceUsage`), and an instance delete's operation `RUNNING`, then `DONE` after a `wait` (about 24 s), after which the address bound to a new instance at once. |

Error bodies and operations in the GCP tests are written inline in Google's
documented JSON error shape and the `compute#operation` resource, not as
fixture files.

### Sources by provider

| Provider | Documented source | Field evidence |
| --- | --- | --- |
| `hetzner` | Hetzner Cloud API reference, https://docs.hetzner.cloud/ (its OpenAPI spec, `cloud.spec.json`, read 2026-12-10): the operation's own example where the spec gives one, else the response sample rendered from the schema's field examples. Error bodies follow the reference's "Errors" section. | none |
| `aws` | EC2 API Reference (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/) examples; Service Quotas and Price List API References for the JSON replies. Replies the reference gives no example for are built from the documented response elements; the instance-type and Canonical image replies are marked UNVERIFIED in the test header until proven live. | `aws/associateAddress.alreadyAssociated` (live run, above) |
| `vultr` | Vultr API v2 OpenAPI spec embedded in https://www.vultr.com/api/ (read 2026-12-10), the response example of the operation named. Error replies document only that a 4xx body is JSON with an `error` attribute. | `vultr/deleteInstance.locked`, `vultr/getInstance.unauthorizedIp`, `vultr/createInstance.invalidPlan` |
| `linode` | `linode-api-openapi` 4.229.1 (github.com/linode/linode-api-openapi, `openapi.json`), the example reply of the named operation, adapted as the test header's table lists. | `linode/postLinodeInstance.regionRestricted`, `linode/postShutdownLinodeInstance.busy` (live run, above) |
| `digitalocean` | `digitalocean/openapi` at main `f2177fe` (2026-12-09), files under `specification/`: the operation's response example, or the schema's per-field examples where the reply documents none. | `digitalocean/createDroplet.subnetUnavailable` (live run, above) |
| `gcp` | Compute Engine v1 REST reference (https://cloud.google.com/compute/docs/reference/rest/v1) and Cloud Billing Catalog v1 API reference (`services.skus.list`), read 2026-12-11: the reference gives schemas, not example replies, so every reply is built from its documented fields and marked UNVERIFIED in each test header until the recording run replaces it as Recorded. Error bodies follow Google's documented JSON error shape; the capacity error codes follow "Troubleshoot resource availability errors". | none |
