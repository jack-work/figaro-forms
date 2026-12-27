import { request, type IncomingMessage, type ServerResponse } from "node:http";
import WebSocket from "ws";
import type { DailyCounters } from "./daily-counters.js";
import { noSession, sessionHeader, sessionOf } from "./session.js";
import { liveWords } from "./speech-live.js";
import { parseTraceparent } from "./trace.js";

export interface SpeechPageLimits {
  readonly dayChars: number;
  readonly dayLiveMs: number;
  readonly dayFileMs: number;
  readonly partIdleMs?: number;
  readonly liveIdleMs?: number;
  readonly liveSessionMs?: number;
  readonly liveSettledTurnMs?: number;
  readonly liveLatestTurnMs?: number;
  readonly liveDoneMs?: number;
  readonly fileTimeoutMs?: number;
}

export const speechPageFlags = {
  speech: { type: "boolean" },
  "speech-day-chars": { type: "string" },
  "speech-day-live-min": { type: "string" },
  "speech-day-file-min": { type: "string" },
} as const;

type SpeechPageValues = { readonly [K in keyof typeof speechPageFlags]?: ((typeof speechPageFlags)[K]["type"] extends "boolean" ? boolean : string) | undefined };

export function speechPageOf(values: SpeechPageValues): SpeechPageLimits | undefined {
  if (values.speech !== true) return undefined;
  const count = (name: Exclude<keyof SpeechPageValues, "speech">, fallback: number): number => {
    const v = Number(values[name] ?? fallback);
    if (!(Number.isInteger(v) && v >= 0 && v <= 10_000_000)) throw new Error(`--${name} must be a whole number from 0 to 10000000`);
    return v;
  };
  return { dayChars: count("speech-day-chars", 300_000), dayLiveMs: count("speech-day-live-min", 300) * 60_000, dayFileMs: count("speech-day-file-min", 600) * 60_000 };
}

export interface SpeechPageOptions extends SpeechPageLimits {
  readonly socket: string;
  readonly counters: DailyCounters;
  readonly log: (line: string) => void;
}

export interface SpeechPage {
  routes(req: IncomingMessage, res: ServerResponse, path: string): boolean;
  sockets(path: string): ((ws: WebSocket, req: IncomingMessage) => void) | undefined;
}

export interface Refusal {
  readonly error: string;
  readonly text?: string;
  readonly limit?: number;
  readonly used?: number;
}

export const counterNames = { chars: "speech-page-chars", live: "speech-page-live-ms", file: "speech-page-file-ms" } as const;
export const clipId = /^[0-9]{6}-[0-9a-f]{16}$/;

const partChars = 5_000;
const fileBytes = 10 * 1024 * 1024;
const fileBytesPerMs = 2;
const defaultSessionMs = 65 * 60_000;
const maxParts = 2;
const sendCeiling = 1 << 20;
const voicePattern = /^[A-Za-z]{2,3}-[A-Za-z0-9]{2,4}-[A-Za-z0-9:-]{1,80}$/;
const rangePattern = /^bytes=[0-9, -]{1,100}$/;

const clipLooks: Record<string, (b: Buffer) => boolean> = {
  "audio/webm": (b) => b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3,
  "audio/ogg": (b) => b.toString("latin1", 0, 4) === "OggS",
  "audio/mp4": (b) => b.toString("latin1", 4, 8) === "ftyp",
};

export const isSpeechPagePath = (path: string): boolean => path.startsWith("/audio/speech/") || path.startsWith("/stt/speech/");

export function claimed(o: SpeechPageOptions, name: string, amount: number, limit: number): Refusal | undefined {
  const c = o.counters.claim(name, amount, limit);
  if (c === "ok") return undefined;
  return c === "over" ? dayLimit(o, name, limit) : { error: "not-counted" };
}

export const dayLimit = (o: SpeechPageOptions, name: string, limit: number): Refusal => ({ error: "day-limit", limit, used: o.counters.used(name) });

export const spent = (o: SpeechPageOptions, name: string, limit: number): Refusal | undefined => (o.counters.used(name) >= limit ? dayLimit(o, name, limit) : undefined);

export function speechHeaders(req: IncomingMessage, upgrade: boolean): Record<string, string> {
  const session = sessionOf(req, upgrade);
  const tp = req.headers.traceparent;
  return { ...(session !== noSession ? { [sessionHeader]: session } : {}), ...(typeof tp === "string" && parseTraceparent(tp) ? { traceparent: tp } : {}) };
}

