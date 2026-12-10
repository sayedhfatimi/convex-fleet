/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";

const raw = (glob: Record<string, unknown>) => glob as Record<string, string>;

const docs = raw(
  import.meta.glob(["../../README.md", "../../docs/**/*.md"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
/**
 * Every file the README's and the topic pages' ts blocks may be copied from:
 * the example app itself, and `readmeExamples.ts` for what the app doesn't
 * need. All of it is type-checked by `tsc -p example/convex`.
 */
const exampleSources = Object.values(
  raw(
    import.meta.glob(
      [
        "./readmeExamples.ts",
        "./fleet.ts",
        "./bootScript.ts",
        "./crons.ts",
        "./http.ts",
        "./schema.ts",
        "./convex.config.ts",
      ],
      { query: "?raw", import: "default", eager: true },
    ),
  ),
);
/** Every file a reference page's ts blocks may be copied from (a glob of a file not written yet matches nothing). */
const referenceSources = Object.values(
  raw(
    import.meta.glob(
      [
        "./referenceSignatures.ts",
        "./readmeExamples.ts",
        "./fleet.ts",
        "./bootScript.ts",
        "./http.ts",
        "./crons.ts",
        "./testing.test.ts",
        "../../src/client/index.ts",
        "../../src/shared/types.ts",
        "../../src/shared/validators.ts",
        "../../src/providers/types.ts",
        "../../src/providers/fake.ts",
        "../../src/providers/registry.ts",
        "../../src/test.ts",
        "../../src/component/convex.config.ts",
      ],
      { query: "?raw", import: "default", eager: true },
    ),
  ),
);

const CONDENSED = "<!-- sample: condensed -->";
/** Condensed blocks across README.md and docs/**; update when one is added or removed. */
const CONDENSED_TOTAL = 3;
/** ts blocks checked when this was last counted; raise it as the docs grow. */
const MIN_CHECKED = 215;

/** Repo-relative path of a glob key, e.g. docs/reference/types.md. */
const repoPath = (path: string) => path.replace(/^(\.\.\/)+/, "");

/** The source texts a docs page's ts blocks are copied from, if it has any. */
function sourceFor(path: string): string[] | undefined {
  const rel = repoPath(path);
  if (/^docs\/reference\/[^/]+\.md$/.test(rel)) return referenceSources;
  // There are no guides yet: a guide page would need its own source.
  if (/^docs\/guides\//.test(rel)) return undefined;
  return exampleSources;
}

/** Every ts block: its body, its opening fence line (1-based), and the line above it. */
function tsBlocks(markdown: string) {
  const found: { body: string; line: number; prev: string }[] = [];
  for (const m of markdown.matchAll(/^```ts\n([\s\S]*?)^```$/gm)) {
    const lines = markdown.slice(0, m.index).split("\n");
    found.push({
      body: m[1] as string,
      line: lines.length,
      prev: lines[lines.length - 2] ?? "",
    });
  }
  return found;
}

describe("documentation samples", () => {
  test("every docs ts block is copied verbatim from its source", () => {
    let checked = 0;
    const mismatched: string[] = [];
    for (const [path, text] of Object.entries(docs)) {
      const sources = sourceFor(path);
      if (sources === undefined) continue; // reported by the "has a source" test
      for (const block of tsBlocks(text)) {
        if (block.prev === CONDENSED) continue;
        checked++;
        if (!sources.some((s) => s.includes(block.body))) {
          mismatched.push(`${repoPath(path)}:${block.line}`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(MIN_CHECKED);
    expect(mismatched).toEqual([]);
  });

  test("every docs file with ts blocks has a source", () => {
    const unmapped = Object.entries(docs)
      .filter(
        ([path, text]) =>
          tsBlocks(text).length > 0 && sourceFor(path) === undefined,
      )
      .map(([path]) => repoPath(path));
    expect(unmapped).toEqual([]);
  });

  test("condensed markers", () => {
    let total = 0;
    const misplaced: string[] = [];
    for (const [path, text] of Object.entries(docs)) {
      const lines = text.split("\n");
      lines.forEach((l, i) => {
        if (l !== CONDENSED) return;
        total++;
        if (lines[i + 1] !== "```ts") {
          misplaced.push(`${repoPath(path)}:${i + 1}`);
        }
      });
    }
    expect(misplaced).toEqual([]);
    expect(total).toBe(CONDENSED_TOTAL);
  });

  test("samples show onEvent's { event } wrapper", () => {
    // Convex refuses a union as a function's top-level args, so the hook
    // receives `{ event }`; a sample destructuring the event itself is wrong.
    const offenders: string[] = [];
    for (const [path, text] of Object.entries(docs)) {
      for (const block of tsBlocks(text)) {
        if (!block.body.includes("args: onEventArgs")) continue;
        if (!/\{ event \}/.test(block.body)) {
          offenders.push(`${repoPath(path)}:${block.line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a README that wires onEvent also shows the handler and its { event } wrapper", () => {
    const readme = tsBlocks(docs["../../README.md"] ?? "");
    const wires = readme.some((b) => /^\s*onEvent: /m.test(b.body));
    const shows = readme.some(
      (b) => b.body.includes("args: onEventArgs") && /\{ event \}/.test(b.body),
    );
    expect(wires).toBe(true);
    expect(shows).toBe(true);
  });
});
