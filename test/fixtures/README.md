# Provider fixtures

Recorded provider replies that adapter tests parse. They let the tests run
offline against what a provider really sends.

## The rule

Every fixture is a real reply, from one of three sources:

- **Recorded**: captured from the provider's live API by the integration
  run (`bun run test:integration`, with `FLEET_TEST_ACCOUNTS` set).
- **Documented**: copied from the provider's own documented example for the
  operation, and extended only with elements the same reply documents
  elsewhere. The fixture's entry below says so.

- **Field evidence**: an error body taken from the provider's own GitHub
  issues or community answers, used only where the docs give none, and
  listed by name below. It is the weakest class: it shows what a provider
  was seen to send, not what it documents.

A fixture is never written by hand from memory, and is never edited to make
a test pass.

## Naming

`<provider>/<operation>[.<case>].json|xml`

- `<provider>`: the provider's name as in `ProviderName` (`hetzner`, `aws`,
  `vultr`, `linode`, `digitalocean`).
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
Fleet carriers (`convex-fleet/fleet`, `convex-fleet/token`, `cf-<fleet>-<token>`)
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

### Sources by provider

| Provider | Documented source | Field evidence |
| --- | --- | --- |
| `hetzner` | Hetzner Cloud API reference, https://docs.hetzner.cloud/ (its OpenAPI spec, `cloud.spec.json`, read 2026-12-10): the operation's own example where the spec gives one, else the response sample rendered from the schema's field examples. Error bodies follow the reference's "Errors" section. | none |
| `aws` | EC2 API Reference (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/) examples; Service Quotas and Price List API References for the JSON replies. Replies the reference gives no example for are built from the documented response elements; the instance-type and Canonical image replies are marked UNVERIFIED in the test header until proven live. | `aws/associateAddress.alreadyAssociated` (live run, above) |
| `vultr` | Vultr API v2 OpenAPI spec embedded in https://www.vultr.com/api/ (read 2026-12-10), the response example of the operation named. Error replies document only that a 4xx body is JSON with an `error` attribute. | `vultr/deleteInstance.locked`, `vultr/getInstance.unauthorizedIp`, `vultr/createInstance.invalidPlan` |
| `linode` | `linode-api-openapi` 4.229.1 (github.com/linode/linode-api-openapi, `openapi.json`), the example reply of the named operation, adapted as the test header's table lists. | `linode/postLinodeInstance.regionRestricted`, `linode/postShutdownLinodeInstance.busy` (live run, above) |
| `digitalocean` | `digitalocean/openapi` at main `f2177fe` (2026-12-09), files under `specification/`: the operation's response example, or the schema's per-field examples where the reply documents none. | `digitalocean/createDroplet.subnetUnavailable` (live run, above) |
