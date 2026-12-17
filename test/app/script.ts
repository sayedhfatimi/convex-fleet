import type { GenericActionCtx } from "convex/server";
import type { Value } from "convex/values";
import type { FleetEvent } from "../../src/shared/types.js";

/**
 * What the test app's handles do and saw. Module state, set by a test; the
 * handles and the test share one module instance.
 */

/** The provider token the credentials handle returns: no table, log, error or event may hold it. */
export const TEST_TOKEN = "tok-test-secret-do-not-leak-7f3a9c";

export type CredentialsCall = {
  account: string;
  purpose: string;
  fleetId: string;
  via: "query" | "action";
};

export type BootCall = {
  id: string;
  tenant: string | null;
  bootedUrl: string | null;
  bootToken: string | null;
  params: Record<string, Value>;
};

/** A marker inside every rendered boot script: no table, job or log may hold it. */
export const SCRIPT_MARKER = "BOOT-SCRIPT-MARKER-91c2e";

export const script: {
  calls: CredentialsCall[];
  respond: (call: CredentialsCall) => unknown;
  bootCalls: BootCall[];
  render: (call: BootCall) => unknown;
  events: FleetEvent[];
  /** What `hooks:onEventOther` received. */
  otherEvents: FleetEvent[];
  /** What `act:run` does with its action ctx. */
  act: (ctx: GenericActionCtx<never>) => Promise<unknown>;
} = {
  calls: [],
  respond: () => ({ token: TEST_TOKEN }),
  bootCalls: [],
  render: (call) =>
    `#!/bin/sh\n# ${SCRIPT_MARKER}\ncurl -X POST -d '{"token":"${call.bootToken}"}' '${call.bootedUrl}'\n`,
  events: [],
  otherEvents: [],
  act: async () => null,
};

export function resetScript(): void {
  script.calls = [];
  script.respond = () => ({ token: TEST_TOKEN });
  script.bootCalls = [];
  script.render = (call) =>
    `#!/bin/sh\n# ${SCRIPT_MARKER}\ncurl -X POST -d '{"token":"${call.bootToken}"}' '${call.bootedUrl}'\n`;
  script.events = [];
  script.otherEvents = [];
  script.act = async () => null;
}
