# Hooks

The three functions of your own that the component calls back, the `credentials`, `bootScript` and `onEvent` options that name them, `envCredentials`, which builds a `credentials` handler, and the argument validators for each. Handles are function references from your generated `internal` api, never public functions.

## `options.credentials`

```ts
credentials: QueryOrAction<CredentialsArgs, ProviderCredentials | null>;
```

Your handle the component asks for credentials before every provider call. Required. Declare it as `{ query: internal.… }` or `{ action: internal.… }` ([`QueryOrAction`](types.md#queryoraction)): a function handle carries no kind at runtime, so you say which it is.

**Parameters:** the handle is called with [`CredentialsArgs`](types.md#credentialsargs); declare its `args` as [`credentialsArgs`](#credentialsargs):

- `account` (`string`), required. The declared account's id.
- `purpose` ([`CredentialPurpose`](types.md#credentialpurpose)), required. What the call is for.
- `fleetId` (`string`), required. The fleet id of the configuration the job runs under.

**Returns:** the handle returns [`ProviderCredentials`](types.md#providercredentials), `{ token }`, AWS's `{ accessKeyId, secretAccessKey, sessionToken? }`, GCP's `{ serviceAccountKey, projectId? }` (a service-account key file's JSON text) or `{ accessToken, projectId }` (an access token your app mints), or `null` when the account has no credentials on this deployment.

**Behaviour:**

- The answer is used in memory for that one call and never stored, logged or put in an event; provider error texts are scrubbed of it.
- An unusable answer or a throw fails the call with `CREDENTIALS`. What the handle throws is dropped: only the component's own text reaches the row.
- `null` says the account has no credentials here (since 0.4.0; it was `CREDENTIALS` before): the catalog and quota syncs skip it quietly, the sweep too while the register holds nothing of it, a region create passes over it, and an explicit call refuses with `NOT_CONFIGURED` ([Accounts with no credentials](../accounts-and-credentials.md#accounts-with-no-credentials)). Answer `null` for every purpose or for none, and throw when you can't tell.
- Return `null` when `fleetId` isn't the deployment's own, so a job imported from another deployment makes no provider call.
- A simulated account's calls never ask the handle.

**Example:**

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

**See also:** [The credentials handle](../accounts-and-credentials.md#the-credentials-handle).

## `options.bootScript`

```ts
bootScript?: QueryOrAction<BootScriptArgs, string>;
```

Your handle that renders a server's boot script, inside the create action just before the provider call. Optional; without it, servers get no boot script, no boot token and no deadline.

**Parameters:** the handle is called with [`BootScriptArgs`](types.md#bootscriptargs); declare its `args` as [`bootScriptArgs`](#bootscriptargs):

- `id` (`string`), required. The server's row id (a region create's attempt's).
- `tenant` (`string | null`), required. The row's tenant, or `null`.
- `bootedUrl` (`string | null`), required. The URL the server `POST`s to once booted (`bootUrlBase`, no query); `null` when the config declares no `bootUrlBase`.
- `bootToken` (`string | null`), required. The server's single-use token, sent in the request's JSON body (`{"token": "…"}`) or as `Authorization: Bearer`, never in the URL; `null` when the config declares no `bootUrlBase`.
- `params` (`Record<string, Value>`), required. The create's `bootParams`, or `{}`.

**Returns:** the handle returns the script, a `string`. The adapter encodes it and checks its size; it is never stored.

**Behaviour:**

- A script over the provider's limit fails the create with `BOOT_SCRIPT_TOO_LARGE`; a handle that throws fails it too.
- The script is readable through the provider's metadata service: put no long-lived secret in it.

**Example:**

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

**See also:** [Boot scripts](../boot-scripts.md).

## `options.onEvent`

```ts
onEvent?: FunctionReference<"mutation", "internal", OnEventArgs, null>;
```

Your internal mutation that receives every event, through the component's `callbacks` pool. Optional.

**Parameters:** the mutation is called with [`OnEventArgs`](types.md#oneventargs); declare its `args` as [`onEventArgs`](#oneventargs):

- `event` ([`FleetEvent`](types.md#fleetevent)), required. The event, wrapped: Convex refuses a union as a function's top-level arguments.

**Returns:** the mutation returns `null`.

**Behaviour:**

- Events are queued with the change they report, and at most five run at a time, so two can run out of order.
- Map an event to the id your app holds with `attemptOf ?? id`; a `failed` status is final only without `failingOver`.

**Example:**

```ts
/**
 * Every event the fleet raises arrives here, wrapped as `{ event }`, through
 * the component's callbacks pool. This one keeps them for the app's pages.
 */
export const onEvent = internalMutation({
  args: onEventArgs,
  returns: v.null(),
  handler: async (ctx, { event }): Promise<null> => {
    await ctx.db.insert("fleetEvents", {
      event,
      server: heldId(event),
      at: Date.now(),
    });
    return null;
  },
});
```

**See also:** [Events](../events.md).

## `envCredentials`

```ts
export function envCredentials(
  map: EnvCredentialsMap,
  options: { fleetId: string },
) {
```

A `credentials` handler that reads each account's credentials from environment variables, by name. Use it as the `handler` of your `internalQuery({ args: credentialsArgs, … })`.

**Parameters:**

- `map` ([`EnvCredentialsMap`](types.md#envcredentialsmap)), required. For each account id, the names of the variables holding its credentials: `{ token }`, `{ accessKeyId, secretAccessKey, sessionToken? }`, `{ serviceAccountKey, projectId? }` or `{ accessToken, projectId }`.
- `options` (`{ fleetId: string }`), required:
  - `fleetId` (`string`), required. The name of the variable that holds the deployment's fleet id, such as `"FLEET_ID"`.

**Returns:** a handler, `(ctx, args: CredentialsArgs) => Promise<ProviderCredentials | null>`.

**Errors:**

- `(this deployment's fleet id) is not set`: the variable `fleetId` names is unset or empty, for every call. Before 0.4.0 the handler answered `null`.
- `environment variable`: some, but not all, of the variables the map names for the account are unset or empty, optional ones included. The message names the unset ones and the set ones, as `environment variable AWS_SECRET is not set (AWS_KEY is)`; the component reports only `CREDENTIALS`.

**Behaviour:**

- An account not in the map gets `null`, and so does one whose every mapped variable is unset or empty, optional ones included: it has no credentials on this deployment.
- A job whose fleet id differs from the variable `fleetId` names gets `null`, so a job imported from another deployment makes no provider call.

**Example:**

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

**See also:** [The fleet id check](../accounts-and-credentials.md#the-fleet-id-check).

## `credentialsArgs`

```ts
export const credentialsArgs = {
  account: v.string(),
  purpose: vCredentialPurpose,
  fleetId: v.string(),
};
```

The argument validator of the `credentials` handle: `internalQuery({ args: credentialsArgs, … })`, or `internalAction`.

**See also:** [`options.credentials`](#optionscredentials), [`CredentialsArgs`](types.md#credentialsargs).

## `bootScriptArgs`

```ts
export const bootScriptArgs = {
  id: v.string(),
  tenant: v.union(v.string(), v.null()),
  bootedUrl: v.union(v.string(), v.null()),
  bootToken: v.union(v.string(), v.null()),
  params: vBootParams,
};
```

The argument validator of the `bootScript` handle. `params` is `v.record(v.string(), v.any())`.

**See also:** [`options.bootScript`](#optionsbootscript), [`BootScriptArgs`](types.md#bootscriptargs).

## `onEventArgs`

```ts
export const onEventArgs = { event: vFleetEvent };
```

The argument validator of the `onEvent` mutation: `internalMutation({ args: onEventArgs, … })`.

**See also:** [`options.onEvent`](#optionsonevent), [`vFleetEvent`](types.md#vfleetevent).
