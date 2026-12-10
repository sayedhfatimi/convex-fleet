/// <reference types="vite/client" />
import {
  createFakeAdapter,
  FAKE_ERRORS,
  register,
  registerAdapter,
  resetAdapters,
} from "@sayedhfatimi/convex-fleet/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

// `fleet.ts` reads FLEET_ID and CONVEX_SITE_URL when it loads. convex-test
// loads the app's modules on the first function call, after this runs; a
// test file that imports `./fleet` itself must set them in `vi.hoisted`.
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("FLEET_ID", "test");
  vi.stubEnv("CONVEX_SITE_URL", "https://test.convex.site");
  vi.stubEnv("HETZNER_TOKEN", "test-token");
});

afterEach(() => {
  resetAdapters();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

test("a capacity refusal fails over to the next candidate", async () => {
  const t = convexTest(schema, modules);
  register(t);
  const hetzner = createFakeAdapter({
    provider: "hetzner",
    catalog: {
      locations: [
        { code: "fsn1", bootScript: true },
        { code: "nbg1", bootScript: true },
      ],
      types: [
        {
          type: "cx22",
          cpus: 2,
          memoryMb: 4096,
          arch: "x86",
          locations: [
            { code: "fsn1", available: true },
            { code: "nbg1", available: true },
          ],
          currency: "EUR",
          pricesComplete: true,
        },
      ],
    },
  });
  registerAdapter("hetzner", hetzner);
  hetzner.fail("servers.create", 1, FAKE_ERRORS.capacity);

  const id = await t.mutation(internal.fleet.launch, {
    name: "web-1",
    role: "web",
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  const server = await t.query(internal.fleet.server, { id });
  expect(server).toMatchObject({ location: "nbg1", attemptOf: id });
  expect(hetzner.resources("server")).toHaveLength(1);
});
