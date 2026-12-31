import { mkdtempSync, statSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { webSocketDial } from "figaro-forms";
import { AriaClient } from "figaro-forms/aria";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { startGateway, type Gateway } from "../src/gateway.js";
import { speechOverSocket } from "../src/speech.js";
import { startFakeSpeech, type FakeSpeech } from "./fake-speech.js";
import searchFixture from "./fixtures/search.json" with { type: "json" };
import sayGateway from "./fixtures/say-gateway.json" with { type: "json" };
import quaForkFields from "./fixtures/gateway-qua-fork-fields.json" with { type: "json" };
import { SayRegistry } from "../src/say-window.js";
import { DailyCounters } from "../src/daily-counters.js";

const id = "0123456789abcdef0123456789abcdef";
const secret = "s".repeat(40);
const prose = (n: number, markdown: string): { id: number; set: Record<string, string> } => ({ id: n, set: { type: "prose", role: "output", markdown } });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(what: string, ok: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await tick(5);
  }
}

const good = { "x-figaro-edge": secret, "remote-user": "gluck" };

async function rig(listen?: Parameters<typeof startGateway>[0]["listen"], extra: Partial<Parameters<typeof startGateway>[0]> = {}): Promise<{ fake: FakeAria; speech: FakeSpeech; gw: Gateway; port: number; users: string[] }> {
  const fake = new FakeAria();
  fake.addAria(id);
  const speech = await startFakeSpeech();
  cleanups.push(() => speech.stop());
  const users: string[] = [];
  const gw = await startGateway({
    listen: listen ?? { port: 0 },
    edge: { secret, admin: "gluck", peers: ["127.0.0.1"] },
    upstream: (u) => {
      users.push(u);
      return fake.dial;
    },
    speech: speechOverSocket(speech.path),
    speechSocket: speech.path,
    store: "gluck",
    ...extra,
  });
  cleanups.push(() => gw.close());
  const addr = gw.server.address();
  return { fake, speech, gw, port: typeof addr === "object" && addr ? addr.port : 0, users };
}

const inbox = new WeakMap<WebSocket, (Record<string, unknown> | Buffer)[]>();

function open(url: string, headers: Record<string, string> = good): Promise<WebSocket> {
  return new Promise((ok, fail) => {
    const ws = new WebSocket(url, { headers });
    const got: (Record<string, unknown> | Buffer)[] = [];
    inbox.set(ws, got);
    ws.on("message", (d, binary) => got.push(binary ? (d as Buffer) : (JSON.parse(d.toString()) as Record<string, unknown>)));
    ws.once("open", () => ok(ws));
    ws.once("unexpected-response", (_r, res) => fail(new Error(`status ${res.statusCode}`)));
    ws.once("error", fail);
    cleanups.push(() => ws.terminate());
  });
}

const collect = (ws: WebSocket): (Record<string, unknown> | Buffer)[] => inbox.get(ws) ?? [];

const ofType = (got: (Record<string, unknown> | Buffer)[], t: string): Record<string, unknown>[] => got.filter((f): f is Record<string, unknown> => !Buffer.isBuffer(f) && f.type === t);

function asTheDaemonReads(frame: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(frame).map(([k, v]) => [k.toLowerCase(), v]));
}