function slots(max: number): () => (() => void) | undefined {
  let held = 0;
  return () => {
    if (held >= max) return undefined;
    held++;
    let mine = true;
    return () => {
      if (mine) held--;
      mine = false;
    };
  };
}

export function speechPage(o: SpeechPageOptions): SpeechPage {
  const part = slots(maxParts);
  const live = slots(1);
  const file = slots(1);
  const sessionMs = o.liveSessionMs ?? defaultSessionMs;
  const only = (req: IncomingMessage, res: ServerResponse, methods: readonly string[], then: () => void): true => {
    if (methods.includes(req.method ?? "")) then();
    else res.writeHead(405, { Allow: methods.join(", ") }).end();
    return true;
  };
  return {
    routes: (req, res, path) => {
      if (path === "/audio/speech/limits") {
        return only(req, res, ["GET"], () =>
          answer(req, res, 200, {
            tts: { part_chars: partChars, day_chars: o.dayChars, day_used: o.counters.used(counterNames.chars) },
            stt: { session_ms: sessionMs, day_ms: o.dayLiveMs, day_used_ms: o.counters.used(counterNames.live) },
            file: { bytes: fileBytes },
          }),
        );
      }
      if (path === "/audio/speech/voices") return only(req, res, ["GET"], () => pass(o, req, res, "/voices"));
      if (path.startsWith("/audio/speech/clip/")) {
        const id = path.slice("/audio/speech/clip/".length);
        return only(req, res, ["GET", "HEAD"], () => (clipId.test(id) ? pass(o, req, res, `/audio/${id}`) : answer(req, res, 404, { error: "no such audio" })));
      }
      if (path === "/stt/speech/file") return only(req, res, ["POST"], () => void transcribeFile(o, req, res, file));
      return false;
    },
    sockets: (path) => {
      const attend =
        path === "/audio/speech/tts"
          ? (ws: WebSocket, req: IncomingMessage) => speakPart(o, ws, req, part)
          : path === "/stt/speech/stream"
            ? (ws: WebSocket, req: IncomingMessage) => liveWords(o, sessionMs, ws, req, live)
            : undefined;
      return (
        attend &&
        ((ws, req) => {
          ws.on("error", () => ws.terminate());
          attend(ws, req);
        })
      );
    },
  };
}

function answer(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed) return;
  const text = JSON.stringify(body);
  const unread = req.method === "POST" && !req.readableEnded;
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    ...(unread ? { Connection: "close" } : {}),
  });
  res.end(req.method === "HEAD" ? undefined : text, () => {
    if (unread) req.destroy();
  });
}

function pass(o: SpeechPageOptions, req: IncomingMessage, res: ServerResponse, path: string): void {
  const range = req.headers.range;
  const headers = { ...speechHeaders(req, false), ...(typeof range === "string" && rangePattern.test(range) ? { range } : {}) };
  const up = request({ socketPath: o.socket, path, method: req.method ?? "GET", headers, timeout: 30_000 }, (r) => {
    const status = r.statusCode ?? 502;
    if (![200, 206, 404, 416].includes(status)) {
      r.resume();
      answer(req, res, 502, { error: "speech failed" });
      return;
    }
    const out: Record<string, string> = { "x-content-type-options": "nosniff", "cache-control": "private, no-store" };
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) if (typeof r.headers[k] === "string") out[k] = r.headers[k];
    res.writeHead(status, out);
    r.on("error", () => res.destroy());
    r.pipe(res);
  });
  up.once("timeout", () => up.destroy(new Error("speech timed out")));
  up.on("error", () => (res.headersSent ? res.destroy() : answer(req, res, 502, { error: "speech unreachable" })));
  res.once("close", () => up.destroy());
  up.end();
}

function partFrame(data: Buffer): { readonly text: string } | { readonly end: true } | undefined {
  let f: unknown;
  try {
    f = JSON.parse(data.toString());
  } catch {
    return undefined;
  }
  if (typeof f !== "object" || f === null || Object.keys(f).length !== 1) return undefined;
  const { text, end } = f as { text?: unknown; end?: unknown };
  if (typeof text === "string") return { text };
  return end === true ? { end } : undefined;
}

