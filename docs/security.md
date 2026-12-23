# Security

This page says how credentials reach the component and what it keeps, what a boot script must never hold, why the boot token is single use, why dev and prod need different fleet ids, what a data import can and can't do, and which provider settings break the fleet.

## Credentials stay in your app

The component never stores a credential. Your `credentials` handle hands one over for each provider call, and the component uses it in memory for that call only. No key, token or secret is written to a table, a job, a log line, an event or an error message:

- a provider's error text is scrubbed of the call's credentials before it is kept on a row or logged, along with the boot script and the boot token;
- whatever your handle throws is dropped, since its message may carry a secret: the row says `CREDENTIALS` and nothing more (a handle answering `null` gives `NOT_CONFIGURED`, which names only the account);
- events carry ids and reasons only.

A GCP service-account key is the one case where the component holds something derived from a credential beyond the call: the access token it mints from the key is cached in memory, in the running isolate only, until shortly before it expires, so later calls skip the exchange. It is never written anywhere, and the key's text, its private key and the token are scrubbed from error text like any credential.

Keys can come from environment variables ([`envCredentials`](reference/hooks.md#envcredentials)), from your own tables, or from a secret store through an action handle ([Accounts and credentials](accounts-and-credentials.md#credentials-that-need-a-network-call)). Give the fleet its own provider tokens, scoped to what it does, and narrower ones per purpose where the provider allows it.

## Boot scripts

**A boot script is readable through the provider's metadata service**: any process on the server can fetch its user data, and providers keep it, often visible in their console and API for as long as the server lives. So no long-lived secret belongs in a boot script: no API key, no registry password, no database URL with a password, no signing key.

- Put plain configuration in it, and the booted URL and the server's single-use boot token.
- Let real secrets reach the server afterwards through your app's own channel, once the server has proved itself, for example by its booted call, or by a short-lived token your app issues to that server and revokes once used.
- `bootParams` are stored on the row, readable by anything that reads the register, so they are for plain data too.
- On AWS, by default (since 0.7.0), the metadata service needs an IMDSv2 token and a container behind a bridge network can't fetch one (hop limit 1), so such a container can't read the boot script; an account that sets `aws.metadata` to `tokens: "optional"` or a `hopLimit` above 1 lets it ([Accounts and credentials](accounts-and-credentials.md#what-each-account-needs)). Processes on the host itself can still read it.
- On GCP the boot script is the instance's `startup-script` metadata and the SSH keys its `ssh-keys` metadata: any process on the server can read both from the metadata server, and anyone allowed to read the instance in the project sees them. The script also runs again at every boot ([Boot scripts](boot-scripts.md#provider-limits)).
- Only whole secrets are scrubbed: the credentials, the boot script and the boot token, each as the full string. A provider error that echoes part of a boot script (a line of it, say) is kept as it is, so any other secret your app embedded in the script can surface in a row's `failure`, an event or a log. One more reason to keep secrets out of boot scripts.

## No Google credentials on a GCP server

A GCP server is created with no service account, so nothing on it can fetch Google credentials from the metadata server: a process on the box can't call Google's APIs as the project. (Compute Engine's default service account often holds the Editor role on its project, which is why it isn't attached.) The fleet's own service account therefore needs no permission to act as another service account. Give a server the Google access it needs through your app's own channel, as with any other secret.

## The boot token is single use

With a `bootUrlBase` declared, each server gets a fresh random boot token (32 bytes, base64url); without one, no token is made and there is nothing to send. The server `POST`s its token to the booted URL in the request's body or `Authorization` header. The component keeps only its SHA-256. The token never travels in the URL, because access logs record URLs with their query strings (a self-hosted backend's does), and the handler refuses any request with a query string, so a token in a logged URL can't be replayed. The token works once: the first `POST` moves the server to `booted`, and every later call, any other method, a wrong token, a token in the query string, and any call after the boot deadline get the same bodiless `404`. A token that leaked, from the metadata service, can at most mark that one server booted, once, before the server does. On AWS, by default, a container behind a bridge network can't read it there at all (see [Boot scripts](#boot-scripts) above).

## A fleet id per deployment

Every resource the component makes carries the deployment's fleet id, `[a-z0-9]{1,16}`, and **dev and prod need different fleet ids**. The fleet id is what makes a delete safe:

- every delete, direct or swept, and every power change reads the resource and checks it carries this deployment's fleet id first; one that doesn't is refused (`deleteRefused`), never deleted;
- the sweep deletes only resources carrying this deployment's fleet id, so dev's sweep can't delete prod's servers even when both use one provider account;
- without a fleet id, the component refuses to create, delete or sweep (`NO_FLEET_ID`).

Read the fleet id from an environment variable, as the example does, so it can't be copied between deployments by accident. A kind its provider can't label (DigitalOcean's reserved IPs) is never deleted by the sweep, and a direct delete of one needs the row's stored fleet id to equal the deployment's.

## Imported data

A data import from another deployment (prod's into dev, say) brings that deployment's rows, but not the power to act on its resources:

- deletes, power changes and reconciliation run under the calling deployment's own configuration and fleet id, never the one a row was created under, so dev's delete of an imported prod row is refused at the provider;
- your `credentials` handle is told the fleet id of each job's configuration, and should return `null` for one that isn't the deployment's own ([`envCredentials`](reference/hooks.md#envcredentials) does);
- leave the component's Workpool tables out of an import: a job in flight when the export was taken carries prod's configuration and would act under prod's fleet id.

## Provider IP allowlists

Some providers let you restrict an API key to a list of client IP addresses. **A Vultr API IP allowlist breaks the fleet's calls**: Convex's functions call out from addresses that change, so calls are refused at random. Leave the allowlist off for the fleet's key and rely on a dedicated key you can rotate. The same holds for any provider's address restriction on API keys.

## Stand-ins for a provider

[Simulated accounts and test endpoints](accounts-and-credentials.md#simulated-accounts) send an account's calls somewhere other than its provider:

- a simulated account never receives your credentials: every call gets a fixed placeholder, and your handle isn't asked;
- a test endpoint receives your real credentials, so only `http://` to a private IP literal or a single-label host name is accepted, checked at construction and again before every call. Keep test endpoints to networks you control.

## What the component can't do

It can't authorise callers. Your functions decide who may create, read, power or delete a resource, and take a tenant from `ctx.auth` or your own tables, never from a client's arguments ([Servers](servers.md#reading-a-tenants-server)).
