import { describe, expect, test } from "vitest";
import { sweepSettled } from "./sweepWait.js";

const lines = (...rows: object[]) =>
  rows.map((r) => JSON.stringify(r)).join("\n");

describe("a sweep run the live harness reads", () => {
  test("is not settled before it finishes", () => {
    const report = { runId: "r1", deleted: 0 };
    expect(sweepSettled(report, lines({ _id: "r1" }))).toBe(false);
    expect(sweepSettled(null, lines({ _id: "r1" }))).toBe(false);
  });

  test("is not settled while removes it queued are pending, though finished", () => {
    // `deleted` counts a remove only once it lands, after `finishedAt`.
    const report = { runId: "r1", finishedAt: 1, deleted: 0 };
    expect(
      sweepSettled(report, lines({ _id: "r0" }, { _id: "r1", pending: 2 })),
    ).toBe(false);
  });

  test("is settled once finished with nothing pending", () => {
    const report = { runId: "r1", finishedAt: 1, deleted: 2 };
    expect(sweepSettled(report, lines({ _id: "r1", pending: 0 }))).toBe(report);
    expect(sweepSettled(report, lines({ _id: "r1" }))).toBe(report);
  });

  test("is not settled when its run's row isn't in the listing", () => {
    const report = { runId: "r1", finishedAt: 1, deleted: 0 };
    expect(sweepSettled(report, lines({ _id: "r2" }))).toBe(false);
    expect(sweepSettled(report, "")).toBe(false);
  });
});
