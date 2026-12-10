import { isProviderCallError } from "../../shared/classify.js";
import { carrierFromLabels, nameWithCarrier } from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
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
 * Names carry the carrier (unique per project, like servers'), so a retried
 * create's `409 uniqueness_error` is answered by token. A key's fingerprint
 * is unique per project too: a public key already registered there (by
 * another fleet, or by hand) is a 409 no token of ours answers, refused as
 * `VALIDATION`.
 */
export const sshKeys: NonNullable<FleetAdapter["sshKeys"]> = {
  async create(ctx, i) {
    const body = {
      name: nameWithCarrier(i.name, i.fleetId, i.token),
      public_key: i.publicKey,
      labels: carrierLabels(i.fleetId, i.token),
    };
    try {
      return await kind.createOnce(ctx, i.fleetId, i.token, async () =>
        mapSshKey(
          objectIn(await call(ctx, "POST", "/ssh_keys", { body }), "ssh_key"),
        ),
      );
    } catch (e) {
      if (
        isProviderCallError(e) &&
        e.status === 409 &&
        e.code === "uniqueness_error"
      ) {
        throw new FleetError(
          "VALIDATION",
          "this public key already exists in this project, possibly under another fleet; use a distinct key per fleet, or one project per fleet",
          undefined,
          { providerCode: "uniqueness_error", status: 409 },
        );
      }
      throw e;
    }
  },
  get: kind.get,
  list: kind.list,
  findByToken: kind.findByToken,
  delete: kind.delete,
  setCarrier: kind.setCarrier,
};
