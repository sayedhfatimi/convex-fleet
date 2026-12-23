# Boot scripts

This page covers the boot script your app renders for each server, how each provider takes it, the booted URL a server calls once it is up with its single-use token, the deadline after which a silent server raises `bootMissed`, and running without a callback.

## The handle

Declare a `bootScript` handle, a query or an action, and the component calls it inside each server's create action, just before the provider call:

```ts
/**
 * Renders a server's cloud-init, inside the create action, just before the
 * provider call. `params` is the create's `bootParams`: plain, non-secret
 * data. The script is readable through the provider's metadata service, so
 * it holds no long-lived secret; the server's last step POSTs its
 * single-use `bootToken` to `bootedUrl`, which moves its row to `booted`.
 * The token goes in the body: URLs end up in access logs.
 */
export const render = internalQuery({
  args: bootScriptArgs,
  returns: v.string(),
  handler: async (
    _ctx,
    { id, bootedUrl, bootToken, params },
  ): Promise<string> => {
    const role = typeof params.role === "string" ? params.role : "worker";
    // JSON strings are valid YAML double-quoted scalars, so nothing the
    // app passes can break out of its line.
    return [
      "#cloud-config",
      "package_update: true",
      "packages: [curl]",
      "write_files:",
      "  - path: /etc/fleet/server",
      `    content: ${JSON.stringify(`id=${id}\nrole=${role}\n`)}`,
      "runcmd:",
      `  - [curl, -fsS, -X, POST, --retry, "10", -H, "content-type: application/json", -d, ${JSON.stringify(JSON.stringify({ token: bootToken }))}, ${JSON.stringify(bootedUrl)}]`,
      "",
    ].join("\n");
  },
});
```

It receives [`BootScriptArgs`](reference/types.md#bootscriptargs):

- `id`: the server's row id (on a region create, this attempt's);
- `tenant`: the row's tenant, or `null`;
- `bootedUrl`: the URL the server `POST`s to once booted (`bootUrlBase`, with no query), or `null` when no `bootUrlBase` is declared;
- `bootToken`: the server's single-use token, which it sends there in the request's body or `Authorization` header, never in the URL; `null`, with no token made, when no `bootUrlBase` is declared;
- `params`: the create's `bootParams`, plain data stored on the row.

It returns the script as a string: cloud-init, or anything else the provider's image runs from its user data (on GCP, a shell script: see [below](#provider-limits)). The adapter encodes it for the provider and checks its size. The script is never stored, logged or put in an event, and it is scrubbed from any provider error text kept on the row. Each attempt of a region create renders its own, with its own token.

