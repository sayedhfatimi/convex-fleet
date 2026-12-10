/**
 * Source CIDRs for firewall rules: parsed strictly, and reduced to their
 * network address (`192.0.2.5/24` is `192.0.2.0/24`), so the rule sent is
 * the rule Vultr keeps and a later `update` compares like with like.
 */

export type Network = { type: "v4" | "v6"; subnet: string; size: number };

function v4Bytes(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** The 16-bit groups of one side of `::`; a dotted IPv4 tail only where `v4Tail`. */
function words(part: string, v4Tail: boolean): number[] | null {
  if (part === "") return [];
  const items = part.split(":");
  const out: number[] = [];
  for (const [i, item] of items.entries()) {
    if (v4Tail && i === items.length - 1 && item.includes(".")) {
      const b = v4Bytes(item);
      if (b === null) return null;
      out.push(
        ((b[0] ?? 0) << 8) | (b[1] ?? 0),
        ((b[2] ?? 0) << 8) | (b[3] ?? 0),
      );
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(item)) return null;
    out.push(Number.parseInt(item, 16));
  }
  return out;
}

function v6Bytes(text: string): number[] | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const [head = "", tail] = halves;
  const h = words(head, tail === undefined);
  if (h === null) return null;
  let all: number[];
  if (tail === undefined) {
    if (h.length !== 8) return null;
    all = h;
  } else {
    const t = words(tail, true);
    if (t === null || h.length + t.length > 7) return null;
    all = [...h, ...new Array<number>(8 - h.length - t.length).fill(0), ...t];
  }
  return all.flatMap((w) => [w >> 8, w & 0xff]);
}

/** RFC 5952 text: lower case, no leading zeros, the first longest zero run (≥2) as `::`. */
function formatV6(bytes: number[]): string {
  const w: number[] = [];
  for (let i = 0; i < 16; i += 2)
    w.push(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0));
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (w[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && w[j] === 0) j++;
    if (j - i > bestLen) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = (ws: number[]) => ws.map((x) => x.toString(16)).join(":");
  if (best < 0) return hex(w);
  return `${hex(w.slice(0, best))}::${hex(w.slice(best + bestLen))}`;
}

/** `source` as its network, or `null` when it is not an IPv4 or IPv6 CIDR. */
export function networkOf(source: string): Network | null {
  const [address = "", size, ...rest] = source.split("/");
  if (rest.length > 0) return null;
  const v4 = v4Bytes(address);
  const bytes = v4 ?? (address.includes(":") ? v6Bytes(address) : null);
  if (bytes === null) return null;
  const max = bytes.length * 8;
  if (size !== undefined && !/^\d{1,3}$/.test(size)) return null;
  const bits = size === undefined ? max : Number(size);
  if (bits > max) return null;
  const masked = bytes.map((b, i) => {
    const keep = Math.min(8, Math.max(0, bits - 8 * i));
    return b & ((0xff << (8 - keep)) & 0xff);
  });
  return v4
    ? { type: "v4", subnet: masked.join("."), size: bits }
    : { type: "v6", subnet: formatV6(masked), size: bits };
}
