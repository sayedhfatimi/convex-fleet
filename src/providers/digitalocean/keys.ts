import { nameWithCarrier, parseCarrier } from "../../shared/tokens.js";
import type {
  AdapterContext,
  CreateSshKeyInput,
  FleetAdapter,
  ListFilter,
  Page,
  ProviderSshKey,
} from "../types.js";
import { allPages, api, listPage, orNull, seg } from "./http.js";

/**
 * SSH keys carry the carrier in their name. A key's provider id is its
 * fingerprint: the droplet create, `GET` and `DELETE /v2/account/keys/{id}`
 * all take it, so no lookup ever lists keys. Listing is rate-limited to 10
 * requests per 60 s (the audit), so only `list` and `findByToken` (the
 * sweep and reconciliation, off the hot path) page the list.
 */
const FIND_CAP = 5;

type RawKey = { id: number; fingerprint: string; name: string };

function toKey(k: RawKey): ProviderSshKey {
  return {
    providerId: k.fingerprint,
    name: k.name,
    fingerprint: k.fingerprint,
    carrier: parseCarrier(k.name),
  };
}

export const sshKeys: NonNullable<FleetAdapter["sshKeys"]> = {
  async create(ctx: AdapterContext, i: CreateSshKeyInput) {
    const name = nameWithCarrier(i.name, i.fleetId, i.token);
    const { ssh_key } = await api<{ ssh_key: RawKey }>(
      ctx,
      "POST",
      "/account/keys",
      { body: { name, public_key: i.publicKey } },
    );
    return toKey(ssh_key);
  },

  async get(ctx: AdapterContext, id: string) {
    const got = await orNull(
      api<{ ssh_key: RawKey }>(ctx, "GET", `/account/keys/${seg(id)}`),
    );
    return got === null ? null : toKey(got.ssh_key);
  },

  async list(
    ctx: AdapterContext,
    f: ListFilter,
  ): Promise<Page<ProviderSshKey>> {
    const page = await listPage<RawKey>(
      ctx,
      "/account/keys",
      "ssh_keys",
      f.cursor,
    );
    return { ...page, items: page.items.map(toKey) };
  },

  async findByToken(ctx: AdapterContext, token: string) {
    const all = await allPages(
      ctx,
      FIND_CAP,
      (cursor) => listPage<RawKey>(ctx, "/account/keys", "ssh_keys", cursor),
      { complete: "GET /account/keys by token" },
    );
    const hit = all.find((k) => parseCarrier(k.name)?.token === token);
    return hit === undefined ? null : toKey(hit);
  },

  async delete(ctx: AdapterContext, id: string) {
    await api(ctx, "DELETE", `/account/keys/${seg(id)}`);
  },
};