describe("figaro gateway", () => {
  it("refuses a request without the edge secret, from the wrong user, or from a foreign origin", async () => {
    const { port } = await rig();
    await expect(open(`ws://127.0.0.1:${port}/rpc`, { "remote-user": "gluck" })).rejects.toThrow("403");
    await expect(open(`ws://127.0.0.1:${port}/rpc`, { ...good, "remote-user": "mallory" })).rejects.toThrow("403");
    await expect(open(`ws://127.0.0.1:${port}/rpc`, { ...good, origin: "https://evil.example" })).rejects.toThrow("403");
    await expect(open(`ws://127.0.0.1:${port}/nowhere`)).rejects.toThrow("404");
    await expect(open(`ws://127.0.0.1:${port}/audio/not-an-id`)).rejects.toThrow("404");
    await expect(open(`ws://127.0.0.1:${port}/rpc`)).resolves.toBeDefined();
  });

  it("carries an AriaClient end to end through /rpc, one upstream per client, aria methods included", async () => {
    const { fake, port, users } = await rig();
    fake.answers.set("figaro.qua", { ok: true, cursor: 1 });
    const mk = (): AriaClient =>
      new AriaClient({
        dial: webSocketDial({
          url: `ws://127.0.0.1:${port}/rpc`,
          credential: { name: "edge", upgrade: () => ({ headers: good }) },
          WebSocket: WebSocket as never,
        }),
        retryMinMs: 5,
      });
    const a = mk();
    const b = mk();
    cleanups.push(() => a.close(), () => b.close());
    fake.finishedTurn(id, 1, "old", [{ type: "prose", role: "output", markdown: "Ciao." } as never]);
    const sa = a.attach(id);
    await sa.ready();
    await b.attach(id).ready();
    expect(fake.conns).toHaveLength(2);
    expect(users).toEqual(["gluck", "gluck"]);
    expect(sa.snapshot().view.closed).toHaveLength(1);
    await expect(sa.qua("ciao")).resolves.toMatchObject({ ok: true });
    expect(fake.calls.map((c) => c.method)).toContain("figaro.qua");
    fake.rows = [{ id } as never];
    expect((await a.list()).rows).toHaveLength(1);
  });

  it.each([
    ["a message over the socket's limit", (ws: WebSocket) => ws.send("x".repeat((8 << 20) + 1)), 1009],
    ["a malformed frame", (ws: WebSocket) => (ws as unknown as { _socket: import("node:net").Socket })._socket.write(Buffer.from([0xff, 0x80, 0, 0, 0, 0])), 1002],
  ])("%s ends that page's socket and no other", async (_name, spoil, code) => {
    const { fake, port } = await rig();
    fake.rows = [{ id } as never];
    for (const path of ["/rpc", `/audio/${id}`]) {
      const other = await open(`ws://127.0.0.1:${port}/rpc`);
      const got = collect(other);
      const bad = await open(`ws://127.0.0.1:${port}${path}`);
      const closed = new Promise<number>((ok) => bad.once("close", ok));
      bad.on("error", () => {});
      spoil(bad);
      expect(await closed).toBe(code);
      other.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "figaro.list", params: {} }));
      await until("the other page is answered", () => got.length === 1);
    }
  });

  it("refuses methods outside the gateway set", async () => {
    const { port } = await rig();
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "figaro.form.create", params: {} }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "figaro.kill", params: {} }));
    await until("both answers", () => got.length === 2);
    expect(got.map((g) => (g as { id: number }).id)).toEqual([7, 8]);
    expect(JSON.stringify(got[0])).toContain("not allowed");
  });

  it("passes the queue form, the hang-up, and queued, queue.delete and queue.update with their own fields only", async () => {
    const { fake, port } = await rig();
    fake.formReplace(`${id}/queue`, { epoch: "e1", items: {}, len: 0 }, 1, 1);
    fake.answers.set("figaro.interrupt", { ok: true, stopped: true });
    fake.answers.set("figaro.queued", { epoch: "e1", queue: [] });
    fake.answers.set("figaro.queue.delete", { epoch: "e1", results: [{ id: 2, outcome: "deleted" }] });
    fake.answers.set("figaro.queue.update", { epoch: "e1", result: { id: 2, outcome: "updated" } });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    const calls: [string, Record<string, unknown>][] = [
      ["figaro.form", { figaro_id: id, intrinsic: "queue" }],
      ["figaro.interrupt", { figaro_id: id, queue: "keep" }],
      ["figaro.queue.delete", { figaro_id: id, epoch: "e1", ids: [2] }],
      ["figaro.queue.update", { figaro_id: id, epoch: "e1", id: 2, text: "x" }],
      ["figaro.queued", { figaro_id: id }],
      ["figaro.queue.delete", { figaro_id: id, epoch: "e1", ids: [2], sender: "someone" }],
      ["figaro.queue.update", { figaro_id: id, epoch: "e1", id: 2, text: "x", form: { patch: {} } }],
      ["figaro.queued", { figaro_id: id, all: true }],
    ];
    calls.forEach(([method, params], i) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 200 + i, method, params })));
    await until("every answer", () => got.length === calls.length);
    const reply = (i: number): { result?: unknown; error?: { message: string } } => got.find((g) => (g as { id: number }).id === 200 + i) as never;
    expect(reply(0).result).toMatchObject({ snapshot: { epoch: "e1" } });
    expect(reply(1).result).toMatchObject({ ok: true });
    expect(reply(2).result).toMatchObject({ results: [{ id: 2, outcome: "deleted" }] });
    expect(reply(3).result).toMatchObject({ result: { id: 2, outcome: "updated" } });
    expect(reply(4).result).toMatchObject({ epoch: "e1" });
    for (const [i, field] of [[5, "sender"], [6, "form"], [7, "all"]] as const) expect(reply(i).error?.message, calls[i]?.[0]).toContain(`may not carry ${field}`);
    const reached = fake.calls.filter((c) => c.method.startsWith("figaro.queue")).map((c) => [c.method, c.params]);
    expect(reached).toEqual([
      ["figaro.queue.delete", { figaro_id: id, epoch: "e1", ids: [2] }],
      ["figaro.queue.update", { figaro_id: id, epoch: "e1", id: 2, text: "x" }],
      ["figaro.queued", { figaro_id: id }],
    ]);
  });

  it("forwards of a page's frame only what it has checked (fixtures/gateway-qua-fork-fields.json)", async () => {
    const reached = new Map<unknown, { members: string[]; method: unknown; params: unknown }>();
    const { port } = await rig(undefined, {
      upstream: () => async (events) => ({
        send: (text) => {
          const raw = JSON.parse(text) as Record<string, unknown>;
          const { method, params } = asTheDaemonReads(raw);
          reached.set(raw.id, { members: Object.keys(raw), method, params });
          if (raw.id !== undefined) queueMicrotask(() => events.message(JSON.stringify({ jsonrpc: "2.0", id: raw.id, result: {} })));
        },
        close: () => undefined,
      }),
    });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    const rows = quaForkFields.rows as unknown as { name: string; method: string; params: unknown; beside?: Record<string, unknown>; notification?: boolean; refused: string | null }[];
    const idOf = (r: (typeof rows)[number]): number | undefined => (r.notification ? undefined : 100 + rows.indexOf(r));
    for (const r of rows) ws.send(JSON.stringify({ jsonrpc: "2.0", id: idOf(r), method: r.method, params: r.params, ...r.beside }));
    await until("every answer", () => got.length === rows.filter((r) => !r.notification).length);
    const wrong = rows.filter((r) => {
      const at = idOf(r);
      const answer = got.find((g) => (g as { id?: number }).id === at) as { error?: { message: string } } | undefined;
      if (r.refused !== null) return reached.has(at) || !answer?.error?.message.includes(`gateway: ${r.refused}`);
      const members = at === undefined ? ["jsonrpc", "method", "params"] : ["jsonrpc", "id", "method", "params"];
      return answer?.error !== undefined || !isDeepStrictEqual(reached.get(at), { members, method: r.method, params: r.params });
    });
    expect(wrong.map((r) => r.name)).toEqual([]);
  });

  it("passes create naming outfits, outfit spec lookups and a plain set, and refuses every other field, naming it", async () => {
    const { fake, port } = await rig();
    fake.answers.set("figaro.create", { figaro_id: "new" });
    fake.answers.set("angelus.outfits", { outfits: [] });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    const calls: [string, Record<string, unknown>, string | undefined][] = [
      ["figaro.create", { outfits: ["mock"] }, undefined],
      ["figaro.create", {}, undefined],
      ["figaro.create", { outfits: ["mock"], patch: { object: {} } }, "patch"],
      ["figaro.create", { cwd: "/tmp" }, "cwd"],
      ["angelus.outfits", { spec: "mock" }, undefined],
      ["angelus.outfits", { spec: "mock", fold: true }, "fold"],
      ["figaro.set", { figaro_id: id, patch: { object: {} }, client: "c", seq: 1 }, undefined],
      ["figaro.set", { figaro_id: id, patch: { object: {} }, outfits: ["o"] }, "outfits"],
      ["figaro.set", { figaro_id: id, patch: { object: {} }, assert: true }, "assert"],
      ["figaro.set", { figaro_id: id, patch: { object: {} }, if_version: 3 }, undefined],
    ];
    calls.forEach(([method, params], i) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 200 + i, method, params })));
    await until("every answer", () => got.length === calls.length);
    calls.forEach(([method, , field], i) => {
      const reply = got.find((g) => (g as { id: number }).id === 200 + i) as { result?: unknown; error?: { message: string } };
      if (field === undefined) expect(reply.error?.message ?? "", method).not.toContain("gateway:");
      else expect(reply.error?.message, `${method} ${field}`).toContain(`may not carry ${field}`);
    });
    const reached = fake.calls.map((c) => c.method);
    expect(reached.filter((m) => m === "figaro.create")).toHaveLength(2);
    expect(reached.filter((m) => m === "angelus.outfits")).toHaveLength(1);
    expect(reached.filter((m) => m === "figaro.set")).toHaveLength(2);
    expect(fake.calls.filter((c) => c.method === "figaro.set").map((c) => (c.params as { if_version?: number }).if_version)).toEqual([undefined, 3]);
  });

  it("passes a model pick with the aria, provider and model only, and refuses a patch riding along", async () => {
    const { fake, port } = await rig();
    fake.answers.set("figaro.models.pick", { provider: "acme", model: "quill-1" });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    const calls: [Record<string, unknown>, string | undefined][] = [
      [{ figaro_id: id, provider: "acme", model: "quill-1" }, undefined],
      [{ figaro_id: id, provider: "acme", model: "quill-1", patch: { object: {} } }, "patch"],
      [{ figaro_id: id, provider: "acme", model: "quill-1", outfits: ["o"] }, "outfits"],
      [{ figaro_id: id, provider: "acme", model: "quill-1", client: "c" }, "client"],
    ];
    calls.forEach(([params], i) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 300 + i, method: "figaro.models.pick", params })));
    await until("every answer", () => got.length === calls.length);
    calls.forEach(([, field], i) => {
      const reply = got.find((g) => (g as { id: number }).id === 300 + i) as { result?: unknown; error?: { message: string } };
      if (field === undefined) expect(reply.result).toEqual({ provider: "acme", model: "quill-1" });
      else expect(reply.error?.message, field).toContain(`may not carry ${field}`);
    });
    expect(fake.calls.filter((c) => c.method === "figaro.models.pick").map((c) => c.params)).toEqual([{ figaro_id: id, provider: "acme", model: "quill-1" }]);
  });

  it("answers a figaro.list with a query itself from one upstream listing, and passes a plain list through", async () => {
    const { fake, port } = await rig();
    fake.rows = searchFixture.listing as unknown as typeof fake.rows;
    fake.listRefused = 2;
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 700, method: "figaro.list", params: { query: "harbour", limit: 2 } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 701, method: "figaro.list", params: { query: "velvet" } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 702, method: "figaro.list", params: { query: "" } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 703, method: "figaro.list", params: { limit: 1 } }));
    await until("every answer", () => got.length === 4);
    const reply = (n: number) => got.find((g) => (g as { id: number }).id === n) as { result?: { figaros: { id: string }[]; next_before?: string; refused?: number; refused_why?: string }; error?: { message: string } };
    expect(reply(700).result?.figaros.map((r) => r.id)).toEqual(["a1b2c3d4e5f60718293a4b5c6d7e8f90", "a1f00000000000000000000000000001"]);
    expect(reply(700).result?.next_before).toBe("1700000004000:a1f00000000000000000000000000001");
    expect(reply(700).result?.refused).toBe(2);
    expect(reply(700).result?.refused_why).toBe("policy");
    expect(reply(701).result?.figaros.map((r) => r.id)).toEqual(["b7c8d9e0f1a2b3c4d5e6f708192a3b4c"]);
    expect(reply(702).error?.message).toContain("query is empty");
    expect(reply(703).result?.figaros).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "figaro.list").map((c) => c.params)).toEqual([{}, { limit: 1 }]);
  });

  it("passes the upstream's refusal of a search to the asker, and asks again on the next search", async () => {
    const { fake, port } = await rig();
    fake.rows = searchFixture.listing as unknown as typeof fake.rows;
    fake.refuseMethod.set("figaro.list", { code: -32020, message: "figaro.list: not allowed for this caller" });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 710, method: "figaro.list", params: { query: "harbour" } }));
    await until("the refusal", () => got.length === 1);
    expect(got[0]).toMatchObject({ id: 710, error: { code: -32020, message: "figaro.list: not allowed for this caller" } });
    fake.refuseMethod.delete("figaro.list");
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 711, method: "figaro.list", params: { query: "velvet" } }));
    await until("the answer", () => got.length === 2);
    expect((got[1] as { result?: { figaros: { id: string }[] } }).result?.figaros.map((r) => r.id)).toEqual(["b7c8d9e0f1a2b3c4d5e6f708192a3b4c"]);
    expect(fake.calls.filter((c) => c.method === "figaro.list")).toHaveLength(2);
  });

  it("keeps each socket's listing to itself: a second socket asks again and sees rows the first does not", async () => {
    const { fake, port } = await rig();
    fake.rows = searchFixture.listing.filter((r) => r.handle === "lantern-otter" || r.handle === "copper-heron") as unknown as typeof fake.rows;
    const a = await open(`ws://127.0.0.1:${port}/rpc`);
    const gotA = collect(a);
    a.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "figaro.list", params: { query: "harbour" } }));
    await until("the first answer", () => gotA.length === 1);
    fake.rows = searchFixture.listing as unknown as typeof fake.rows;
    const b = await open(`ws://127.0.0.1:${port}/rpc`);
    const gotB = collect(b);
    b.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "figaro.list", params: { query: "harbour" } }));
    await until("the second socket's answer", () => gotB.length === 1);
    a.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "figaro.list", params: { query: "harbour" } }));
    await until("the first socket's second answer", () => gotA.length === 2);
    const ids = (f: unknown) => (f as { result: { figaros: { id: string }[] } }).result.figaros.map((r) => r.id);
    expect(ids(gotA[0])).toEqual(["a1b2c3d4e5f60718293a4b5c6d7e8f90", "a1f00000000000000000000000000001"]);
    expect(ids(gotA[1])).toEqual(ids(gotA[0]));
    expect(ids(gotB[0])).toEqual(["a1b2c3d4e5f60718293a4b5c6d7e8f90", "a1f00000000000000000000000000001", "f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b"]);
    expect(fake.calls.filter((c) => c.method === "figaro.list")).toHaveLength(2);
  });

  it("answers only the newest of searches waiting on one listing, and refuses the ones it supersedes", async () => {
    const { fake, port } = await rig();
    fake.rows = searchFixture.listing as unknown as typeof fake.rows;
    fake.holdLists = true;
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 720, method: "figaro.list", params: { query: "harb" } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 721, method: "figaro.list", params: { query: "harbo" } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 722, method: "figaro.list", params: { query: "velvet" } }));
    await until("the superseded two", () => got.length === 2);
    fake.release();
    await until("three answers", () => got.length === 3);
    const reply = (n: number) => got.find((g) => (g as { id: number }).id === n) as { result?: { figaros: { id: string }[] }; error?: { message: string } };
    expect(reply(720).error?.message).toContain("superseded");
    expect(reply(721).error?.message).toContain("superseded");
    expect(reply(722).result?.figaros.map((r) => r.id)).toEqual(["b7c8d9e0f1a2b3c4d5e6f708192a3b4c"]);
    expect(fake.calls.filter((c) => c.method === "figaro.list")).toHaveLength(1);
  });

  it("refuses a page request id in the gateway's own range and passes one just below it", async () => {
    const { fake, port } = await rig();
    fake.answers.set("figaro.queued", { queue: [] });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    const rows: [number, boolean][] = [
      [2 ** 52 + 1, false],
      [Number.MAX_SAFE_INTEGER, false],
      [2 ** 52, true],
    ];
    for (const [n] of rows) ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method: "figaro.queued", params: { figaro_id: id } }));
    await until("every answer", () => got.length === rows.length);
    for (const [n, passes] of rows) {
      const r = got.find((g) => (g as { id: number }).id === n) as { result?: unknown; error?: { message: string } };
      if (passes) expect(r.result, String(n)).toEqual({ queue: [] });
      else expect(r.error?.message, String(n)).toContain("gateway's own");
    }
    expect(fake.calls.filter((c) => c.method === "figaro.queued")).toHaveLength(1);
  });

  it("passes an interrupt that keeps or clears the queue as asked, and nothing else", async () => {
    const { fake, port } = await rig();
    fake.answers.set("figaro.interrupt", { ok: true, queue: [] });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    const calls: [Record<string, unknown>, string | undefined][] = [
      [{ figaro_id: id }, undefined],
      [{ figaro_id: id, queue: "keep" }, undefined],
      [{ figaro_id: id, queue: "clear" }, undefined],
      [{ figaro_id: id, queue: "purge" }, "queue must be"],
      [{ figaro_id: id, queue: true }, "queue must be"],
      [{ figaro_id: id, drop: true }, "may not carry drop"],
    ];
    calls.forEach(([params], i) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 300 + i, method: "figaro.interrupt", params })));
    await until("every answer", () => got.length === calls.length);
    calls.forEach(([params, refusal], i) => {
      const reply = got.find((g) => (g as { id: number }).id === 300 + i) as { error?: { message: string } };
      if (refusal === undefined) expect(reply.error?.message ?? "", JSON.stringify(params)).not.toContain("gateway:");
      else expect(reply.error?.message, JSON.stringify(params)).toContain(refusal);
    });
    const passed = fake.calls.filter((c) => c.method === "figaro.interrupt").map((c) => (c.params as { queue?: string }).queue);
    expect(passed).toEqual([undefined, "keep", "clear"]);
  });

  it("still passes a plain qua with images and a fork at a turn", async () => {
    const { fake, port } = await rig();
    fake.answers.set("figaro.qua", { ok: true, cursor: 1 });
    fake.answers.set("figaro.fork", { parent: id, continuation: "c", alternative: "a" });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const got = collect(ws);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "angelus.hello", params: { version: 2 } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "figaro.qua", params: { figaro_id: id, text: "x", images: [{ data: "AA==" }] } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "figaro.fork", params: { figaro_id: id, at_turn: 2 } }));
    await until("answers", () => got.length === 3);
    expect(got.every((g) => "result" in (g as object))).toBe(true);
  });

  it("answers 400 to a request target or escape that cannot be parsed, and stays up", async () => {
    const { port } = await rig();
    const raw = (target: string): Promise<string> =>
      new Promise((ok) => {
        const s = connect(port, "127.0.0.1", () => s.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nx-figaro-edge: ${secret}\r\nremote-user: gluck\r\nConnection: close\r\n\r\n`));
        let out = "";
        s.on("data", (d) => (out += d.toString()));
        s.on("close", () => ok(out.split("\r\n")[0] ?? ""));
      });
    expect(await raw("//")).toContain("400");
    expect(await raw("/audio/key/%E0%A4%A")).toContain("400");
    expect(await raw("/nothing")).toContain("404");
  });

  it("replays only keys of its own store", async () => {
    const { port } = await rig();
    const r = await fetch(`http://127.0.0.1:${port}/audio/key/${encodeURIComponent(`other/${id}:1/out`)}`, { headers: good });
    expect(r.status).toBe(404);
  });

  it("does not put the upstream's address in the close reason when the upstream is unreachable", async () => {
    const lines: string[] = [];
    const { port } = await rig(undefined, { upstream: () => async () => { throw new Error("could not open wss://user:pw@upstream.example/rpc?token=SECRET"); }, log: (l) => lines.push(l) });
    const ws = await open(`ws://127.0.0.1:${port}/rpc`);
    const closed = await new Promise<string>((ok) => ws.on("close", (_c, reason) => ok(reason.toString())));
    expect(closed).toBe("upstream unreachable");
    expect(lines.join("\n")).toContain("upstream.example");
    expect(lines.join("\n")).not.toMatch(/SECRET|pw@/);
  });

  it("voices an aria over /audio: ready, then audio before the turn ends, then end with the replay key", async () => {
    const { fake, port } = await rig();
    const ws = await open(`ws://127.0.0.1:${port}/audio/${id}`);
    const got = collect(ws);
    await until("ready", () => ofType(got, "ready").length === 1);
    expect(ofType(got, "ready")[0]).toEqual({ type: "ready", aria: id, store: "gluck", input: true });
    fake.openTurn(id, 1, "hi");
    fake.update(id, 1, [prose(0, "Hello there. Rest")]);
    await until("audio", () => got.some((f) => Buffer.isBuffer(f)));
    expect(ofType(got, "audio.end")).toEqual([]);
    fake.seal(id, 1);
    fake.done(id);
    await until("end", () => ofType(got, "audio.end").length === 1);
    expect(ofType(got, "audio.end")[0]).toMatchObject({ turn: 1, key: `gluck/${id}:1/out`, audio_id: "a-1" });
  });

  it("cancels audio when the page interrupts through /rpc, and when the audio client asks", async () => {
    const { fake, port } = await rig();
    fake.answers.set("figaro.interrupt", { ok: true, stopped: true });
    const audio = await open(`ws://127.0.0.1:${port}/audio/${id}`);
    const got = collect(audio);
    await until("ready", () => ofType(got, "ready").length === 1);
    const rpc = await open(`ws://127.0.0.1:${port}/rpc`);
    fake.openTurn(id, 1, "hi");
    fake.update(id, 1, [prose(0, "Going on. And on")]);
    await until("audio", () => got.some((f) => Buffer.isBuffer(f)));
    rpc.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "figaro.interrupt", params: { figaro_id: id, queue: "keep" } }));
    await until("cancel", () => ofType(got, "audio.cancel").length === 1);
    expect(ofType(got, "audio.cancel")[0]).toMatchObject({ turn: 1, why: "interrupt" });

    fake.openTurn(id, 2, "again");
    fake.update(id, 2, [prose(0, "Second. thing")]);
    await until("second audio", () => ofType(got, "audio.start").length === 2);
    audio.send(JSON.stringify({ type: "cancel" }));
    await until("client cancel", () => ofType(got, "audio.cancel").length === 2);
    expect(ofType(got, "audio.cancel")[1]).toMatchObject({ turn: 2, why: "client" });
  });

  it("answers an unknown aria with an aria_gone error frame", async () => {
    const { port } = await rig();
    const ws = await open(`ws://127.0.0.1:${port}/audio/${"f".repeat(32)}`);
    const got = collect(ws);
    await until("error", () => ofType(got, "error").length === 1);
    expect(ofType(got, "error")[0]).toMatchObject({ code: "aria_gone" });
  });

  it("logs each step of an /audio follow without secrets or query strings", async () => {
    const lines: string[] = [];
    const { fake, port } = await rig(undefined, { log: (l) => lines.push(l) });
    const ws = await open(`ws://127.0.0.1:${port}/audio/${id}?token=hunter2`);
    const got = collect(ws);
    await until("ready", () => ofType(got, "ready").length === 1);
    fake.openTurn(id, 1, "hi");
    fake.update(id, 1, [prose(0, "Hello there. Rest")]);
    await until("audio", () => got.some((f) => Buffer.isBuffer(f)));
    fake.seal(id, 1);
    fake.done(id);
    await until("end", () => ofType(got, "audio.end").length === 1);
    ws.close();
    await until("closed log", () => lines.some((l) => l.startsWith("audio: closed")));
    const text = lines.join("\n");
    const short = id.slice(0, 8);
    expect(text).toContain(`audio: connect aria=${short} user=gluck`);
    expect(text).toContain(`audio: follow ready aria=${short}`);
    expect(text).toContain(`turn seen aria=${short} turn=1`);
    expect(text).toContain(`tts open aria=${short} turn=1`);
    expect(text).not.toContain(id);
    expect(text).toMatch(/tts done aria=\w+ turn=1 chunks=\d+ bytes=\d+ audio_id=a-1/);
    expect(text).toMatch(/audio: closed aria=\w+ code=\d+ reason=.* json=\d+ binary=[1-9]/);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("token=");
  });

  it("logs and tells the client when the follow cannot start: unknown aria, refused follow", async () => {
    const lines: string[] = [];
    const { fake, port } = await rig(undefined, { log: (l) => lines.push(l) });
    const gone = "f".repeat(32);
    const a = await open(`ws://127.0.0.1:${port}/audio/${gone}`);
    await until("gone", () => ofType(collect(a), "error").length === 1);
    expect(ofType(collect(a), "error")[0]).toMatchObject({ code: "aria_gone" });
    expect(lines.join("\n")).toContain(`audio: follow failed aria=${gone.slice(0, 8)} code=aria_gone`);
    expect(lines.join("\n")).not.toContain(gone);

    const denied = "e".repeat(32);
    fake.addAria(denied);
    fake.refuseFollow.set(denied, { code: -32020, message: "user:gluck lacks listen on aria:e" });
    const b = await open(`ws://127.0.0.1:${port}/audio/${denied}`);
    await until("denied", () => ofType(collect(b), "error").length === 1);
    expect(ofType(collect(b), "error")[0]).toMatchObject({ code: "denied", text: expect.stringContaining("lacks listen") });
    expect(lines.join("\n")).toContain(`audio: follow failed aria=${denied.slice(0, 8)} code=denied`);
    expect(lines.join("\n")).not.toContain(denied);
    await until("closed", () => b.readyState === WebSocket.CLOSED);
  });

  it("refuses a store the gateway does not serve with an error frame, and accepts its own", async () => {
    const lines: string[] = [];
    const { port } = await rig(undefined, { log: (l) => lines.push(l) });
    const other = await open(`ws://127.0.0.1:${port}/audio/spain/${id}`);
    await until("error", () => ofType(collect(other), "error").length === 1);
    expect(ofType(collect(other), "error")[0]).toMatchObject({ code: "store" });
    await until("closed", () => other.readyState === WebSocket.CLOSED);
    expect(lines.join("\n")).toContain("store spain is not served here");
    const own = await open(`ws://127.0.0.1:${port}/audio/gluck/${id}`);
    await until("ready", () => ofType(collect(own), "ready").length === 1);
    expect(ofType(collect(own), "ready")[0]).toEqual({ type: "ready", aria: id, store: "gluck", input: true });
  });

  it("answers a speech service that cannot be reached with a speech error frame and a log line", async () => {
    const lines: string[] = [];
    const { fake, port } = await rig(undefined, { log: (l) => lines.push(l), speech: speechOverSocket("/nonexistent/speech.sock") });
    const ws = await open(`ws://127.0.0.1:${port}/audio/${id}`);
    const got = collect(ws);
    await until("ready", () => ofType(got, "ready").length === 1);
    fake.openTurn(id, 1, "hi");
    fake.update(id, 1, [prose(0, "Hello there. Rest")]);
    await until("error", () => ofType(got, "error").length === 1);
    expect(ofType(got, "error")[0]).toMatchObject({ turn: 1, code: "speech" });
    expect(lines.join("\n")).toMatch(/tts error aria=\w+ turn=1/);
  });

  it("answers a speech dial that throws with a speech error frame", async () => {
    const lines: string[] = [];
    const { fake, port } = await rig(undefined, {
      log: (l) => lines.push(l),
      speech: () => {
        throw new Error("no speech for you");
      },
    });
    const ws = await open(`ws://127.0.0.1:${port}/audio/${id}`);
    const got = collect(ws);
    await until("ready", () => ofType(got, "ready").length === 1);
    fake.openTurn(id, 1, "hi");
    fake.update(id, 1, [prose(0, "Hello there. Rest")]);
    await until("error", () => ofType(got, "error").length === 1);
    expect(ofType(got, "error")[0]).toMatchObject({ turn: 1, code: "speech", text: "no speech for you" });
  });

  it("proxies GET /audio/key/{key} to the speech socket with Range, and refuses a malformed key", async () => {
    const { port, speech } = await rig();
    const get = (path: string): Promise<{ status: number; body: string }> =>
      new Promise((ok) => {
        const req = request({ host: "127.0.0.1", port, path, headers: { ...good, range: "bytes=0-3" } }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => ok({ status: res.statusCode ?? 0, body }));
        });
        req.end();
      });
    const key = `gluck/${id}:1/out`;
    expect(await get(`/audio/key/${key}`)).toEqual({ status: 200, body: "MP3DATA" });
    expect(speech.replays[0]).toEqual({ url: `/audio/key/${key}`, range: "bytes=0-3" });
    expect((await get(`/audio/key/not-a-key`)).status).toBe(400);
    expect(speech.replays).toHaveLength(1);
  });

  it("hands unknown HTTP routes behind the gate to a seam, for speech in", async () => {
    const fake = new FakeAria();
    const speech = await startFakeSpeech();
    cleanups.push(() => speech.stop());
    const seen: string[] = [];
    const gw = await startGateway({
      listen: { port: 0 },
      edge: { secret, admin: "gluck", peers: ["127.0.0.1"] },
      upstream: () => fake.dial,
      speech: speechOverSocket(speech.path),
      store: "gluck",
      routes: (req, res, path, user) => {
        if (path !== "/stt" || req.method !== "POST") return false;
        seen.push(user);
        res.writeHead(202).end();
        return true;
      },
    });
    cleanups.push(() => gw.close());
    const addr = gw.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const post = (path: string, headers: Record<string, string>): Promise<number> =>
      new Promise((ok) => {
        const req = request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
          res.resume();
          ok(res.statusCode ?? 0);
        });
        req.end();
      });
    expect(await post("/stt", good)).toBe(202);
    expect(await post("/stt", {})).toBe(403);
    expect(await post("/other", good)).toBe(404);
    expect(seen).toEqual(["gluck"]);
  });

  it("listens on a unix socket with the given mode", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "ffg-")), "gateway.sock");
    const fake = new FakeAria();
    const speech = await startFakeSpeech();
    cleanups.push(() => speech.stop());
    const gw = await startGateway({ listen: { path, mode: 0o660 }, edge: { secret, admin: "gluck" }, upstream: () => fake.dial, speech: speechOverSocket(speech.path), store: "gluck" });
    cleanups.push(() => gw.close());
    expect(statSync(path).mode & 0o777).toBe(0o660);
    const ws = await open(`ws+unix://${path}:/rpc`);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "angelus.hello", params: { version: 2 } }));
    const got = collect(ws);
    await until("hello", () => got.length === 1);
    expect(JSON.stringify(got[0])).toContain("principal");
  });

  it("says a finished turn over /audio to the asker only, and answers a stored key with audio.stored", async () => {
    const { fake, speech, port } = await rig();
    fake.finishedTurn(id, 1, "q", [{ type: "prose", role: "output", markdown: "Replay me." } as never]);
    fake.finishedTurn(id, 2, "q", [{ type: "prose", role: "output", markdown: "Kept." } as never]);
    const asker = await open(`ws://127.0.0.1:${port}/audio/${id}`);
    const bystander = await open(`ws://127.0.0.1:${port}/audio/${id}`);
    asker.send(JSON.stringify({ type: "say", turn: 1 }));
    await until("end", () => ofType(collect(asker), "audio.end").length === 1);
    expect(ofType(collect(asker), "audio.start")[0]).toMatchObject({ turn: 1, key: `gluck/${id}:1/out`, say: true });
    expect(collect(asker).some((f) => Buffer.isBuffer(f))).toBe(true);
    expect(collect(bystander).map((f) => (Buffer.isBuffer(f) ? "pcm" : f.type))).toEqual(["ready"]);
    speech.keyed[`gluck/${id}:2/out`] = "000001-0123456789abcdef";
    const calls = speech.calls.length;
    asker.send(JSON.stringify({ type: "say", turn: 2 }));
    await until("stored", () => ofType(collect(asker), "audio.stored").length === 1);
    expect(ofType(collect(asker), "audio.stored")[0]).toEqual({ type: "audio.stored", turn: 2, key: `gluck/${id}:2/out` });
    expect(speech.calls.length).toBe(calls);
  });

});

