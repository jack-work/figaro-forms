import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { request, type ClientRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { DailyCounters } from "../src/daily-counters.js";
import { startGateway, type Gateway } from "../src/gateway.js";
import { speechOverSocket } from "../src/speech.js";
import type { SpeechPageLimits } from "../src/speech-page.js";
import { stt } from "../src/stt.js";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { fakePcm, sayText, startFakeSpeech, type FakeSpeech } from "./fake-speech.js";

type Headers = Record<string, string>;
type Json = Record<string, unknown>;
interface Body {
  readonly path: string;
  readonly type?: string;
  readonly hex?: string;
  readonly pad?: number;
  readonly headers?: Headers;
  readonly range?: string;
}
type Step =
  | { open: string; path: string }
  | { refused: string; headers?: Headers; status: number }
  | { send: string; json?: unknown; fill?: number }
  | { audio: string; frames: number; bytes?: number }
  | { say: string; to: number }
  | { settled: string; want: { finals: [string, number, number][]; done: Json } }
  | { got: string; frames?: Json[]; last?: Json; bytes?: number | null }
  | { closed: string; code: number }
  | { leave: string }
  | { pause: number }
  | { logged: string }
  | { restart: true }
  | { unwritable: true }
  | { http: Body & { method: string }; want: { status: number; json?: unknown; text?: string; type?: string; cache?: string; range?: string } }
  | ({ post: string } & Body)
  | { drop: string }
  | { parts: { url: string; frames: Json[]; closed: boolean }[] }
  | { partCount: number; texts?: number }
  | { streams: string[] }
  | { streamsClosed: boolean[] }
  | { heard: number[] }
  | { files: number }
  | { filesLeft: number }
  | { fileTypes: string[] }
  | { fileMs: number }
  | { asked: string[] };

interface Row {
  readonly name: string;
  readonly off?: boolean;
  readonly limits?: Partial<SpeechPageLimits>;
  readonly speech?: Partial<FakeSpeech>;
  readonly said?: { text: string; wordMs: number; gapMs: number; pauseMs: number; frameMs: number; ids: string[]; refuses?: number[]; neverDone?: boolean };
  readonly steps: Step[];
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/speech-page.json", import.meta.url), "utf8")) as {
  limits: SpeechPageLimits;
  clip: string;
  stored: FakeSpeech["stored"];
  secretWords: string[];
  rows: Row[];
};

const signedIn: Headers = { "x-figaro-edge": "s".repeat(40), "remote-user": "ada-example" };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function settles(check: () => void, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return check();
    } catch (e) {
      if (Date.now() > end) throw e;
      await tick(5);
    }
  }
}

interface Client {
  readonly ws: WebSocket;
  readonly frames: Json[];
  bytes: number;
  said: number;
  code: number | undefined;
}

class Rig {
  readonly clients = new Map<string, Client>();
  readonly posts = new Map<string, ClientRequest>();
  readonly logs: string[] = [];
  readonly counts = join(mkdtempSync(join(tmpdir(), "speech-page-")), "counters.json");
  gateway!: Gateway;
  port = 0;

  constructor(
    readonly speech: FakeSpeech,
    readonly row: Row,
  ) {}

  async start(): Promise<void> {
    const dailyCounters = new DailyCounters({ path: this.counts, log: (l) => this.logs.push(l) });
    const before = this.gateway as Gateway | undefined;
    this.gateway = await startGateway({
      listen: { port: 0 },
      edge: { secret: signedIn["x-figaro-edge"] ?? "", admin: signedIn["remote-user"] ?? "", peers: ["127.0.0.1"] },
      upstream: () => new FakeAria().dial,
      speech: speechOverSocket(this.speech.path),
      speechSocket: this.speech.path,
      store: "sample",
      dailyCounters,
      log: (l) => this.logs.push(l),
      ...stt({ socket: this.speech.path, store: "sample" }),
      ...(this.row.off ? {} : { speechPage: { ...fixture.limits, ...this.row.limits } }),
    });
    const gw = this.gateway;
    cleanups.push(() => gw.close());
    const addr = gw.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    await before?.close();
  }

  client(name: string): Client {
    const c = this.clients.get(name);
    if (!c) throw new Error(`no client ${name}`);
    return c;
  }