function speakPart(o: SpeechPageOptions, ws: WebSocket, req: IncomingMessage, slot: () => (() => void) | undefined): void {
  const refuse = (r: Refusal, close: number): void => {
    ws.send(JSON.stringify(r));
    ws.close(close);
  };
  const q = new URL(req.url ?? "/", "http://gateway").searchParams;
  const voice = q.get("voice") ?? "";
  const format = q.get("format") ?? "pcm";
  if (voice !== "" && !voicePattern.test(voice)) return refuse({ error: "voice not allowed" }, 1008);
  if (format !== "pcm" && format !== "mp3") return refuse({ error: "format must be pcm or mp3" }, 1008);
  const out = spent(o, counterNames.chars, o.dayChars);
  if (out) return refuse(out, 1013);
  const release = slot();
  if (!release) return refuse({ error: "busy" }, 1013);

  const started = Date.now();
  let up: WebSocket | undefined;
  let open = false;
  let ended = false;
  let finished = false;
  let chars = 0;
  let bytes = 0;
  let askedAt = 0;
  let firstMs: number | undefined;
  const queued: string[] = [];

  const finish = (outcome: string, frame: object | undefined, close: number): void => {
    if (finished) return;
    finished = true;
    clearTimeout(idle);
    up?.terminate();
    if (!open) o.counters.correct(counterNames.chars, -chars);
    release();
    o.log(`speech page: tts ${outcome} chars=${chars} bytes=${bytes} first_ms=${firstMs ?? "-"} ms=${Date.now() - started} session=${sessionOf(req, true)}`);
    if (ws.readyState !== ws.OPEN) return;
    if (frame) ws.send(JSON.stringify(frame));
    ws.close(close);
  };
  const quiet = (): void => finish("idle", { error: "idle" }, 1008);
  let idle = setTimeout(quiet, o.partIdleMs ?? 30_000);
  const moved = (): void => {
    if (finished) return;
    clearTimeout(idle);
    idle = setTimeout(quiet, o.partIdleMs ?? 30_000);
  };

  const dial = (): WebSocket => {
    const s = new WebSocket(`ws+unix://${o.socket}:/tts?${new URLSearchParams({ ...(voice ? { voice } : {}), format })}`, { headers: speechHeaders(req, true) });
    s.once("open", () => {
      open = true;
      for (const f of queued.splice(0)) s.send(f);
    });
    s.on("message", (data, binary) => {
      if (finished) return;
      moved();
      if (binary) {
        firstMs ??= Date.now() - askedAt;
        bytes += (data as Buffer).length;
        ws.send(data, { binary: true }, () => {
          moved();
          if (s.isPaused && ws.bufferedAmount < sendCeiling) s.resume();
        });
        if (ws.bufferedAmount >= sendCeiling) s.pause();
        return;
      }
      let f: { audio_id?: unknown; error?: unknown };
      try {
        f = JSON.parse(data.toString()) as typeof f;
      } catch {
        return finish("failed", { error: "speech failed" }, 1011);
      }
      if (typeof f.audio_id === "string") finish(`done audio_id=${f.audio_id}`, { audio_id: f.audio_id }, 1000);
      else finish("failed", { error: typeof f.error === "string" ? f.error : "speech failed" }, 1011);
    });
    s.once("unexpected-response", (_r, res) => {
      res.resume();
      if (res.statusCode === 503) finish("busy", { error: "busy" }, 1013);
      else if (res.statusCode === 400) finish("refused", { error: "voice not allowed" }, 1008);
      else finish("failed", { error: "speech failed" }, 1011);
    });
    s.on("error", () => finish("unreachable", { error: "speech unreachable" }, 1011));
    s.once("close", () => finish("cut", { error: "speech failed" }, 1011));
    return s;
  };

  ws.on("message", (data, binary) => {
    if (finished) return;
    const f = binary || ended ? undefined : partFrame(data as Buffer);
    if (!f) return finish("bad frame", { error: "bad-request" }, 1008);
    moved();
    if ("text" in f) {
      const n = [...f.text].length;
      if (chars + n > partChars) return finish("part too long", { error: "part-limit", limit: partChars, used: chars + n }, 1008);
      const refused = n > 0 ? claimed(o, counterNames.chars, n, o.dayChars) : undefined;
      if (refused) return finish(refused.error, refused, 1013);
      chars += n;
    } else ended = true;
    if (!up) {
      askedAt = Date.now();
      up = dial();
    }
    if (open) up.send(JSON.stringify(f));
    else queued.push(JSON.stringify(f));
  });
  ws.once("close", () => finish("client left", undefined, 1000));
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too-large"> {
  return new Promise((ok, fail) => {
    const parts: Buffer[] = [];
    let size = 0;
    const take = (c: Buffer): void => {
      size += c.length;
      if (size <= limit) {
        parts.push(c);
        return;
      }
      req.pause();
      req.off("data", take);
      ok("too-large");
    };
    req.on("data", take);
    req.once("end", () => ok(Buffer.concat(parts)));
    req.once("error", fail);
    req.once("close", () => fail(new Error("client went away")));
  });
}

