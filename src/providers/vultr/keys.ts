import { pathSegment } from "../../shared/http.js";
import {
  carrierToken,
  nameWithCarrier,
  parseCarrier,
} from "../../shared/tokens.js";
import type { FleetAdapter, ProviderSshKey } from "../types.js";
import { call, getOrNull, listAll, page } from "./http.js";
import { textWithCarrier, timeOf } from "./util.js";

/** A Vultr SSH key (create-, get-, list-ssh-keys). Keys are account-wide; no fingerprint is given. */
type VultrSshKey = {
  id: string;
  name: string;
  date_created?: string;
};

/** The carrier is the name's end. */
function toKey(k: VultrSshKey): ProviderSshKey {
  const out: ProviderSshKey = {
    providerId: k.id,
    name: k.name,
    carrier: parseCarrier(k.name ?? ""),
  };
  const createdAt = timeOf(k.date_created);
  if (createdAt !== undefined) out.createdAt = createdAt;
  return out;
}

export function sshKeys(): NonNullable<FleetAdapter["sshKeys"]> {
  const path = (id: string) => `/ssh-keys/${pathSegment(id)}`;
  return {
    async create(ctx, i) {
      const name = nameWithCarrier(i.name, i.fleetId, i.token);
      const reply = await call<{ ssh_key: VultrSshKey }>(
        ctx,
        "POST",
        "/ssh-keys",
        { body: { name, ssh_key: i.publicKey } },
      );
      return toKey(reply.ssh_key);
    },

    async get(ctx, id) {
      const reply = await getOrNull<{ ssh_key: VultrSshKey }>(ctx, path(id));
      return reply === null ? null : toKey(reply.ssh_key);
    },

    async list(ctx, f) {
      const p = await page<VultrSshKey>(ctx, "/ssh-keys", "ssh_keys", f.cursor);
      return { ...p, items: p.items.map(toKey) };
    },

    async findByToken(ctx, token) {
      const all = await listAll<VultrSshKey>(
        ctx,
        "/ssh-keys",
        "ssh_keys",
        {},
        { complete: true },
      );
      for (const k of all) {
        const key = toKey(k);
        if (key.carrier?.token === token) return key;
      }
      return null;
    },

    async delete(ctx, id) {
      await call(ctx, "DELETE", path(id));
    },

    async setCarrier(ctx, id, fleetId, token) {
      carrierToken(fleetId, token);
      const { ssh_key } = await call<{ ssh_key: VultrSshKey }>(
        ctx,
        "GET",
        path(id),
      );
      await call(ctx, "PATCH", path(id), {
        body: { name: textWithCarrier(ssh_key.name ?? "", fleetId, token) },
      });
    },
  };
}
