import { describe, expect, test, vi } from "vitest";
import { boundedPages } from "./paging.js";

/** Pages of `size` items numbered from 0, `pages` of them. */
function pager(pages: number, size = 2) {
  return vi.fn(async (cursor?: string) => {
    const n = cursor === undefined ? 0 : Number(cursor);
    const items = Array.from({ length: size }, (_, i) => n * size + i);
    return n + 1 < pages ? { items, cursor: String(n + 1) } : { items };
  });
}

describe("boundedPages", () => {
  test("reads every page until there is no cursor", async () => {
    const fetchPage = pager(3);
    const onWarn = vi.fn();
    const out = await boundedPages(fetchPage, { cap: 10, onWarn });
    expect(out).toEqual({ items: [0, 1, 2, 3, 4, 5], complete: true });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([
      undefined,
      "1",
      "2",
    ]);
    expect(onWarn).not.toHaveBeenCalled();
  });

  test("stops at the cap and warns once", async () => {
    const fetchPage = pager(100);
    const onWarn = vi.fn();
    const out = await boundedPages(fetchPage, { cap: 3, onWarn });
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(out).toEqual({ items: [0, 1, 2, 3, 4, 5], complete: false });
    expect(onWarn).toHaveBeenCalledOnce();
    expect(onWarn.mock.calls[0]?.[0]).toMatch(/3-page cap/);
  });

  test("a full last page with no cursor warns, when the page size is given", async () => {
    const onWarn = vi.fn();
    const out = await boundedPages(pager(2, 50), {
      cap: 10,
      onWarn,
      pageSize: 50,
    });
    expect(out.items).toHaveLength(100);
    expect(out.complete).toBe(true);
    expect(onWarn).toHaveBeenCalledOnce();
    expect(onWarn.mock.calls[0]?.[0]).toMatch(/full page/);
  });

  test("a short last page does not warn", async () => {
    const onWarn = vi.fn();
    const fetchPage = vi.fn(async (cursor?: string) =>
      cursor === undefined ? { items: [1, 2], cursor: "a" } : { items: [3] },
    );
    await boundedPages(fetchPage, { cap: 10, onWarn, pageSize: 2 });
    expect(onWarn).not.toHaveBeenCalled();
  });

  test("a repeated cursor stops the loop and warns", async () => {
    const onWarn = vi.fn();
    const fetchPage = vi.fn(async () => ({ items: [1], cursor: "same" }));
    const out = await boundedPages(fetchPage, { cap: 10, onWarn });
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(out).toEqual({ items: [1, 1], complete: false });
    expect(onWarn).toHaveBeenCalledOnce();
    expect(onWarn.mock.calls[0]?.[0]).toMatch(/repeated/);
  });

  test("an empty-string cursor is the end", async () => {
    const onWarn = vi.fn();
    const fetchPage = vi.fn(async (cursor?: string) =>
      cursor === undefined
        ? { items: [1, 2], cursor: "next" }
        : { items: [3], cursor: "" },
    );
    const out = await boundedPages(fetchPage, { cap: 10, onWarn });
    expect(out).toEqual({ items: [1, 2, 3], complete: true });
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(onWarn).not.toHaveBeenCalled();
  });

  test("the cap must be a positive integer", async () => {
    await expect(
      boundedPages(pager(1), { cap: 0, onWarn: () => {} }),
    ).rejects.toThrow();
  });
});
