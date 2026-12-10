import { describe, expect, test } from "vitest";
import { FleetError } from "../shared/types.js";
import { createFakeAdapter } from "./fake.js";
import { deleteOwned } from "./guard.js";
import type { AdapterContext } from "./types.js";

const ctx: AdapterContext = {
  credentials: { token: "t" },
  fetch: (() => {
    throw new Error("no fetch in the fake");
  }) as unknown as typeof fetch,
  now: 1_000,
  warn: () => {},
};
const ours = { fleetId: "dev", token: "abcdefgh234567qz" };
const theirs = { fleetId: "prod", token: "bbcdefgh234567qz" };

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof FleetError) return e.data.code;
    throw e;
  }
  return undefined;
}

describe("deleteOwned", () => {
  test("deletes a resource carrying our fleet id", async () => {
    const fake = createFakeAdapter();
    const s = fake.seed("server", { name: "web", carrier: ours });
    await expect(
      deleteOwned(fake, "server", ctx, { id: s.providerId, fleetId: "dev" }),
    ).resolves.toBe("deleted");
    expect(fake.resources("server")).toEqual([]);
  });

  test("refuses another fleet's resource, which stays", async () => {
    const fake = createFakeAdapter();
    const ip = fake.seed("reservedIp", { carrier: theirs });
    let err: unknown;
    try {
      await deleteOwned(fake, "reservedIp", ctx, {
        id: ip.providerId,
        fleetId: "dev",
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FleetError);
    expect((err as FleetError).data.code).toBe("FOREIGN");
    // Names the kind, never an id.
    expect((err as FleetError).data.message).toContain("reservedIp");
    expect((err as FleetError).data.message).not.toMatch(
      /prod|dev|ip-|bbcdefgh/,
    );
    expect(fake.resources("reservedIp")).toHaveLength(1);
    expect(fake.calls.map((c) => c.method)).not.toContain("reservedIps.delete");
  });

  test("refuses a resource with no carrier", async () => {
    const fake = createFakeAdapter();
    const fw = fake.seed("firewall", { carrier: null });
    expect(
      await codeOf(
        deleteOwned(fake, "firewall", ctx, {
          id: fw.providerId,
          fleetId: "dev",
        }),
      ),
    ).toBe("FOREIGN");
    expect(fake.resources("firewall")).toHaveLength(1);
  });

  test("carrier none: deletes when the row's fleet id is ours", async () => {
    const fake = createFakeAdapter({
      capabilities: { carriers: { sshKey: "none" } },
    });
    const k = fake.seed("sshKey", { carrier: ours });
    await expect(
      deleteOwned(fake, "sshKey", ctx, {
        id: k.providerId,
        fleetId: "dev",
        rowFleetId: "dev",
      }),
    ).resolves.toBe("deleted");
    expect(fake.resources("sshKey")).toEqual([]);
  });

  test("carrier none: refuses when the row's fleet id is another, or absent", async () => {
    const fake = createFakeAdapter({
      capabilities: { carriers: { image: "none" } },
    });
    const img = fake.seed("image", {});
    for (const rowFleetId of ["prod", undefined]) {
      expect(
        await codeOf(
          deleteOwned(fake, "image", ctx, {
            id: img.providerId,
            fleetId: "dev",
            ...(rowFleetId ? { rowFleetId } : {}),
          }),
        ),
      ).toBe("FOREIGN");
    }
    expect(fake.resources("image")).toHaveLength(1);
  });

  test("a resource already gone is missing", async () => {
    const fake = createFakeAdapter();
    await expect(
      deleteOwned(fake, "server", ctx, { id: "srv-404", fleetId: "dev" }),
    ).resolves.toBe("missing");
  });

  test("a kind the adapter lacks throws CAPABILITY, naming it", async () => {
    const fake = createFakeAdapter({ capabilities: { reservedIps: false } });
    let err: unknown;
    try {
      await deleteOwned(fake, "reservedIp", ctx, { id: "x", fleetId: "dev" });
    } catch (e) {
      err = e;
    }
    expect((err as FleetError).data.code).toBe("CAPABILITY");
    expect((err as FleetError).data.capability).toBe("reservedIps");
  });

  test("refuses without a fleet id", async () => {
    const fake = createFakeAdapter();
    const s = fake.seed("server", { carrier: ours });
    expect(
      await codeOf(
        deleteOwned(fake, "server", ctx, { id: s.providerId, fleetId: "" }),
      ),
    ).toBe("NO_FLEET_ID");
    expect(fake.resources("server")).toHaveLength(1);
  });
});
