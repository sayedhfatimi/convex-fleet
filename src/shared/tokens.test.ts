import { describe, expect, test } from "vitest";
import {
  assertFleetId,
  carrierFromLabels,
  carrierFromTags,
  carrierToken,
  fleetTag,
  GCP_LABEL_FLEET,
  GCP_LABEL_KEYS,
  GCP_LABEL_TOKEN,
  LABEL_FLEET,
  LABEL_TOKEN,
  nameWithCarrier,
  newRowToken,
  parseCarrier,
  stripCarrier,
  TAG_FLEET_PREFIX,
  TAG_TOKEN_PREFIX,
  tokenTag,
} from "./tokens.js";
import { FleetError } from "./types.js";

const t = "abcdefgh234567qz";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof FleetError) return e.data.code;
    throw e;
  }
  return undefined;
}

describe("assertFleetId", () => {
  test("accepts 1 to 16 lower-case letters and digits", () => {
    for (const id of ["a", "prod1", "0123456789abcdef"]) {
      expect(() => assertFleetId(id), id).not.toThrow();
    }
  });
  test("an empty fleet id is NO_FLEET_ID", () => {
    expect(codeOf(() => assertFleetId(""))).toBe("NO_FLEET_ID");
  });
  test("a malformed fleet id is VALIDATION", () => {
    for (const id of ["dev-1", "Prod", "0123456789abcdefg", "a_b", " a"]) {
      expect(
        codeOf(() => assertFleetId(id)),
        id,
      ).toBe("VALIDATION");
    }
  });
});

describe("newRowToken", () => {
  test("is 16 characters of lower-case base32", () => {
    for (let i = 0; i < 50; i++) {
      expect(newRowToken()).toMatch(/^[a-z2-7]{16}$/);
    }
  });
  test("differs between calls", () => {
    const seen = new Set(Array.from({ length: 100 }, () => newRowToken()));
    expect(seen.size).toBe(100);
  });
});

describe("carrierToken and parseCarrier", () => {
  test("carrierToken round-trips through parseCarrier", () => {
    const carrier = carrierToken("prod1", t);
    expect(carrier).toBe(`cf-prod1-${t}`);
    expect(parseCarrier(carrier)).toEqual({ fleetId: "prod1", token: t });
  });
  test("a fresh row token round-trips", () => {
    const token = newRowToken();
    expect(parseCarrier(carrierToken("dev", token))).toEqual({
      fleetId: "dev",
      token,
    });
  });
  test("the carrier is found at the end of an app name", () => {
    expect(parseCarrier(`bot-abc-cf-prod1-${t}`)).toEqual({
      fleetId: "prod1",
      token: t,
    });
  });
  test("rejects a 15-character token", () => {
    expect(parseCarrier(`cf-prod1-${t.slice(1)}`)).toBeNull();
  });
  test("rejects upper case", () => {
    expect(parseCarrier(`cf-prod1-${t.toUpperCase()}`)).toBeNull();
    expect(parseCarrier(`cf-PROD1-${t}`)).toBeNull();
    expect(parseCarrier(`CF-prod1-${t}`)).toBeNull();
  });
  test("rejects an extra suffix", () => {
    expect(parseCarrier(`cf-prod1-${t}-x`)).toBeNull();
    expect(parseCarrier(`cf-prod1-${t}x`)).toBeNull();
    expect(parseCarrier(`cf-prod1-${t} `)).toBeNull();
  });
  test("rejects a hyphen in the fleet id", () => {
    expect(parseCarrier(`cf-prod-1-${t}`)).toBeNull();
  });
  test("rejects a carrier not at a word boundary", () => {
    expect(parseCarrier(`xcf-prod1-${t}`)).toBeNull();
  });
  test("rejects text without a carrier", () => {
    for (const text of ["", "web-1", "cf-", `cf--${t}`]) {
      expect(parseCarrier(text), text).toBeNull();
    }
  });
  test("carrierToken refuses a malformed fleet id or token", () => {
    expect(codeOf(() => carrierToken("dev-1", t))).toBe("VALIDATION");
    expect(codeOf(() => carrierToken("", t))).toBe("NO_FLEET_ID");
    expect(codeOf(() => carrierToken("prod1", t.slice(1)))).toBe("VALIDATION");
    expect(codeOf(() => carrierToken("prod1", t.toUpperCase()))).toBe(
      "VALIDATION",
    );
  });
});