async function transcribeFile(o: SpeechPageOptions, req: IncomingMessage, res: ServerResponse, slot: () => (() => void) | undefined): Promise<void> {
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const looks = Object.hasOwn(clipLooks, type) ? clipLooks[type] : undefined;
  if (!looks) return answer(req, res, 415, { error: "a recording is audio/webm, audio/ogg or audio/mp4" });
  if (Number(req.headers["content-length"] ?? 0) > fileBytes) return answer(req, res, 413, { error: "file-limit", limit: fileBytes });
  const out = spent(o, counterNames.file, o.dayFileMs);
  if (out) return answer(req, res, 429, out);
  const release = slot();
  if (!release) return answer(req, res, 503, { error: "busy" });
  const started = Date.now();
  try {
    const body = await readBody(req, fileBytes).catch(() => undefined);
    if (body === undefined) return;
    if (body === "too-large") return answer(req, res, 413, { error: "file-limit", limit: fileBytes });
    if (body.length === 0) return answer(req, res, 400, { error: "empty recording" });
    if (!looks(body)) return answer(req, res, 415, { error: `the body is not ${type}` });
    const held = Math.ceil(body.length / fileBytesPerMs);
    const refused = claimed(o, counterNames.file, held, o.dayFileMs);
    if (refused) return answer(req, res, refused.error === "day-limit" ? 429 : 503, refused);
    const a = await askForText(o, req, res, body, type);
    const heard = a.status === 200 ? a.duration_ms : a.reached ? held : 0;
    o.counters.correct(counterNames.file, Math.ceil(heard) - held);
    o.log(`speech page: file ${a.status} bytes=${body.length} audio_ms=${Math.ceil(heard)} ms=${Date.now() - started} session=${sessionOf(req, false)}`);
    if (a.status === 200) answer(req, res, 200, { text: a.text, duration_ms: a.duration_ms, audio_id: a.audio_id });
    else answer(req, res, a.status, { error: a.status === 503 ? "busy" : "transcription failed" });
  } finally {
    release();
  }
}

type FileAnswer = { readonly status: 200; readonly text: string; readonly duration_ms: number; readonly audio_id: string } | { readonly status: 502 | 503; readonly reached: boolean };

function askForText(o: SpeechPageOptions, req: IncomingMessage, res: ServerResponse, body: Buffer, type: string): Promise<FileAnswer> {
  return new Promise((ok) => {
    let connected = false;
    const lost = (): void => ok({ status: 502, reached: connected });
    const up = request({ socketPath: o.socket, path: "/stt", method: "POST", headers: { ...speechHeaders(req, false), "Content-Type": type, "Content-Length": body.length }, timeout: o.fileTimeoutMs ?? 130_000 }, (r) => {
      const parts: Buffer[] = [];
      r.on("data", (c: Buffer) => parts.push(c));
      r.once("error", lost);
      r.once("end", () => {
        const status = r.statusCode ?? 0;
        if (status === 503) return ok({ status: 503, reached: false });
        if (status >= 400 && status < 500) return ok({ status: 502, reached: false });
        let j: { text?: unknown; duration_ms?: unknown; audio_id?: unknown } | null;
        try {
          j = JSON.parse(Buffer.concat(parts).toString()) as typeof j;
        } catch {
          return lost();
        }
        if (status !== 200 || typeof j?.text !== "string" || typeof j.duration_ms !== "number" || typeof j.audio_id !== "string") return lost();
        ok({ status: 200, text: j.text, duration_ms: j.duration_ms, audio_id: j.audio_id });
      });
    });
    up.once("socket", (s) => (s.connecting ? s.once("connect", () => (connected = true)) : (connected = true)));
    up.once("timeout", () => up.destroy(new Error("speech timed out")));
    up.on("error", lost);
    res.once("close", () => up.destroy());
    if (res.destroyed) up.destroy();
    up.end(body);
  });
}
