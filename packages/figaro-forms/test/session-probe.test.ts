import { describe, expect, it } from "vitest";
import { sessionProbe } from "../src/auth/index.js";

type Answer = { status: number; type?: ResponseType } | Error | "hang";

function fetcher(answer: Answer) {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    seen.push({ url: String(url), init });
    if (answer === "hang") return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve({ status: answer.status, type: answer.type ?? "basic" } as Response);
  };
  return { seen, fetch };
}

describe("sessionProbe asks once whether the session is still good", () => {
  it.each([
    ["a 401", { status: 401 }],
    ["a 403", { status: 403 }],
    ["an opaque redirect to the sign-in host", { status: 0, type: "opaqueredirect" as ResponseType }],
  ])("reads %s as signed out", async (_, answer) => {
    const f = fetcher(answer);
    expect(await sessionProbe("https://fig.example/chat/rpc", { fetch: f.fetch })()).toBe(true);
  });

  it.each([
    ["an ok", { status: 200 }],
    ["a 404 from the endpoint behind the session", { status: 404 }],
    ["a 502", { status: 502 }],
    ["a network error", new TypeError("Failed to fetch")],
  ])("reads %s as no evidence of a sign-out", async (_, answer) => {
    const f = fetcher(answer);
    expect(await sessionProbe("https://fig.example/chat/rpc", { fetch: f.fetch })()).toBe(false);
  });

  it("gives up on a probe that never answers, without calling it a sign-out", async () => {
    const f = fetcher("hang");
    expect(await sessionProbe("https://fig.example/chat/rpc", { fetch: f.fetch, timeoutMs: 20 })()).toBe(false);
  });

  it("sends the session, keeps the redirect for itself and skips the cache", async () => {
    const f = fetcher({ status: 404 });
    await sessionProbe(() => "https://fig.example/chat/rpc", { fetch: f.fetch })();
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.url).toBe("https://fig.example/chat/rpc");
    expect(f.seen[0]!.init).toMatchObject({ method: "GET", credentials: "include", redirect: "manual", cache: "no-store" });
  });
});