  dial(path: string, headers: Headers = {}): Promise<Client | number> {
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}${path}`, { headers: { ...signedIn, ...headers } });
    cleanups.push(() => ws.terminate());
    const c: Client = { ws, frames: [], bytes: 0, said: 0, code: undefined };
    ws.on("message", (d, binary) => {
      if (binary) c.bytes += (d as Buffer).length;
      else c.frames.push(JSON.parse(d.toString()) as Json);
    });
    ws.on("close", (code) => (c.code = code));
    return new Promise((ok, fail) => {
      ws.once("open", () => ok(c));
      ws.once("unexpected-response", (r, res) => {
        r.destroy();
        ok(res.statusCode ?? 0);
      });
      ws.on("error", fail);
    });
  }

  ask(method: string, b: Body, answered: (status: number, headers: Record<string, unknown>, text: string) => void, failed: (e: Error) => void): ClientRequest {
    const head = Buffer.from(b.hex ?? "", "hex");
    const body = b.pad ? Buffer.concat([head, Buffer.alloc(b.pad - head.length)]) : head;
    const req = request(
      { port: this.port, host: "127.0.0.1", method, path: b.path, headers: { ...signedIn, ...(b.type ? { "content-type": b.type } : {}), ...(method === "POST" ? { "content-length": body.length } : {}), ...(b.range ? { range: b.range } : {}), ...b.headers } },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("error", failed);
        res.on("end", () => answered(res.statusCode ?? 0, res.headers, Buffer.concat(parts).toString()));
      },
    );
    req.on("error", failed);
    req.end(method === "POST" ? body : undefined);
    return req;
  }

  async step(s: Step): Promise<void> {
    const { speech } = this;
    if ("open" in s) {
      const c = await this.dial(s.path);
      if (typeof c === "number") throw new Error(`${s.path} answered ${c}`);
      this.clients.set(s.open, c);
    } else if ("refused" in s) expect(await this.dial(s.refused, s.headers)).toBe(s.status);
    else if ("send" in s) this.client(s.send).ws.send(JSON.stringify(s.fill ? { text: "x".repeat(s.fill) } : s.json));
    else if ("audio" in s) for (let i = 0; i < s.frames; i++) this.client(s.audio).ws.send(fakePcm(s.bytes ?? 6400));
    else if ("say" in s) {
      const said = this.row.said;
      if (!said) throw new Error("the row says nothing");
      const { pcm } = sayText(said.text, said);
      const c = this.client(s.say);
      for (const size = said.frameMs * 32; c.said < s.to * 32; c.said += size) c.ws.send(Buffer.concat([pcm.subarray(c.said, c.said + size)], size));
    } else if ("settled" in s) {
      const { frames } = this.client(s.settled);
      await settles(() => expect(frames.at(-1)).toEqual(s.want.done));
      expect(frames.filter((f) => f.type === "final").map((f) => [f.text, f.offset_ms, f.duration_ms])).toEqual(s.want.finals);
    } else if ("got" in s) {
      const c = this.client(s.got);
      await settles(() => {
        if (s.frames) expect(c.frames).toEqual(s.frames);
        if (s.last) expect(c.frames.at(-1)).toEqual(s.last);
        if (s.bytes !== null) expect(c.bytes).toBe(s.bytes ?? 0);
      });
    } else if ("closed" in s) await settles(() => expect(this.client(s.closed).code).toBe(s.code));
    else if ("leave" in s) this.client(s.leave).ws.terminate();
    else if ("logged" in s) await settles(() => expect(this.logs.join("\n")).toMatch(new RegExp(s.logged)));
    else if ("pause" in s) await tick(s.pause);
    else if ("restart" in s) await this.start();
    else if ("unwritable" in s) mkdirSync(`${this.counts}.tmp`);
    else if ("http" in s) {
      const { http, want } = s;
      const got = await new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((ok, fail) => this.ask(http.method, http, (status, headers, text) => ok({ status, headers, text }), fail));
      expect(got.status, got.text).toBe(want.status);
      if (want.json !== undefined) expect(JSON.parse(got.text)).toEqual(want.json);
      if (want.text !== undefined) expect(got.text).toBe(want.text);
      if (want.type !== undefined) expect(got.headers["content-type"]).toBe(want.type);
      if (want.cache !== undefined) expect(got.headers["cache-control"]).toBe(want.cache);
      if (want.range !== undefined) expect(got.headers["content-range"]).toBe(want.range);
    } else if ("post" in s) this.posts.set(s.post, this.ask("POST", s, () => {}, () => {}));
    else if ("drop" in s) this.posts.get(s.drop)?.destroy();
    else if ("parts" in s) await settles(() => expect(speech.calls.map(({ url, frames, closed }) => ({ url, frames, closed }))).toEqual(s.parts));
    else if ("partCount" in s) {
      expect(speech.calls).toHaveLength(s.partCount);
      if (s.texts !== undefined) expect(speech.calls.flatMap((c) => c.frames)).toHaveLength(s.texts);
    } else if ("streams" in s) await settles(() => expect(speech.streams.map((c) => c.url)).toEqual(s.streams));
    else if ("streamsClosed" in s) await settles(() => expect(speech.streams.map((c) => c.closed)).toEqual(s.streamsClosed));
    else if ("heard" in s) await settles(() => expect(speech.streams.map((c) => c.audio.length)).toEqual(s.heard));
    else if ("files" in s) await settles(() => expect(speech.clips).toHaveLength(s.files));
    else if ("filesLeft" in s) await settles(() => expect(speech.sttLeft).toBe(s.filesLeft));
    else if ("fileTypes" in s) expect(speech.clips.map((c) => c.contentType)).toEqual(s.fileTypes);
    else if ("fileMs" in s) expect(new DailyCounters({ path: this.counts }).used("speech-page-file-ms")).toBe(s.fileMs);
    else expect(speech.replays.map((r) => r.url)).toEqual(s.asked);
  }
}

describe("speech both ways without a figaro (fixtures/speech-page.json)", () => {
  it.each(fixture.rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const speech = await startFakeSpeech();
    cleanups.push(() => speech.stop());
    Object.assign(speech, { audioId: fixture.clip, streamAudioId: fixture.clip, sttReply: { text: "hello figaro", duration_ms: 1200, audio_id: fixture.clip } }, row.speech);
    Object.assign(speech.stored, fixture.stored);
    if (row.said) speech.hears = { ...row.said, words: sayText(row.said.text, row.said).words };
    const rig = new Rig(speech, row);
    await rig.start();
    for (const [i, step] of row.steps.entries()) {
      try {
        await rig.step(step);
      } catch (e) {
        throw new Error(`step ${i} ${JSON.stringify(step)}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
    }
    const said = rig.logs.join("\n");
    for (const w of fixture.secretWords) expect(said).not.toContain(w);
  });
});
