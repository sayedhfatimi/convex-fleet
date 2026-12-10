# Provider fixtures

Recorded provider replies that adapter tests parse. They let the tests run
offline against what a provider really sends.

## The rule

Every fixture is a real reply, from one of two sources:

- **Recorded**: captured from the provider's live API by the integration
  run (`bun run test:integration`, with `FLEET_TEST_ACCOUNTS` set).
- **Documented**: copied from the provider's own documented example for the
  operation, and extended only with elements the same reply documents
  elsewhere. The fixture's entry below says so.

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
