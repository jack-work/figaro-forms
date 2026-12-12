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
  return { terms: query.toLowerCase().split(/\s+/), limit, global: p.global === true, ...(before ? { before } : {}) };
}

const bare = (s: string): string => (s.startsWith("@") ? s.slice(1) : s);
const text = (v: unknown): string => (typeof v === "string" ? v.toLowerCase() : "");
const millisOf = (r: Row): number => (typeof r.last_active === "number" ? r.last_active : 0);
const idOf = (r: Row): string => (typeof r.id === "string" ? r.id : "");

function hits(r: Row, term: string): boolean {
  const t = bare(term);
  if (t === "") return false;
  if (bare(text(r.id)).startsWith(t) || bare(text(r.short)).startsWith(t)) return true;
  const words = [r.handle, r.mantra, r.name].map(text).map(bare);
  if (Array.isArray(r.roles)) for (const role of r.roles) words.push(bare(text(role)));
  return words.some((w) => w.includes(t));
}

function listed(r: Row, global: boolean): boolean {
  if (r.reaped_at) return false;
  if (r.state === "anchor") return false;
  const form = r.kind === "form" || (r.kind === undefined && r.state === "form");
  return global || !form;
}

function order(a: Row, b: Row): number {
  const ma = millisOf(a);
  const mb = millisOf(b);
  if (ma !== mb) return mb - ma;
  const ia = idOf(a);
  const ib = idOf(b);
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

function project(row: Row): Row {
  const out: Record<string, unknown> = {};
  for (const k of searchRowFields) if (row[k] !== undefined) out[k] = row[k];
  return out;
}

export function searchRows(rows: readonly unknown[], s: Search): { figaros: Row[]; next_before?: string } {
  let found = rows
    .filter((r): r is Row => typeof r === "object" && r !== null && !Array.isArray(r) && typeof (r as Row).id === "string")
    .filter((r) => listed(r, s.global) && s.terms.every((t) => hits(r, t)))
    .sort(order);
  if (s.before) {
    const cursor = { last_active: s.before.millis, id: s.before.id };
    found = found.filter((r) => order(r, cursor) > 0);
  }
  if (found.length <= s.limit) return { figaros: found.map(project) };
  const page = found.slice(0, s.limit);
  const last = page[page.length - 1] as Row;
  return { figaros: page.map(project), next_before: `${millisOf(last)}:${idOf(last)}` };
}
