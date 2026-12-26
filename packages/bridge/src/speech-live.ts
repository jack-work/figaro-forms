import type { IncomingMessage } from "node:http";
import WebSocket from "ws";
import { sessionOf } from "./session.js";
import { claimed, counterNames, spent, speechHeaders, type Refusal, type SpeechPageOptions } from "./speech-page.js";

const bytesPerMs = 32;
const maxFrameBytes = 6400;
const maxUnreadyBytes = 64_000;
const maxKeptMs = 120_000;
const silenceKeptMs = 10_000;
const claimMs = 5_000;
const redialMs = 5_000;
const lastIdsMs = 10_000;
const doneMs = 20_000;
const langPattern = /^[a-z]{2,3}(-[A-Z]{2})?$/;

interface Piece {
  readonly up: WebSocket;
  readonly born: number;
  startMs: number;
  sent: number;
  ready: boolean;
  audioId?: string;
}

class KeptSound {
  private readonly frames: Buffer[] = [];
  private from = 0;
  private to = 0;

  get fromMs(): number {
    return this.from / bytesPerMs;
  }

  get toMs(): number {
    return this.to / bytesPerMs;
  }

  get bytes(): number {
    return this.to - this.from;
  }

  add(b: Buffer): void {
    this.frames.push(b);
    this.to += b.length;
  }

  dropBefore(ms: number): void {
    const at = Math.min(this.to, Math.floor(ms) * bytesPerMs);
    for (let first = this.frames[0]; first && this.from < at; first = this.frames[0]) {
      const cut = Math.min(first.length, at - this.from);
      if (cut === first.length) this.frames.shift();
      else this.frames[0] = first.subarray(cut);
      this.from += cut;
    }
  }

