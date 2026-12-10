// Ported from convex-objects 0.1.2 (src/shared/xml.ts), same author, Apache-2.0;
// extended with depth-aware readers (`xmlChild`, `xmlItems`) for nested item sets.

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return NAMED[body] ?? whole;
  });
}

/**
 * A reader for provider XML replies (no namespaces resolved, attributes
 * ignored); not general XML. `xmlBlocks`, `xmlText` and `xmlTexts` match a
 * tag anywhere and allow no nesting of a tag inside itself; `xmlChild` and
 * `xmlItems` below count depth.
 */

/** Inner text of every `<tag>…</tag>` in `xml`, undecoded, in order. */
export function xmlBlocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  const open = new RegExp(`<${tag}(?:\\s[^>]*?)?(?<!/)>`, "g");
  const close = `</${tag}>`;
  for (let m = open.exec(xml); m !== null; m = open.exec(xml)) {
    const start = m.index + m[0].length;
    const end = xml.indexOf(close, start);
    if (end === -1) break;
    out.push(xml.slice(start, end));
    open.lastIndex = end + close.length;
  }
  return out;
}

/** Entity-decoded text of the first `<tag>` in `xml`, or `undefined` when absent. */
export function xmlText(xml: string, tag: string): string | undefined {
  const [first] = xmlBlocks(xml, tag);
  return first === undefined ? undefined : textOf(first);
}

/** Entity-decoded text of every `<tag>` in `xml`, in order (repeated tags, as in CORS rules). */
export function xmlTexts(xml: string, tag: string): string[] {
  return xmlBlocks(xml, tag).map(textOf);
}

function textOf(block: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/.exec(block);
  return cdata ? (cdata[1] ?? "") : decodeEntities(block);
}

// ---------------------------------------------------------------------------
// Depth-aware readers, for replies that nest a tag inside itself (`<item>`
// sets inside `<item>`s) and reuse child names at several depths (`<code>`
// in two sibling blocks). They assume no element order.
// ---------------------------------------------------------------------------

type Element = { name: string; depth: number; start: number; end: number };

/**
 * Comments, CDATA, processing instructions and declarations are skipped;
 * otherwise an open tag, a close tag or a self-closing tag.
 */
const TAG =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![A-Za-z][^>]*>|<(\/?)([A-Za-z_][\w.:-]*)(?:\s[^>]*?)?(\/?)>/g;

/**
 * Every element of `xml` (a fragment: its top-level elements are depth 0)
 * no deeper than `maxDepth`, with its inner range. Elements of one depth
 * come out in document order. A close tag with no open tag is ignored; an
 * open tag never closed is dropped.
 */
function elements(xml: string, maxDepth: number): Element[] {
  const out: Element[] = [];
  const stack: { name: string; start: number }[] = [];
  const re = new RegExp(TAG.source, "g");
  for (let m = re.exec(xml); m !== null; m = re.exec(xml)) {
    const name = m[2];
    if (name === undefined) continue;
    if (m[1] === "/") {
      let i = stack.length - 1;
      while (i >= 0 && stack[i]?.name !== name) i--;
      if (i < 0) continue;
      const open = stack[i] as { name: string; start: number };
      stack.length = i;
      if (i <= maxDepth) {
        out.push({ name, depth: i, start: open.start, end: m.index });
      }
    } else if (m[3] === "/") {
      const at = m.index + m[0].length;
      if (stack.length <= maxDepth) {
        out.push({ name, depth: stack.length, start: at, end: at });
      }
    } else {
      stack.push({ name, start: m.index + m[0].length });
    }
  }
  return out;
}

/**
 * The inner XML of the first direct child `<tag>` of `xml` (a fragment, such
 * as an element's inner XML), undecoded; `""` for `<tag/>`; `undefined` when
 * absent. Deeper elements of the same name are never read.
 */
export function xmlChild(xml: string, tag: string): string | undefined {
  const child = elements(xml, 0).find((e) => e.name === tag);
  return child === undefined ? undefined : xml.slice(child.start, child.end);
}

/** Entity-decoded text of the first direct child `<tag>` of `xml`, or `undefined`. */
export function xmlChildText(xml: string, tag: string): string | undefined {
  const inner = xmlChild(xml, tag);
  return inner === undefined ? undefined : textOf(inner);
}

/**
 * The inner XML of each direct `<item>` of the shallowest `<setTag>` in
 * `xml`, in order; `[]` when the set is absent or empty. An `<item>` nested
 * in an `<item>` stays inside its own. The shallowest set wins, so an
 * element's own set is read and not one of the same name deeper inside it,
 * wherever each sits in the text.
 */
export function xmlItems(xml: string, setTag: string): string[] {
  let set: Element | undefined;
  for (const e of elements(xml, Number.POSITIVE_INFINITY)) {
    if (e.name === setTag && (set === undefined || e.depth < set.depth)) {
      set = e;
    }
  }
  if (set === undefined) return [];
  const inner = xml.slice(set.start, set.end);
  return elements(inner, 0)
    .filter((e) => e.name === "item")
    .map((e) => inner.slice(e.start, e.end));
}