describe("nameWithCarrier", () => {
  test("appends the carrier to the app's name", () => {
    expect(nameWithCarrier("bot-abc", "prod1", t)).toBe(
      `bot-abc-cf-prod1-${t}`,
    );
  });
  test("the longest name fits in 63 characters and parses back", () => {
    const name = nameWithCarrier("a".repeat(26), "f".repeat(16), t);
    expect(name.length).toBe(63);
    expect(parseCarrier(name)).toEqual({ fleetId: "f".repeat(16), token: t });
  });
  test("rejects a 27-character app name", () => {
    expect(codeOf(() => nameWithCarrier("a".repeat(27), "prod1", t))).toBe(
      "VALIDATION",
    );
  });
  test("rejects a trailing hyphen, which would put `--` before the carrier", () => {
    for (const app of ["ab-", "a-", "bot-abc-"]) {
      expect(
        codeOf(() => nameWithCarrier(app, "prod1", t)),
        app,
      ).toBe("VALIDATION");
    }
    expect(nameWithCarrier("a", "prod1", t)).toBe(`a-cf-prod1-${t}`);
    expect(nameWithCarrier("a-b", "prod1", t)).toBe(`a-b-cf-prod1-${t}`);
  });
  test("rejects characters outside [a-z0-9-] and an empty or hyphen-led name", () => {
    for (const app of ["", "Bot", "bot_1", "bot.1", "-bot"]) {
      expect(
        codeOf(() => nameWithCarrier(app, "prod1", t)),
        app,
      ).toBe("VALIDATION");
    }
  });
});

describe("labels and tags", () => {
  test("the keys", () => {
    expect(LABEL_FLEET).toBe("convex-fleet/fleet");
    expect(LABEL_TOKEN).toBe("convex-fleet/token");
    expect(TAG_FLEET_PREFIX).toBe("convex-fleet-fleet:");
    expect(TAG_TOKEN_PREFIX).toBe("convex-fleet-token:");
    expect(fleetTag("prod1")).toBe("convex-fleet-fleet:prod1");
    expect(tokenTag(t)).toBe(`convex-fleet-token:${t}`);
  });
  test("carrierFromLabels reads both labels, exactly", () => {
    expect(
      carrierFromLabels({ [LABEL_FLEET]: "prod1", [LABEL_TOKEN]: t, x: "y" }),
    ).toEqual({ fleetId: "prod1", token: t });
    expect(carrierFromLabels({ [LABEL_FLEET]: "prod1" })).toBeNull();
    expect(carrierFromLabels({ [LABEL_TOKEN]: t })).toBeNull();
    expect(
      carrierFromLabels({ [LABEL_FLEET]: "prod-1", [LABEL_TOKEN]: t }),
    ).toBeNull();
    expect(
      carrierFromLabels({ [LABEL_FLEET]: "prod1", [LABEL_TOKEN]: `${t}x` }),
    ).toBeNull();
    expect(carrierFromLabels({})).toBeNull();
  });
  test("carrierFromTags reads both tags, exactly", () => {
    expect(carrierFromTags(["web", fleetTag("prod1"), tokenTag(t)])).toEqual({
      fleetId: "prod1",
      token: t,
    });
    expect(carrierFromTags([fleetTag("prod1")])).toBeNull();
    expect(carrierFromTags([tokenTag(t)])).toBeNull();
    expect(
      carrierFromTags([`${TAG_FLEET_PREFIX}Prod1`, tokenTag(t)]),
    ).toBeNull();
    expect(carrierFromTags([])).toBeNull();
  });
  test("two different fleet or token tags are ambiguous, so no carrier", () => {
    expect(
      carrierFromTags([fleetTag("prod1"), fleetTag("dev"), tokenTag(t)]),
    ).toBeNull();
    expect(
      carrierFromTags([
        fleetTag("prod1"),
        tokenTag(t),
        tokenTag("zzzzzzzzzzzzzzzz"),
      ]),
    ).toBeNull();
  });
});

describe("stripCarrier", () => {
  test("removes the carrier at the end of a name, and nothing else", () => {
    expect(stripCarrier(nameWithCarrier("web-1", "dev", t))).toBe("web-1");
    expect(stripCarrier(carrierToken("dev", t))).toBe("");
    expect(stripCarrier("web-1")).toBe("web-1");
    expect(stripCarrier(`web-cf-dev-${t}-x`)).toBe(`web-cf-dev-${t}-x`);
  });
});

describe("GCP label keys", () => {
  test("are lower-case [a-z0-9_-], as GCP label keys must be", () => {
    for (const key of [GCP_LABEL_FLEET, GCP_LABEL_TOKEN]) {
      expect(key).toMatch(/^[a-z][a-z0-9_-]{0,62}$/);
    }
    expect([GCP_LABEL_FLEET, GCP_LABEL_TOKEN]).toEqual([
      "convex-fleet-fleet",
      "convex-fleet-token",
    ]);
  });

  test("carrierFromLabels reads them when given GCP's keys", () => {
    const labels = { [GCP_LABEL_FLEET]: "fleeta", [GCP_LABEL_TOKEN]: t };
    expect(carrierFromLabels(labels, GCP_LABEL_KEYS)).toEqual({
      fleetId: "fleeta",
      token: t,
    });
    // The default keys don't read GCP's, nor GCP's the default.
    expect(carrierFromLabels(labels)).toBe(null);
    expect(
      carrierFromLabels(
        { [LABEL_FLEET]: "fleeta", [LABEL_TOKEN]: t },
        GCP_LABEL_KEYS,
      ),
    ).toBe(null);
    // The same checks as the default keys: a bad token is no carrier.
    expect(
      carrierFromLabels(
        { [GCP_LABEL_FLEET]: "fleeta", [GCP_LABEL_TOKEN]: "short" },
        GCP_LABEL_KEYS,
      ),
    ).toBe(null);
  });
});
