export { refusalOf, writable, type Refusal } from "../access.js";

export interface Upgrade {
  readonly protocols?: readonly string[];
  readonly headers?: { readonly [name: string]: string };
}

export interface Credential {
  readonly name: string;
  upgrade(): Upgrade | Promise<Upgrade>;
}

export type TokenSource = string | (() => string | Promise<string>);

export function edgeSession(): Credential {
  return { name: "edge-session", upgrade: () => ({}) };
}

export interface SessionProbeOptions {
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly shareMs?: number;
}

export function sessionProbe(url: string | URL | (() => string | URL), o: SessionProbeOptions = {}): () => Promise<boolean> {
  let asking: Promise<boolean> | undefined;
  let answer: { refused: boolean; at: number } | undefined;
  const ask = async (): Promise<boolean> => {
    const get = o.fetch ?? ((u: string, init: RequestInit) => globalThis.fetch(u, init));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), o.timeoutMs ?? 10_000);
    try {
      const r = await get(String(typeof url === "function" ? url() : url), { method: "GET", credentials: "include", redirect: "manual", cache: "no-store", signal: abort.signal });
      return r.type === "opaqueredirect" || r.status === 401 || r.status === 403;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
  return () => {
    if (answer && Date.now() - answer.at < (o.shareMs ?? 5_000)) return Promise.resolve(answer.refused);
    asking ??= ask().then((refused) => {
      answer = { refused, at: Date.now() };
      asking = undefined;
      return refused;
    });
    return asking;
  };
}

export function bearer(token: TokenSource): Credential {
  return {
    name: "bearer",
    upgrade: async () => {
      const t = typeof token === "string" ? token : await token();
      return { headers: { Authorization: `Bearer ${t}` } };
    },
  };
}

export function apiKey(key: TokenSource): Credential {
  return { ...bearer(key), name: "api-key" };
}

export function endpointUrl(path = "/rpc", base?: string | URL): URL {
  const from = base ?? (typeof location !== "undefined" ? location.href : undefined);
  if (from === undefined) throw new Error("endpointUrl: no base URL outside a browser");
  const u = new URL(path, from);
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  return u;
}

export function bridgeEndpoint(href?: string): URL {
  const page = new URL(href ?? (typeof location !== "undefined" ? location.href : ""));
  const token = new URLSearchParams(page.hash.slice(1)).get("token");
  if (!token) throw new Error("bridgeEndpoint: the page URL has no #token=; open the URL the bridge printed");
  const endpoint = endpointUrl("/rpc", page);
  endpoint.searchParams.set("token", token);
  return endpoint;
}
