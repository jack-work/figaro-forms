import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type Daemon } from "../../../figaro-forms/test/daemon/daemon.js";
import { startGateway, type Gateway } from "../../src/gateway.js";
import { speechOverSocket } from "../../src/speech.js";
import { startFakeSpeech, type FakeSpeech } from "../fake-speech.js";

const bin = process.env.FIGARO_BIN;
const secret = "s".repeat(40);
const good = { "x-figaro-edge": secret, "remote-user": "gluck" };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

describe.skipIf(!bin)("gateway against a disposable figaro daemon (FIGARO_BIN)", () => {
  let daemon: Daemon;
  let speech: FakeSpeech;
  let gw: Gateway;
  let port = 0;

  beforeAll(async () => {
    daemon = await startDaemon(bin as string);
    speech = await startFakeSpeech();
    gw = await startGateway({
      listen: { port: 0 },
      edge: { secret, admin: "gluck", peers: ["127.0.0.1"] },
      upstream: (user) => daemon.dial(user),
      speech: speechOverSocket(speech.path),
      speechSocket: speech.path,
      store: "gluck",
    });
    const a = gw.server.address();
    port = typeof a === "object" && a ? a.port : 0;
  }, 60_000);

  afterAll(async () => {
    await gw?.close();
    await speech?.stop();
    await daemon?.stop();
  }, 60_000);

  it("relays a browser's first hello: 2 is answered as 2, and 1 on a fresh connection in kind or refused by name", async () => {
    const first = async (version: number) => {
      const rpc = new WebSocket(`ws://127.0.0.1:${port}/rpc`, { headers: good });
      const replies: Record<string, unknown>[] = [];
      rpc.on("message", (d) => replies.push(JSON.parse(d.toString()) as Record<string, unknown>));
      await new Promise<void>((ok) => rpc.once("open", () => ok()));
      rpc.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "angelus.hello", params: { version } }));
      await until(`hello ${version}`, () => replies.some((r) => r.id === 1));
      rpc.close();
      return replies.find((r) => r.id === 1) as { result?: { version?: number }; error?: { message?: string } };
    };
    expect(await first(2)).toMatchObject({ result: { version: 2 } });
    const one = await first(1);
    if (one.result) expect(one.result.version).toBe(1);
    else expect(one.error?.message).toContain("protocol version 1; this node speaks 2");
  });

  it("takes a message sent twice under one id once, where the daemon names qua.id, and a message without one anywhere", async () => {
    const id = daemon.newAria("seed");
    await daemon.seeded(id);
    const rpc = new WebSocket(`ws://127.0.0.1:${port}/rpc`, { headers: good });
    const replies: { id?: number; result?: Record<string, unknown>; error?: { message: string } }[] = [];
    rpc.on("message", (d) => replies.push(JSON.parse(d.toString()) as (typeof replies)[number]));
    await new Promise<void>((ok) => rpc.once("open", () => ok()));
    let n = 0;
    const call = async (method: string, params: object): Promise<Record<string, unknown>> => {
      const mine = ++n;
      rpc.send(JSON.stringify({ jsonrpc: "2.0", id: mine, method, params }));
      await until(method, () => replies.some((r) => r.id === mine));
      const r = replies.find((x) => x.id === mine);
      if (r?.error) throw new Error(r.error.message);
      return r?.result ?? {};
    };
    const last = async (): Promise<{ turn: number; inquiry: string; sealed: boolean } | undefined> =>
      ((await call("figaro.read", { figaro_id: id, backward: true, limit: 50 })).parts as { turn: number; inquiry: string; sealed: boolean }[]).at(-1);
    const settled = async (words: string): Promise<{ turn: number; inquiry: string } | undefined> => {
      const end = Date.now() + 10_000;
      for (;;) {
        const part = await last();
        if ((part?.inquiry.includes(words) && part.sealed) || Date.now() > end) return part;
        await sleep(50);
      }
    };
    const hello = await call("angelus.hello", { version: 2 });
    await call("figaro.qua", { figaro_id: id, text: "plain words" });
    expect(await settled("plain words")).toMatchObject({ turn: 2, inquiry: "plain words" });
    await call("figaro.qua", { figaro_id: id, text: "plain words" });
    await sleep(1000);
    expect(await settled("plain words")).toMatchObject({ turn: 3, inquiry: "plain words" });
    if ((hello.capabilities as string[]).includes("qua.id")) {
      await call("figaro.qua", { figaro_id: id, text: "marked words", id: "m-1" });
      expect(await settled("marked words")).toMatchObject({ turn: 4, inquiry: "marked words" });
      await call("figaro.qua", { figaro_id: id, text: "marked words", id: "m-1" });
      await sleep(1000);
      expect(await settled("marked words")).toMatchObject({ turn: 4, inquiry: "marked words" });
    }
    rpc.close();
  });

  it("speaks a tool turn's prose, in order, while the turn runs, prompted through /rpc", async () => {
    const id = daemon.newAria("seed");
    await daemon.seeded(id);
    const audio = new WebSocket(`ws://127.0.0.1:${port}/audio/${id}`, { headers: good });
    const frames: (Record<string, unknown> | Buffer)[] = [];
    audio.on("message", (d, binary) => frames.push(binary ? (d as Buffer) : (JSON.parse(d.toString()) as Record<string, unknown>)));
    await until("ready", () => frames.some((f) => !Buffer.isBuffer(f) && f.type === "ready"));

    const rpc = new WebSocket(`ws://127.0.0.1:${port}/rpc`, { headers: good });
    const replies: Record<string, unknown>[] = [];
    rpc.on("message", (d) => replies.push(JSON.parse(d.toString()) as Record<string, unknown>));
    await new Promise<void>((ok) => rpc.once("open", () => ok()));
    rpc.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "angelus.hello", params: { version: 2 } }));
    await until("hello", () => replies.some((r) => r.id === 1));
    rpc.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "figaro.qua", params: { figaro_id: id, text: "[tool] run it" } }));
    await until("qua", () => replies.some((r) => r.id === 2));
    expect(replies.find((r) => r.id === 2)).toHaveProperty("result");

    await until("audio.end", () => frames.some((f) => !Buffer.isBuffer(f) && f.type === "audio.end"));
    const said = (speech.calls[0]?.frames ?? []).map((f) => (typeof f.text === "string" ? f.text : "end")).join("");
    expect(said).toBe("Let me look. \n\nThe tool said tool-ran-ok. Done.end");
    const start = frames.find((f) => !Buffer.isBuffer(f) && f.type === "audio.start") as Record<string, unknown>;
    expect(start).toMatchObject({ turn: 2, key: `gluck/${id}:2/out` });
    audio.close();
    rpc.close();
  });

  it("joined mid-turn, speaks from the join point on and not the words already said", async () => {
    const id = daemon.newAria("seed");
    await daemon.seeded(id);
    daemon.figaro("send", "--id", id, "-f", "--", "[slow] go on");
    await sleep(2200);
    const audio = new WebSocket(`ws://127.0.0.1:${port}/audio/${id}`, { headers: good });
    const frames: (Record<string, unknown> | Buffer)[] = [];
    audio.on("message", (d, binary) => frames.push(binary ? (d as Buffer) : (JSON.parse(d.toString()) as Record<string, unknown>)));
    await until("ready", () => frames.some((f) => !Buffer.isBuffer(f) && f.type === "ready"));
    const before = speech.calls.length;
    await until("audio.end", () => frames.some((f) => !Buffer.isBuffer(f) && f.type === "audio.end"), 30_000);
    const said = (speech.calls[before]?.frames ?? []).map((f) => (typeof f.text === "string" ? f.text : "")).join("");
    expect(said.length).toBeGreaterThan(0);
    expect(said.startsWith("one two")).toBe(false);
    expect(said.endsWith("sixteen. ")).toBe(true);
    const end = frames.find((f) => !Buffer.isBuffer(f) && f.type === "audio.end") as Record<string, unknown>;
    expect(end).toMatchObject({ turn: 2, key: `gluck/${id}:2/out` });
    audio.close();
  }, 60_000);
});
