/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import { describe, expect, test } from "vitest";
import {
  type Capabilities,
  Fleet,
  type FleetOptions,
  type ProviderName,
} from "../../src/client/index.js";
import { components } from "./_generated/api";

/**
 * The docs site's own gates (it is cloned from convex-objects' site, and its
 * checks accept less than GitHub's renderer does), plus the providers page's
 * capability matrix, which must equal what the adapters declare.
 */

const raw = (glob: Record<string, unknown>) => glob as Record<string, string>;

const pages = raw(
  import.meta.glob(["../../README.md", "../../docs/**/*.md"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
const changelog = Object.values(
  raw(
    import.meta.glob("../../CHANGELOG.md", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ),
)[0];

const repoPath = (path: string) => path.replace(/^(\.\.\/)+/, "");
const docsPages = Object.entries(pages).filter(([path]) =>
  repoPath(path).startsWith("docs/"),
);

/** The text outside code fences. */
const prose = (markdown: string) => markdown.replace(/^```[\s\S]*?^```$/gm, "");

/** GitHub's heading slug: lower-case, anything but letters, digits, `-` and `_` dropped, spaces to `-`. */
function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9_\- ]/g, "")
    .replace(/ /g, "-");
}

/** Every heading outside code fences: its level, its text and its line. */
function headings(markdown: string) {
  const found: { level: number; text: string }[] = [];
  for (const m of prose(markdown).matchAll(/^(#{1,6}) +(.+?) *#*$/gm)) {
    found.push({ level: (m[1] as string).length, text: m[2] as string });
  }
  return found;
}

/** The slugs a link may target: every heading but the page's `# title`. */
function targets(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const seen = new Map<string, number>();
  headings(markdown).forEach((h, i) => {
    const base = slug(h.text);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    if (i === 0 && h.level === 1) return;
    slugs.add(n === 0 ? base : `${base}-${n}`);
  });
  return slugs;
}

/** Resolve `target` against the directory of `from` (both `../../`-rooted glob keys). */
function resolveLink(from: string, target: string): string {
  const parts = from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** The lines after `**Parameters:**` or `**Fields:**` that are its bullets, nested ones included. */
function parameterBullets(markdown: string): string[] {
  const bullets: string[] = [];
  const lines = prose(markdown).split("\n");
  lines.forEach((line, i) => {
    if (!/^\*\*(?:Parameters|Fields):\*\*/.test(line)) return;
    for (const next of lines.slice(i + 1)) {
      if (/^\s*- /.test(next)) bullets.push(next.trim());
      else if (next.trim() !== "") break;
    }
  });
  return bullets;
}

/** The forms the site accepts for one parameter bullet. */
const BULLET =
  /^- `[A-Za-z_$][\w$.]*` \((.+?)\)(?:, (?:required|optional|default `[^`]+`|required inside the object|required by the signature))?(?:\.(?: .*)?|:)$/;

/** The deepest parenthesis nesting in `text`, the bullet's own `(type)` counting as one. */
function depth(text: string): number {
  let d = 0;
  let max = 0;
  for (const c of text) {
    if (c === "(") max = Math.max(max, ++d);
    if (c === ")") d--;
  }
  return max;
}

/** The `(type)` of a parameter bullet: from the first ` (` to its matching `)`. */
function typePart(bullet: string): string {
  const start = bullet.indexOf(" (");
  let d = 0;
  for (let i = start + 1; i < bullet.length; i++) {
    if (bullet[i] === "(") d++;
    if (bullet[i] === ")" && --d === 0) return bullet.slice(start + 1, i + 1);
  }
  return bullet.slice(start + 1);
}

describe("docs site gates", () => {
  test("every page starts with its # title", () => {
    const untitled = docsPages
      .filter(([, text]) => !text.startsWith("# "))
      .map(([path]) => repoPath(path));
    expect(untitled).toEqual([]);
  });

  test("every page's first paragraph is prose", () => {
    const bad: string[] = [];
    for (const [path, text] of docsPages) {
      const lines = text.split("\n").slice(1);
      const first = lines.find((l) => l.trim() !== "") ?? "";
      if (/^(\s*[-*+] |\s*\d+\. |\||```|#|<|>)/.test(first)) {
        bad.push(`${repoPath(path)}: ${first.slice(0, 40)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  test("an entry heading is a single code span, and no two headings on a page share a slug", () => {
    const bad: string[] = [];
    for (const [path, text] of docsPages) {
      const seen = new Set<string>();
      for (const h of headings(text)) {
        if (h.text.includes("`") && !/^`[^`]+`$/.test(h.text)) {
          bad.push(`${repoPath(path)}: heading "${h.text}"`);
        }
        const s = slug(h.text);
        if (seen.has(s)) bad.push(`${repoPath(path)}: slug "${s}" repeats`);
        seen.add(s);
      }
    }
    expect(bad).toEqual([]);
  });

  test("every parameter bullet names one field in an accepted form", () => {
    let checked = 0;
    const bad: string[] = [];
    for (const [path, text] of docsPages) {
      for (const bullet of parameterBullets(text)) {
        checked++;
        if (!BULLET.test(bullet)) {
          bad.push(`${repoPath(path)}: ${bullet.slice(0, 80)}`);
        } else if (depth(typePart(bullet)) > 2) {
          bad.push(`${repoPath(path)}: nested type in ${bullet.slice(0, 80)}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });

  test("every relative link names an existing page, and an anchor an entry, never a title", () => {
    let checked = 0;
    const broken: string[] = [];
    const slugsByPage = new Map(
      Object.entries(pages).map(([path, text]) => [path, targets(text)]),
    );
    for (const [path, text] of Object.entries(pages)) {
      const linkText = prose(text).replace(/`[^`\n]*`/g, "``");
      for (const m of linkText.matchAll(/\]\(([^)\s]*)\)/g)) {
        const href = m[1] as string;
        if (/^[a-z]+:/.test(href)) continue;
        const [target = "", anchor] = href.split("#");
        if (target !== "" && !target.endsWith(".md")) continue;
        checked++;
        const page = target === "" ? path : resolveLink(path, target);
        const slugs = slugsByPage.get(page);
        if (slugs === undefined) {
          broken.push(`${repoPath(path)}: no page ${target}`);
        } else if (anchor !== undefined && !slugs.has(anchor)) {
          broken.push(`${repoPath(path)}: no entry #${anchor} in ${href}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  });

  test("docs/README.md lists every page once, top-level pages before the sections after Get started", () => {
    const index = pages["../../docs/README.md"] as string;
    const listed = [...prose(index).matchAll(/\]\(([\w./-]+\.md)\)/g)].map(
      (m) => m[1] as string,
    );
    const all = docsPages
      .map(([path]) => repoPath(path).slice("docs/".length))
      .filter((p) => p !== "README.md" && !p.startsWith("brand/"));
    expect([...listed].sort()).toEqual([...all].sort());
    expect(new Set(listed).size).toBe(listed.length);
    const firstSection = listed.findIndex(
      (p) => p.includes("/") && !p.startsWith("get-started/"),
    );
    const lastTopLevel = listed.reduce(
      (last, p, i) => (p.includes("/") ? last : i),
      -1,
    );
    expect(firstSection).toBeGreaterThan(lastTopLevel);
  });

  test("CHANGELOG.md starts with # Changelog", () => {
    expect(changelog?.startsWith("# Changelog\n")).toBe(true);
  });
});

/** A fleet only for its `capabilities`, which read no database. */
const probe = new Fleet(components.fleet, {
  fleetId: "",
  accounts: [],
  credentials: {
    query: makeFunctionReference<"query">("fleet:credentials") as never,
  },
  bootUrlBase: "https://example.convex.site/fleet/booted",
} satisfies FleetOptions);

const PROVIDERS: ProviderName[] = [
  "hetzner",
  "aws",
  "vultr",
  "linode",
  "digitalocean",
  "gcp",
];

/**
 * Each adapter's status: supported once its live test passed, experimental
 * until then (GCP, until its live test).
 */
const EXPECTED_STATUS: Record<ProviderName, "supported" | "experimental"> = {
  hetzner: "supported",
  aws: "supported",
  vultr: "supported",
  linode: "supported",
  digitalocean: "supported",
  gcp: "experimental",
};

/** How a line names each adapter, for the status checks. */
const NAMED: Record<ProviderName, RegExp> = {
  hetzner: /\bhetzner\b/i,
  aws: /\b(aws|amazon)\b/i,
  vultr: /\bvultr\b/i,
  linode: /\b(linode|akamai)\b/i,
  digitalocean: /\bdigitalocean\b/i,
  gcp: /\b(gcp|google)\b/i,
};

/** Every leaf of a declaration, by dotted path, in declaration order. */
function leaves(c: unknown, prefix = ""): [string, unknown][] {
  if (typeof c !== "object" || c === null) return [[prefix, c]];
  return Object.entries(c).flatMap(([k, v]) =>
    leaves(v, prefix === "" ? k : `${prefix}.${k}`),
  );
}

/** A cell as the matrix writes it: `yes`/`no`, a value in backticks, or a number. */
function cell(caps: Capabilities, path: string): string {
  let at: unknown = caps;
  for (const key of path.split(".")) {
    if (at === false) return "no";
    at = (at as Record<string, unknown>)[key];
  }
  if (at === true) return "yes";
  if (at === false || at === undefined) return "no";
  if (typeof at === "number") return String(at);
  return `\`${String(at)}\``;
}

describe("the providers page", () => {
  test("the capability matrix equals the adapters' declarations", () => {
    const declared = PROVIDERS.map((p) => probe.capabilities(p));
    const paths: string[] = [];
    for (const caps of declared) {
      for (const [path] of leaves(caps)) {
        if (!paths.includes(path)) paths.push(path);
      }
    }
    const expected = [
      ["Capability", ...PROVIDERS.map((p) => `\`${p}\``)],
      ...paths.map((path) => [
        `\`${path}\``,
        ...declared.map((caps) => cell(caps, path)),
      ]),
    ];

    const page = pages["../../docs/providers/README.md"] ?? "";
    const rows = page
      .split("\n")
      .filter((l) => l.startsWith("| "))
      .map((l) =>
        l
          .slice(1, -1)
          .split("|")
          .map((c) => c.trim()),
      );
    const start = rows.findIndex((r) => r[0] === "Capability");
    expect(start).toBeGreaterThan(-1);
    const table = rows
      .slice(start)
      .filter((r) => !/^-+$/.test(r[0] ?? ""))
      .slice(0, expected.length);
    expect(table).toEqual(expected);
  });
});

/** The marks a per-provider capability table may give a row. */
const MARKS = ["proven live", "unit-tested only", "not enabled"];

/** Each provider's name in the headings of its per-provider tables. */
const NAMES: Record<ProviderName, string> = {
  hetzner: "Hetzner",
  aws: "AWS",
  vultr: "Vultr",
  linode: "Linode",
  digitalocean: "DigitalOcean",
  gcp: "GCP",
};

/** A table line's cells, trimmed. */
const cells = (line: string) =>
  line
    .slice(1, -1)
    .split("|")
    .map((c) => c.trim());

/**
 * The first table under the heading `heading` (or one starting with
 * `heading` and a space), before the next heading: its header row, then its
 * body rows (the separator dropped).
 */
function tableUnder(markdown: string, heading: string) {
  const lines = prose(markdown).split("\n");
  const at = lines.findIndex((l) => {
    const text = l.match(/^#{2,6} +(.+?) *$/)?.[1];
    return text === heading || text?.startsWith(`${heading} `) === true;
  });
  const found: string[][] = [];
  for (const line of at < 0 ? [] : lines.slice(at + 1)) {
    if (/^#{1,6} /.test(line)) break;
    if (line.startsWith("| ")) found.push(cells(line));
    else if (found.length > 0) break;
  }
  return { header: found[0] ?? [], body: found.slice(2) };
}

/** A row naming a declared capability: its first cell is one code span. */
const capabilityPath = (row: string[]) =>
  row[0]?.match(/^`([\w.]+)`$/)?.[1] ?? null;

/** The providers whose live test recorded a capacity refusal. */
const CAPACITY_RECORDED: ProviderName[] = ["vultr", "linode", "digitalocean"];

/** The providers whose live test recorded a quota refusal. */
const QUOTA_RECORDED: ProviderName[] = ["gcp"];

/** The per-provider tables: on each page, the heading before each provider's table, and the columns. */
const TABLE_PAGES = [
  {
    page: "../../docs/providers/README.md",
    heading: (p: ProviderName) => NAMES[p],
    header: ["Capability", "Declared", "Status"],
  },
  {
    page: "../../docs/verified-live.md",
    heading: (p: ProviderName) => `${NAMES[p]} results`,
    header: ["Capability", "Declared", "Status", "Evidence"],
  },
];

describe("the per-provider capability tables", () => {
  for (const { page, heading, header } of TABLE_PAGES) {
    for (const provider of PROVIDERS) {
      test(`${repoPath(page)}: ${provider} has one row per declared capability`, () => {
        const caps = probe.capabilities(provider);
        const { header: got, body } = tableUnder(
          pages[page] ?? "",
          heading(provider),
        );
        expect(got).toEqual(header);
        const declared = body.filter((r) => capabilityPath(r) !== null);
        expect(declared.map(capabilityPath)).toEqual(
          leaves(caps).map(([path]) => path),
        );
        for (const row of declared) {
          expect(row[1], row[0]).toBe(cell(caps, capabilityPath(row) ?? ""));
        }
        for (const row of body) {
          expect(MARKS, `${row[0]}: ${row[2]}`).toContain(row[2]);
          if (capabilityPath(row) === null) expect(row[1], row[0]).toBe("");
        }
      });

      test(`${repoPath(page)}: ${provider}'s failover rows match its flags`, () => {
        const { failover } = probe.capabilities(provider);
        const { body } = tableUnder(pages[page] ?? "", heading(provider));
        const flag = (path: string) =>
          body.find((r) => capabilityPath(r) === path)?.[1];
        expect(flag("failover.capacity")).toBe(
          failover.capacity ? "yes" : "no",
        );
        expect(flag("failover.quota")).toBe(failover.quota ? "yes" : "no");
      });

      // A matcher proven live is a refusal recorded and classed; the hop to
      // a region's next candidate never ran live on any provider.
      test(`${repoPath(page)}: ${provider}'s failover and its matchers are marked apart`, () => {
        const { body } = tableUnder(pages[page] ?? "", heading(provider));
        const mark = (name: string) =>
          body.find((r) => r[0] === name || capabilityPath(r) === name)?.[2];
        expect(mark("failover.capacity")).toBe("unit-tested only");
        expect(mark("failover.quota")).toBe("unit-tested only");
        expect(mark("The capacity matcher")).toBe(
          CAPACITY_RECORDED.includes(provider)
            ? "proven live"
            : "unit-tested only",
        );
        expect(mark("The quota matcher")).toBe(
          QUOTA_RECORDED.includes(provider)
            ? "proven live"
            : "unit-tested only",
        );
      });
    }
  }

  test("both pages give every provider the same rows and marks", () => {
    for (const provider of PROVIDERS) {
      const [short, long] = TABLE_PAGES.map(
        ({ page, heading }) =>
          tableUnder(pages[page] ?? "", heading(provider)).body,
      );
      expect(short).toEqual(long?.map((r) => r.slice(0, 3)));
    }
  });
});

/** A mention of an adapter: a provider's name, "adapter(s)", "all five" or "all six". */
const ADAPTER =
  /\b(hetzner|aws|vultr|linode|digitalocean|gcp|google|adapters?|all five|all six)\b/i;

/**
 * A sentence stating an adapter's status in plain prose: it names an
 * adapter, then a verb, then the status word ("AWS stays experimental.").
 * "Vultr's experimental IPv6 plans are not used." is no status claim.
 */
const PROSE_STATUS = new RegExp(
  `${ADAPTER.source}[^.]*?\\b(is|are|stays?|remains?|was|were|becomes?|marked|now)\\b[^.]*?\\b(experimental|supported)\\b`,
  "i",
);

/**
 * What a page says about an adapter's status:
 * - every line of a `## Status` section (the status table and what
 *   follows it), a line starting `Status:`, and a line saying "supported";
 * - a heading naming an adapter;
 * - each sentence elsewhere that states an adapter's status in prose.
 * The word "experimental" may appear anywhere else in its ordinary sense,
 * a heading about something else included.
 */
function statusLines(markdown: string): string[] {
  const found: string[] = [];
  let inStatus = false;
  for (const line of prose(markdown).split("\n")) {
    if (/^#{1,6} /.test(line)) {
      inStatus = /^## +Status *$/.test(line);
      if (ADAPTER.test(line)) found.push(line);
      continue;
    }
    if (line.trim() === "") continue;
    if (inStatus || /^Status:/.test(line) || /\bsupported\b/i.test(line)) {
      found.push(line);
      continue;
    }
    for (const sentence of line.split(/(?<=\.)\s+/)) {
      if (PROSE_STATUS.test(sentence)) found.push(sentence);
    }
  }
  return found;
}

/** Words naming every adapter, or adapters in general, rather than one. */
const EVERY_ADAPTER = /\b(all (five|six)|every adapter|adapters)\b/i;

/**
 * Whether a line names only experimental adapters: one of `experimental`,
 * no other adapter, and no adapters in general.
 */
function experimentalOnly(line: string, experimental: ProviderName[]) {
  return (
    experimental.some((p) => NAMED[p].test(line)) &&
    !PROVIDERS.some((p) => !experimental.includes(p) && NAMED[p].test(line)) &&
    !EVERY_ADAPTER.test(line)
  );
}

describe("adapter status", () => {
  test("only a line naming experimental adapters alone may call one experimental", () => {
    const ok = [
      "The GCP adapter (Google Compute Engine) is experimental until its live test passes.",
      "| `gcp` | Google Compute Engine | experimental | a key |",
    ];
    const refused = [
      "All six adapters are experimental, GCP included.",
      "Every adapter is experimental (GCP too).",
      "GCP and Amazon EC2 are experimental.",
      "GCP and Akamai's adapters stay experimental.",
      "Vultr is experimental.",
    ];
    for (const line of ok)
      expect(experimentalOnly(line, ["gcp"]), line).toBe(true);
    for (const line of refused) {
      expect(experimentalOnly(line, ["gcp"]), line).toBe(false);
    }
  });

  const STATUS =
    "supported, with the capabilities proven live listed per provider";

  test("the providers page's status table gives each adapter its status", () => {
    const page = pages["../../docs/providers/README.md"] ?? "";
    const rows = page
      .split("\n")
      .filter((l) => l.startsWith("| `"))
      .map(cells)
      .filter(
        (r) => PROVIDERS.some((p) => r[0] === `\`${p}\``) && r.length === 4,
      );
    expect(rows.map((r) => r[0])).toEqual(PROVIDERS.map((p) => `\`${p}\``));
    expect(rows.map((r) => r[2])).toEqual(
      PROVIDERS.map((p) => EXPECTED_STATUS[p]),
    );
  });

  test("the README, the providers page, Verified live and the changelog state it", () => {
    const texts = {
      "README.md": pages["../../README.md"],
      "docs/providers/README.md": pages["../../docs/providers/README.md"],
      "docs/verified-live.md": pages["../../docs/verified-live.md"],
      "CHANGELOG.md": changelog,
    };
    const missing = Object.entries(texts)
      .filter(([, text]) => !(text ?? "").toLowerCase().includes(STATUS))
      .map(([name]) => name);
    expect(missing).toEqual([]);
  });

  test("only status lines are checked for the word", () => {
    const page = [
      "# A page",
      "",
      "Bun's experimental test runner is not used.",
      "",
      "Status: experimental.",
      "",
      "## Status",
      "",
      "| `vultr` | Vultr | experimental | a personal API key |",
      "",
      "- **Vultr: experimental.** Unproven.",
      "",
      "## Next",
      "",
      "An experimental flag, in passing.",
      "All five are supported, but one is experimental.",
      "",
      "#### Vultr results (experimental)",
      "",
      "## Experimental flags",
      "",
      "Vultr's experimental IPv6 plans are not used. AWS stays experimental.",
      "The DigitalOcean adapter is now **experimental** in this release.",
    ].join("\n");
    expect(statusLines(page).filter((l) => /experimental/i.test(l))).toEqual([
      "Status: experimental.",
      "| `vultr` | Vultr | experimental | a personal API key |",
      "- **Vultr: experimental.** Unproven.",
      "All five are supported, but one is experimental.",
      "#### Vultr results (experimental)",
      "AWS stays experimental.",
      "The DigitalOcean adapter is now **experimental** in this release.",
    ]);
  });

  test("no status line or per-provider Status cell calls a supported adapter experimental", () => {
    // A line naming an experimental adapter, and no supported one, may say
    // "experimental" (GCP until its live test).
    const experimental = PROVIDERS.filter(
      (p) => EXPECTED_STATUS[p] === "experimental",
    );
    const supported = PROVIDERS.filter(
      (p) => EXPECTED_STATUS[p] === "supported",
    );
    const allowed = (line: string) => experimentalOnly(line, experimental);
    const texts: [string, string][] = [
      ["README.md", pages["../../README.md"] ?? ""],
      ["CHANGELOG.md", changelog ?? ""],
      ...docsPages.map(([path, text]): [string, string] => [
        repoPath(path),
        text,
      ]),
    ];
    const found = texts.flatMap(([path, text]) =>
      statusLines(text)
        .filter((l) => /experimental/i.test(l) && !allowed(l))
        .map((l) => `${path}: ${l}`),
    );
    for (const { page, heading } of TABLE_PAGES) {
      for (const provider of supported) {
        const { body } = tableUnder(pages[page] ?? "", heading(provider));
        for (const row of body) {
          if (/experimental/i.test(row[2] ?? "")) {
            found.push(`${repoPath(page)}: ${provider}: ${row[0]}`);
          }
        }
      }
    }
    expect(found).toEqual([]);
  });
});
