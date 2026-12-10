import type {
  GenericActionCtx,
  GenericDataModel,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import { describe, expectTypeOf, test } from "vitest";
import type { Fleet } from "./index.js";

describe("usage ctx", () => {
  test("usage takes an action ctx only; usagePage any ctx that reads", () => {
    type UsageCtx = Parameters<Fleet["usage"]>[0];
    type PageCtx = Parameters<Fleet["usagePage"]>[0];
    expectTypeOf<GenericActionCtx<GenericDataModel>>().toExtend<UsageCtx>();
    expectTypeOf<GenericQueryCtx<GenericDataModel>>().not.toExtend<UsageCtx>();
    expectTypeOf<
      GenericMutationCtx<GenericDataModel>
    >().not.toExtend<UsageCtx>();
    expectTypeOf<GenericQueryCtx<GenericDataModel>>().toExtend<PageCtx>();
    expectTypeOf<GenericActionCtx<GenericDataModel>>().toExtend<PageCtx>();
  });
});
