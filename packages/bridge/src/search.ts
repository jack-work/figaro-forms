export const searchLimitDefault = 20;
export const searchLimitMax = 50;
export const searchQueryMax = 64;
export const searchListingMs = 5_000;

export const searchRowFields = ["id", "short", "handle", "node", "name", "mantra", "roles", "state", "kind", "last_active", "created_at", "retired_at", "parent", "message_count"] as const;

export interface Search {
  readonly terms: readonly string[];
  readonly limit: number;
  readonly before?: { readonly millis: number; readonly id: string };
  readonly global: boolean;
}

type Row = Readonly<Record<string, unknown>>;

interface Entry {
  readonly row: Row;
  readonly ids: readonly string[];
  readonly words: string;
  readonly form: boolean;
  readonly millis: number;
  readonly id: string;
}

export interface Listing {
  readonly entries: readonly Entry[];
  readonly rows: number;
  readonly refused?: number;
  readonly refused_why?: string;
}

const searchFields = new Set(["query", "limit", "before", "global"]);

export function searchOf(params: unknown): Search | string {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return "params must be an object";
  const p = params as Record<string, unknown>;
  for (const k of Object.keys(p)) if (!searchFields.has(k)) return `a search may not carry ${k}; it takes query, limit, before and global`;
  if (typeof p.query !== "string") return "query must be a string";
  const query = p.query.trim();
  if (query === "") return "query is empty";
  if (query.length > searchQueryMax) return `query is over ${searchQueryMax} characters (${query.length})`;
  let limit = searchLimitDefault;
  if (p.limit !== undefined) {
    if (typeof p.limit !== "number" || !Number.isInteger(p.limit) || p.limit < 1) return "limit must be a positive integer";
    if (p.limit > searchLimitMax) return `limit is over ${searchLimitMax} (${p.limit})`;
    limit = p.limit;
  }
  let before: Search["before"];
  if (p.before !== undefined) {
    const m = typeof p.before === "string" ? /^(\d{1,16}):(@?[A-Za-z0-9_-]{1,64})$/.exec(p.before) : null;
    if (!m) return "before must be a cursor <millis>:<id> from next_before";
    before = { millis: Number(m[1]), id: m[2] as string };
  }
  if (p.global !== undefined && typeof p.global !== "boolean") return "global must be a boolean";
  const terms = [...new Set(query.toLowerCase().split(/\s+/).map(bare))].filter((t) => t !== "");
  if (terms.length === 0) return "query has no term but @";
  return { terms, limit, global: p.global === true, ...(before ? { before } : {}) };
}

const bare = (s: string): string => (s.startsWith("@") ? s.slice(1) : s);
const text = (v: unknown): string => (typeof v === "string" ? bare(v.toLowerCase()) : "");

export function prepareListing(reply: { readonly figaros: readonly unknown[]; readonly refused?: unknown; readonly refused_why?: unknown }): Listing {
  const entries: Entry[] = [];
  for (const r of reply.figaros) {
    if (typeof r !== "object" || r === null || Array.isArray(r)) continue;
    const row = r as Row;
    if (typeof row.id !== "string" || row.reaped_at || row.state === "anchor") continue;
    const words = [row.handle, row.mantra, row.name, ...(Array.isArray(row.roles) ? row.roles : [])].map(text);
    entries.push({
      row,
      ids: [text(row.id), text(row.short)],
      words: words.join("\n"),
      form: row.kind === "form" || (row.kind === undefined && row.state === "form"),
      millis: typeof row.last_active === "number" ? row.last_active : 0,
      id: row.id,
    });
  }
  entries.sort(order);
  return {
    entries,
    rows: reply.figaros.length,
    ...(typeof reply.refused === "number" && reply.refused > 0 ? { refused: reply.refused } : {}),
    ...(typeof reply.refused_why === "string" && reply.refused_why !== "" ? { refused_why: reply.refused_why } : {}),
  };
}

function order(a: { millis: number; id: string }, b: { millis: number; id: string }): number {
  if (a.millis !== b.millis) return b.millis - a.millis;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const hits = (e: Entry, t: string): boolean => e.ids.some((i) => i.startsWith(t)) || e.words.includes(t);

function project(row: Row): Row {
  const out: Record<string, unknown> = {};
  for (const k of searchRowFields) if (row[k] !== undefined) out[k] = row[k];
  return out;
}

export function searchRows(listing: Listing, s: Search): { figaros: Row[]; next_before?: string } {
  const after = s.before ? { millis: s.before.millis, id: s.before.id } : undefined;
  const page: Entry[] = [];
  let more = false;
  for (const e of listing.entries) {
    if (e.form && !s.global) continue;
    if (after && order(e, after) <= 0) continue;
    if (!s.terms.every((t) => hits(e, t))) continue;
    if (page.length === s.limit) {
      more = true;
      break;
    }
    page.push(e);
  }
  const figaros = page.map((e) => project(e.row));
  const last = page[page.length - 1];
  return more && last ? { figaros, next_before: `${last.millis}:${last.id}` } : { figaros };
}

export class HeldListings {
  private readonly held = new Map<boolean, { rows: Promise<Listing>; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly fetch: (global: boolean) => Promise<Listing>,
    private readonly ms: number = searchListingMs,
  ) {}

  get(global: boolean): Promise<Listing> {
    const held = this.held.get(global);
    if (held) return held.rows;
    const rows = this.fetch(global);
    const timer = setTimeout(() => this.drop(global, rows), this.ms);
    timer.unref?.();
    this.held.set(global, { rows, timer });
    rows.catch(() => this.drop(global, rows));
    return rows;
  }

  get size(): number {
    return this.held.size;
  }

  clear(): void {
    for (const h of this.held.values()) clearTimeout(h.timer);
    this.held.clear();
  }

  private drop(global: boolean, rows: Promise<Listing>): void {
    const held = this.held.get(global);
    if (held?.rows !== rows) return;
    clearTimeout(held.timer);
    this.held.delete(global);
  }
}