  all(): readonly Buffer[] {
    return this.frames;
  }
}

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

  const settledTurnMs = o.liveSettledTurnMs ?? 240_000;
  const latestTurnMs = o.liveLatestTurnMs ?? 285_000;
  const pieceLimitMs = latestTurnMs + 10_000;
  const started = Date.now();
  const kept = new KeptSound();
  const finals: string[] = [];
  const pieces: Piece[] = [];
  const storing = new Set<Piece>();
  let next: Piece | undefined;
  let redialAt = 0;
  let ended = false;
  let finished = false;
  let lastStored = false;
  let phraseOpen = false;
  let settledMs = 0;
  let paidBytes = 0;
  let countedMs = 0;
  let lastIds: NodeJS.Timeout | undefined;
  let doneDue: NodeJS.Timeout | undefined;

  const open = (): Piece => {
    const p: Piece = { up: new WebSocket(`ws+unix://${o.socket}:/stt/stream?${new URLSearchParams({ lang })}`, { headers: speechHeaders(req, true) }), born: Date.now(), startMs: 0, sent: 0, ready: false };
    p.up.on("message", (data, binary) => {
      if (!finished && !binary) heard(p, data as Buffer);
    });
    p.up.on("error", () => lost(p, { error: "unreachable", text: "speech unreachable" }));
    p.up.once("close", () => lost(p, { error: "speech", text: "speech closed the stream before done" }));
    return p;
  };
  let current = open();
  pieces.push(current);

  const finish = (outcome: string, tell: () => void): void => {
    if (finished) return;
    finished = true;
    clearTimeout(idle);
    clearTimeout(longest);
    clearTimeout(lastIds);
    clearTimeout(doneDue);
    for (const p of [...pieces, ...(next ? [next] : [])]) p.up.terminate();
    const usedMs = pieces.some((p) => p.ready) ? Math.ceil(paidBytes / bytesPerMs) : 0;
    o.counters.correct(counterNames.live, usedMs - countedMs);
    release();
    o.log(`speech page: live ${outcome} pieces=${pieces.length} audio_ms=${Math.ceil(kept.toMs)} paid_ms=${usedMs} ms=${Date.now() - started} session=${sessionOf(req, true)}`);
    if (ws.readyState === ws.OPEN) tell();
  };
  const fail = (r: Refusal, close = 1011): void => finish(r.error, () => refuse(r, close));
  const quiet = (): void => fail({ error: "idle", text: "no audio" });
  let idle = setTimeout(quiet, o.liveIdleMs ?? 10_000);
  const longest = setTimeout(() => fail({ error: "too-long", text: "session over its time limit" }), sessionMs);

  const lost = (p: Piece, r: Refusal, close = 1011): void => {
    if (finished) return;
    p.up.terminate();
    if (p === next) {
      next = undefined;
      redialAt = Date.now() + redialMs;
      if (ended) sendEnd(current);
      expectDone();
    } else if (storing.delete(p)) complete();
    else if (p === current && !lastStored) fail(r, close);
  };

  const expectDone = (): void => {
    clearTimeout(doneDue);
    if (ended && !lastStored) doneDue = setTimeout(() => fail({ error: "speech", text: "speech did not finish" }), o.liveDoneMs ?? doneMs);
  };
  const sendEnd = (p: Piece): void => p.up.send(JSON.stringify({ type: "end" }));
  const sendSound = (p: Piece, b: Buffer): void => {
    p.sent += b.length;
    p.up.send(b);
  };
  const pay = (bytes: number): boolean => {
    const missing = (paidBytes + bytes) / bytesPerMs - countedMs;
    if (missing > 0) {
      const amount = Math.ceil(missing / claimMs) * claimMs;
      const refused = claimed(o, counterNames.live, amount, o.dayLiveMs);
      if (refused) {
        fail(refused, 1013);
        return false;
      }
      countedMs += amount;
    }
    paidBytes += bytes;
    return true;
  };

  const forgetSettled = (): void => kept.dropBefore(Math.max(settledMs, kept.toMs - (phraseOpen ? maxKeptMs : silenceKeptMs)));
  const age = (p: Piece): number => Math.max(Date.now() - p.born, p.sent / bytesPerMs);
  const prepareNext = (): void => {
    if (!next && !ended && Date.now() >= redialAt) next = open();
  };
  const turnTo = (p: Piece): void => {
    next = undefined;
    if (!pay(kept.bytes)) return p.up.terminate();
    storing.add(current);
    sendEnd(current);
    current = p;
    pieces.push(p);
    p.startMs = kept.fromMs;
    phraseOpen = false;
    for (const b of kept.all()) sendSound(p, b);
    if (ended) sendEnd(p);
    expectDone();
  };

  const complete = (): void => {
    if (!lastStored) return;
    if (storing.size > 0) {
      lastIds ??= setTimeout(() => {
        storing.clear();
        complete();
      }, lastIdsMs);
      return;
    }
    const ids = pieces.flatMap((p) => p.audioId ?? []);
    finish(`done audio_id=${ids.join(",")}`, () => {
      ws.send(JSON.stringify({ type: "done", audio_id: current.audioId, audio_ids: ids, duration_ms: Math.round(kept.toMs), text: finals.join(" ") }));
      ws.close(1000);
    });
  };

  const heard = (p: Piece, data: Buffer): void => {
    let f: { type?: unknown; code?: unknown; text?: unknown; audio_id?: unknown; offset_ms?: unknown; duration_ms?: unknown };
    try {
      f = JSON.parse(data.toString()) as typeof f;
    } catch {
      return lost(p, { error: "speech", text: "speech sent a frame that is not JSON" });
    }
    if (p === current) expectDone();
    if (f.type === "error") return lost(p, { error: typeof f.code === "string" ? f.code : "speech", text: typeof f.text === "string" ? f.text : "recognition failed" }, f.code === "busy" ? 1013 : 1011);
    if (f.type === "ready" && !p.ready) {
      p.ready = true;
      if (p === next) return turnTo(p);
      ws.send(JSON.stringify({ type: "ready" }));
      for (const b of kept.all()) sendSound(p, b);
      if (ended) sendEnd(p);
      return;
    }
    if (f.type === "done") {
      if (typeof f.audio_id === "string") p.audioId = f.audio_id;
      if (p === current) {
        lastStored = true;
        clearTimeout(doneDue);
      } else storing.delete(p);
      return complete();
    }
    if (p !== current || typeof f.text !== "string" || typeof f.offset_ms !== "number") return;
    const offset = Math.round(p.startMs + f.offset_ms);
    if (f.type === "partial") {
      phraseOpen = true;
      ws.send(JSON.stringify({ type: "partial", text: f.text, offset_ms: offset }));
    } else if (f.type === "final" && typeof f.duration_ms === "number") {
      phraseOpen = false;
      finals.push(f.text);
      settledMs = Math.max(settledMs, offset + f.duration_ms);
      ws.send(JSON.stringify({ type: "final", text: f.text, offset_ms: offset, duration_ms: f.duration_ms }));
      forgetSettled();
      if (age(p) >= settledTurnMs) prepareNext();
    }
  };

  const audio = (b: Buffer): void => {
    if (ended) return fail({ error: "bad-request", text: "audio after end" }, 1008);
    if (b.length === 0 || b.length % 2 !== 0 || b.length > maxFrameBytes) return fail({ error: "bad-request", text: `audio frames are 2 to ${maxFrameBytes} bytes of s16le` }, 1008);
    if (kept.toMs * bytesPerMs + b.length > sessionMs * bytesPerMs) return fail({ error: "too-long", text: "session over its byte limit" });
    if (!current.ready && kept.bytes + b.length > maxUnreadyBytes) return fail({ error: "unreachable", text: "speech not ready within 2 s of audio" });
    clearTimeout(idle);
    idle = setTimeout(quiet, o.liveIdleMs ?? 10_000);
    const waitsForNext = next !== undefined && current.sent + b.length > pieceLimitMs * bytesPerMs;
    if (!waitsForNext && !pay(b.length)) return;
    kept.add(b);
    if (current.ready && !waitsForNext) sendSound(current, b);
    if (current.ready) forgetSettled();
    if (age(current) >= latestTurnMs) prepareNext();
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
      if (!next && current.ready) sendEnd(current);
      expectDone();
    } else fail({ error: "bad-request", text: "text frames are {type:end} or {type:cancel}" }, 1008);
  });
  ws.once("close", () => finish("client left", () => {}));
}
