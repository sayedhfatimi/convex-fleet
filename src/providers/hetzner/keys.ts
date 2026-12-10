import { carrierFromLabels } from "../../shared/tokens.js";
import type { FleetAdapter, ProviderSshKey } from "../types.js";
import {
  call,
  carrierLabels,
  idOf,
  type Json,
  labelsOf,
  objectIn,
  str,
  timeOf,
} from "./http.js";
import { labelledKind } from "./resource.js";

/** An SSH key as the adapter returns it (keys are global). */
export function mapSshKey(raw: Json): ProviderSshKey {
  const labels = labelsOf(raw.labels);
  const fingerprint = str(raw.fingerprint);
  const createdAt = timeOf(raw.created);
  return {
    providerId: idOf(raw.id),
    name: str(raw.name) ?? "",
    ...(fingerprint === undefined ? {} : { fingerprint }),
    carrier: carrierFromLabels(labels),
    labels,
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

const kind = labelledKind({
  path: "/ssh_keys",
  one: "ssh_key",
  many: "ssh_keys",
  what: "SSH key",
  map: mapSshKey,
});

/**
 * A key's fingerprint is unique per project too: registering a key another
 * fleet already registered there is `409 uniqueness_error`, which no token
 * of ours answers, so it is thrown.
 */
export const sshKeys: NonNullable<FleetAdapter["sshKeys"]> = {
  async create(ctx, i) {
    const body = {
      name: i.name,
      public_key: i.publicKey,
      labels: carrierLabels(i.fleetId, i.token),
    };
    return kind.createOnce(ctx, i.fleetId, i.token, async () =>
      mapSshKey(
        objectIn(await call(ctx, "POST", "/ssh_keys", { body }), "ssh_key"),
      ),
    );
  },
  get: kind.get,
  list: kind.list,
  findByToken: kind.findByToken,
  delete: kind.delete,
  setCarrier: kind.setCarrier,
};
