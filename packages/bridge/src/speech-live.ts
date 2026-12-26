import type { IncomingMessage } from "node:http";
import WebSocket from "ws";
import { sessionOf } from "./session.js";
import { claimed, counterNames, spent, speechHeaders, type Refusal, type SpeechPageOptions } from "./speech-page.js";

const bytesPerMs = 32;
const maxFrameBytes = 6400;
const maxHeldBytes = 64_000;
const claimMs = 5_000;
const langPattern = /^[a-z]{2,3}(-[A-Z]{2})?$/;

export function liveWords(o: SpeechPageOptions, sessionMs: number, ws: WebSocket, req: IncomingMessage, slot: () => (() => void) | undefined): void {
  const refuse = (r: Refusal, close: number): void => {
    ws.send(JSON.stringify({ type: "error", code: r.error, text: r.text ?? r.error, ...r }));
    ws.close(close);
  };
  const lang = new URL(req.url ?? "/", "http://gateway").searchParams.get("lang") ?? "en-US";
  if (!langPattern.test(lang)) return refuse({ error: "bad-request", text: "lang must look like en-US" }, 1008);
  const out = spent(o, counterNames.live, o.dayLiveMs);
  if (out) return refuse(out, 1013);
  const release = slot();
  if (!release) return refuse({ error: "busy" }, 1013);

  const started = Date.now();
  let ready = false;
  let ended = false;
  let finished = false;
  let total = 0;
  let countedMs = 0;
  const held: (Buffer | string)[] = [];

  const up = new WebSocket(`ws+unix://${o.socket}:/stt/stream?${new URLSearchParams({ lang })}`, { headers: speechHeaders(req, true) });
  const finish = (outcome: string, tell: () => void): void => {
    if (finished) return;
    finished = true;
    clearTimeout(idle);
    clearTimeout(longest);
    up.terminate();
    o.counters.correct(counterNames.live, (ready ? Math.ceil(total / bytesPerMs) : 0) - countedMs);
    release();
    o.log(`speech page: live ${outcome} audio_ms=${Math.ceil(total / bytesPerMs)} ms=${Date.now() - started} session=${sessionOf(req, true)}`);
    if (ws.readyState === ws.OPEN) tell();
  };
  const fail = (r: Refusal, close = 1011): void => finish(r.error, () => refuse(r, close));
  const quiet = (): void => fail({ error: "idle", text: "no audio" });
  let idle = setTimeout(quiet, o.liveIdleMs ?? 10_000);
  const longest = setTimeout(() => fail({ error: "too-long", text: "session over its time limit" }), sessionMs);

  up.on("message", (data, binary) => {
    if (finished || binary) return;
    let f: { type?: unknown; code?: unknown; text?: unknown; audio_id?: unknown };
    try {
      f = JSON.parse(data.toString()) as typeof f;
    } catch {
      return fail({ error: "speech", text: "speech sent a frame that is not JSON" });
    }
    if (f.type === "ready" && !ready) {
      ready = true;
      ws.send(JSON.stringify(f));
      for (const h of held.splice(0)) up.send(h);
    } else if (f.type === "partial" || f.type === "final") ws.send(JSON.stringify(f));
    else if (f.type === "done")
      finish(`done audio_id=${String(f.audio_id)}`, () => {
        ws.send(JSON.stringify(f));
        ws.close(1000);
      });
    else if (f.type === "error") fail({ error: typeof f.code === "string" ? f.code : "speech", text: typeof f.text === "string" ? f.text : "recognition failed" }, f.code === "busy" ? 1013 : 1011);
  });
  up.on("error", () => fail({ error: "unreachable", text: "speech unreachable" }));
  up.once("close", () => fail({ error: "speech", text: "speech closed the stream before done" }));

  const toSpeech = (f: Buffer | string): void => {
    if (ready) up.send(f);
    else held.push(f);
  };
  const audio = (b: Buffer): void => {
    if (ended) return fail({ error: "bad-request", text: "audio after end" }, 1008);
    if (b.length === 0 || b.length % 2 !== 0 || b.length > maxFrameBytes) return fail({ error: "bad-request", text: `audio frames are 2 to ${maxFrameBytes} bytes of s16le` }, 1008);
    total += b.length;
    if (total > sessionMs * bytesPerMs) return fail({ error: "too-long", text: "session over its byte limit" });
    if (!ready && total > maxHeldBytes) return fail({ error: "unreachable", text: "speech not ready within 2 s of audio" });
    if (total > countedMs * bytesPerMs) {
      const refused = claimed(o, counterNames.live, claimMs, o.dayLiveMs);
      if (refused) {
        total -= b.length;
        return fail(refused, 1013);
      }
      countedMs += claimMs;
    }
    clearTimeout(idle);
    idle = setTimeout(quiet, o.liveIdleMs ?? 10_000);
    toSpeech(b);
  };

  ws.on("message", (data, binary) => {
    if (finished) return;
    if (binary) return audio(data as Buffer);
    let type: unknown;
    try {
      type = (JSON.parse(data.toString()) as { type?: unknown } | null)?.type;
    } catch {
      type = undefined;
    }
    if (type === "cancel") finish("cancelled", () => ws.close(1000));
    else if (type === "end" && !ended) {
      ended = true;
      clearTimeout(idle);
      toSpeech(JSON.stringify({ type: "end" }));
    } else fail({ error: "bad-request", text: "text frames are {type:end} or {type:cancel}" }, 1008);
  });
  ws.once("close", () => finish("client left", () => {}));
}