describe("/audio?follow=say (fixture rows)", () => {
  for (const row of sayGateway.rows) {
    it(`${row.name}: ${row.defends}`, async () => {
      const sayRegistry = new SayRegistry();
      const watched: string[] = [];
      cleanups.push(
        sayRegistry.register(row.watch, id, {
          started: (t) => watched.push(`started ${t}`),
          chunk: (t) => {
            if (watched[watched.length - 1] !== `chunk ${t}`) watched.push(`chunk ${t}`);
          },
          ended: (t, why) => watched.push(`ended ${t} ${why}`),
        }),
      );
      const lines: string[] = [];
      const dailyCounters = new DailyCounters();
      const say = "dailyChars" in row ? { dailyChars: row.dailyChars as number } : {};
      const { fake, port } = await rig(undefined, { sayRegistry, dailyCounters, say, log: (l) => lines.push(l) });
      const ws = await open(`ws://127.0.0.1:${port}/audio/${id}${row.query}`);
      const got = collect(ws);
      await until("ready", () => ofType(got, "ready").length === 1);
      fake.openTurn(id, 1, "q");
      if (row.query.includes("follow=say")) ws.send(JSON.stringify({ type: "say", turn: 1 }));
      await tick(30);
      fake.update(id, 1, [prose(0, "Linked reply. Rest")]);
      fake.seal(id, 1);
      fake.done(id);
      await until("end", () => ofType(got, "audio.end").length === 1 || ofType(got, "error").length === 1);
      const shape: string[] = [];
      for (const f of got) {
        const t = Buffer.isBuffer(f) || f.type === "audio.chunk" ? "chunks" : String(f.type);
        if (t !== "chunks" || shape[shape.length - 1] !== "chunks") shape.push(t);
      }
      expect(shape).toEqual(row.expect.frames);
      if ("ready" in row.expect) expect(ofType(got, "ready")[0]).toEqual(row.expect.ready);
      expect(watched).toEqual(row.expect.watcher);
      for (const h of ("logHas" in row.expect ? row.expect.logHas : []) as string[]) expect(lines.some((l) => l.includes(h))).toBe(true);
      for (const l of ("logLacks" in row.expect ? row.expect.logLacks : []) as string[]) expect(lines.filter((x) => x.includes(l))).toEqual([]);
      if ("ttsChars" in row.expect) expect(dailyCounters.used("tts-chars")).toBe(row.expect.ttsChars);
    });
  }
});