`bootParams` are stored on the row, so they are for plain data (a role, a version, a region label), never a secret: see [Security](security.md#boot-scripts).

## Provider limits

| Provider     | Encoding | Size limit, before encoding | Locations                                   |
| ------------ | -------- | --------------------------- | ------------------------------------------- |
| Hetzner      | plain    | 32,768 bytes                | every location                              |
| AWS          | base64   | 16,384 bytes                | every region                                |
| Vultr        | base64   | 65,536 bytes                | every location                              |
| Linode       | base64   | 49,149 bytes                | regions with the `Metadata` capability      |
| DigitalOcean | plain    | 65,536 bytes                | regions whose `features` include `metadata` |
| GCP          | plain    | 262,144 bytes               | every zone                                  |

- A script over its provider's limit fails the create with `BOOT_SCRIPT_TOO_LARGE`, naming the size and the limit.
- Linode's limit is 65,535 bytes once encoded, read strictly; Vultr documents none, and 64 KiB is the adapters' assumption. Both are for the live tests to settle ([Verified live](verified-live.md)).
- On Linode and DigitalOcean only some locations take a boot script. The catalog records which (`bootScript` on each location), and a region create passes over a candidate whose location takes none, once the catalog has synced it.
- **GCP runs the script at every boot.** It goes in the instance's `startup-script` metadata, which Google's guest environment runs as a shell script each time the server starts, not once as cloud-init's user data does. So a `#cloud-config` document is not applied there, and the script must be idempotent: a power off and on, or a reboot, runs it again. Its booted call is then made a second time, and refused harmlessly with a `404`, since the token is single use; with `curl -f` that call exits non-zero, so make it the script's last step or let it fail without stopping anything after it.
- **AWS requires IMDSv2 by default (since 0.7.0).** A server is created with `HttpTokens=required` and a hop limit of 1, so whatever reads its user data must fetch a session token first (cloud-init does: an Ubuntu 24.04 server ran its boot script and reached `booted` under these settings in a live run, see [Verified live](verified-live.md#aws-results-eu-central-1-t4gnano)), and a container behind a bridge network can't. A script, or software it installs, that reads the metadata service with a plain IMDSv1 `GET` gets `401`: fetch a token, or loosen the account's `aws.metadata` ([Accounts and credentials](accounts-and-credentials.md#what-each-account-needs)).
- **Hetzner runs boot scripts only on its system images.** A server created from a snapshot (or any image other than a Hetzner system image) may never run its script, and shows up only as `bootMissed`. Use base images for servers that need a boot script on Hetzner.

## The booted URL

Each server's `bootedUrl` is `bootUrlBase` itself, and its `bootToken` is a fresh random token (32 bytes, base64url). Mount the component's handler at the path of `bootUrlBase`, for `POST`:

```ts
import { httpRouter } from "convex/server";
import { fleet } from "./fleet";

const http = httpRouter();

/**
 * Where a booted server reports in: the path of `bootUrlBase`. The handler
 * answers `204` once per server and a bodiless `404` to anything else.
 */
http.route({
  path: "/fleet/booted",
  method: "POST",
  handler: fleet.bootedHandler(),
});

export default http;
```

- The server calls it once its boot script has done its work, for example as the script's last step, with the token in a JSON body: `curl -fsS -X POST --retry 10 -H 'content-type: application/json' -d '{"token":"…"}' "$URL"`. `Authorization: Bearer <token>` works too; an `Authorization` header of another scheme (a proxy that adds Basic auth) leaves the body to carry the token.
- The token never goes in the URL: access logs record URLs, the query string included (a self-hosted backend's does). The handler refuses any request with a query string, so a token in a logged URL can't be replayed.
- The handler keeps only the token's SHA-256. A `POST` with a live token answers `204` once, moves the row to `booted`, sets `bootedAt` and raises `booted` (and a `status` event). Anything else, a spent, wrong or expired token, a token in the query string, another method, gets the same bodiless `404`.
- The token is single use: once it has been sent, or once the deadline has passed, it is dead.
- A server can call before its create's reply has reached the component (the row is still `creating` or `unknown`); the call is accepted, and the row is `booted`.
- The events go to the `onEvent` handle of the fleet's options as they are when the server calls.

## The deadline

The deadline counts from when the row became `created`, not from the create call, so time spent waiting for an account slot or a lost reply doesn't use it up. It is `bootDeadline`, `"15m"` unless you set another duration (`"30m"`, `"1h"`). A server that hasn't called by then raises `bootMissed`, once, and its token is dead. The row stays `created`: what to do with a server that never booted (delete it, look at it) is your app's call.

Without a `bootScript` handle, no URL reaches a server, so there is no deadline and no `bootMissed`; nor without a `bootUrlBase` ([below](#without-a-callback)).

## Without a callback

When your servers can't reach your backend (a local or self-hosted backend with no tunnel), leave [`bootUrlBase`](reference/fleet-client.md#optionsbooturlbase) out. Then:

- no booted token is made: the `bootScript` handle, if you declare one, is still called, with `bootedUrl` and `bootToken` both `null`;
- no deadline is set and `bootMissed` never fires; servers stay `created`, never `booted`;
- the booted route has nothing to answer, so there is no need to mount it (one still mounted answers `404` to any token but those of servers made while a base was declared).

A handle written for both cases reports in only when there is somewhere to report to:

```ts
/**
 * A boot script for a fleet that may declare no `bootUrlBase` (servers that
 * can't reach the app's backend): `bootedUrl` and `bootToken` are then
 * `null`, so the server reports nothing, and the app learns it is up with
 * `fleet.refresh`. With a base, the last step reports in as usual.
 */
export const renderWithoutCallback = internalQuery({
  args: bootScriptArgs,
  returns: v.string(),
  handler: async (_ctx, { id, bootedUrl, bootToken }): Promise<string> => {
    const lines = [
      "#cloud-config",
      "write_files:",
      "  - path: /etc/fleet/server",
      `    content: ${JSON.stringify(`id=${id}\n`)}`,
    ];
    if (bootedUrl !== null && bootToken !== null) {
      lines.push(
        "runcmd:",
        `  - [curl, -fsS, -X, POST, --retry, "10", -H, "content-type: application/json", -d, ${JSON.stringify(JSON.stringify({ token: bootToken }))}, ${JSON.stringify(bootedUrl)}]`,
      );
    }
    return [...lines, ""].join("\n");
  },
});
```

Declare its `args` as [`bootScriptArgs`](reference/hooks.md#bootscriptargs), whose two fields accept `null`. A handle with its own `v.string()` validators for them rejects the `null`s, and every create then fails with `bootScript: the boot script callback failed`.

Without the booted signal, read the server's state instead: [`refresh`](reference/register.md#refresh) queues a provider read, and `observed.state` shows `running` once the provider reports it ([Refreshing a row](the-register.md#refreshing-a-row)):

```ts
/** A server's state as the provider reports it now: for an app with no booted signal. */
export const checkServer = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    // Queued: `fleet.get` (reactive) shows `observed.state` once it lands.
    await fleet.refresh(ctx, id);
    return null;
  },
});
```

Dropping the base on a live deployment leaves servers made while it was declared as they were: each keeps its token and deadline, and can still boot through the route while it stays mounted. Remove the route as well and their calls get `404`, so each raises `bootMissed` once, as a server that never booted would.
