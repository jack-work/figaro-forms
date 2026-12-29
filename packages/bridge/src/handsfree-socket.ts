import type { IncomingMessage } from "node:http";
import WebSocket from "ws";
import { noSession, sessionHeader, sessionOf } from "./session.js";
import { parseTraceparent } from "./trace.js";
import { ariaParam } from "./stt-stream.js";
import type { SayRegistry } from "./say-window.js";
import type { DailyCounters } from "./daily-counters.js";
import { DecideLoop, cutIds, defaultKnobs, defaultStop, maxWindowMs, stopRule, type Budget, type Clock, type HandsfreeFigaro, type LoopFailure, type LoopKnobs, type SpeechText } from "./handsfree.js";

export type ReplyStream = "pass" | "fill" | "retire";

export interface HandsfreeOptions {
  readonly socket: string;
  readonly store: string;
  readonly figaro: HandsfreeFigaro;
  readonly knobs?: Partial<LoopKnobs>;
  readonly defaultStop?: string;
  readonly idleMs?: number;
  readonly maxSessionMs?: number;
  readonly rotateMs?: number;
  readonly rotateBytes?: number;
  readonly stopReadMs?: number;
  readonly maxBytesPerSecond?: number;
  readonly retireMs?: number;
  readonly settleMs?: number;
  readonly clock?: Clock;
  readonly budget?: Budget;
  readonly sayRegistry?: SayRegistry;
  readonly daily?: { readonly counters: DailyCounters; readonly decideCalls: number; readonly decideTokens: number; readonly sttMs: number };
  readonly maxMutedMs?: number;
  readonly replyStream?: ReplyStream;
  readonly fillAfterMs?: number;
  readonly every?: (fn: () => void, ms: number) => () => void;
  readonly log?: (line: string) => void;
}

const langParam = /^[a-z]{2,3}(-[A-Z]{2})?$/;
const maxFrameBytes = 6400;
const maxHeldBytes = 64000;
const retireMarginMs = 300;
const fillFrameBytes = 1280;
const fillEveryMs = 40;
const everyMs = (fn: () => void, ms: number): (() => void) => {
  const t = setInterval(fn, ms);
  return () => clearInterval(t);
};

type Code = LoopFailure | "bad-aria" | "bad-request" | "busy" | "idle" | "speech" | "unreachable" | "stop";

interface Stream {
  readonly gen: number;
  readonly up: WebSocket;
  readonly opened: number;
  ready: boolean;
  bytes: number;
  held: Buffer[];
  heldBytes: number;
  retiring: boolean;
  heard: number;
  settle: (() => void) | undefined;
}

export function attendHandsfree(o: HandsfreeOptions, ws: WebSocket, req: IncomingMessage, admit: () => (() => void) | undefined): void {
  const session = sessionOf(req, true);
  const log = (line: string): void => o.log?.(`${cutIds(line)} session=${session}`);
  const q = new URL(req.url ?? "/", "http://gateway").searchParams;
  const aria = ariaParam.exec(q.get("aria") ?? "");
  const lang = q.get("lang") ?? "en-US";
  const send = (f: Record<string, unknown>): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(f));
  };
  const short = aria ? (aria[0].split("/")[1] as string).slice(0, 8) : "invalid";
  log(`handsfree: open aria=${short} lang=${langParam.test(lang) ? lang : "invalid"}`);
  const refuse = (code: Code, text: string, close: number): void => {
    log(`handsfree: refused code=${code} close=${close} reason=${text}`);
    send({ type: "error", code, text });
    ws.close(close, code);
  };
  if (!aria || aria[1] !== o.store) return refuse("bad-aria", `the aria query field must be ${o.store}/<32 hex>, with nothing after it`, 1008);
  if (!langParam.test(lang)) return refuse("bad-request", "the lang query field must look like en-US", 1008);
  const release = admit();
  if (!release) return refuse("busy", "too many hands-free sessions", 1011);
  const id = aria[0].split("/")[1] as string;
  const fallback = o.defaultStop ?? defaultStop;
  const traceparent = parseTraceparent(req.headers.traceparent as string | undefined) ? (req.headers.traceparent as string) : undefined;
  const started = Date.now();

  let finished = false;
  let loop: DecideLoop | undefined = undefined as DecideLoop | undefined;
  let current: Stream | undefined;
  const streams = new Set<Stream>();
  let gen = 0;
  let total = 0;
  let ending = false;
  let stop: ReturnType<typeof stopRule> | undefined;
  let closing = false;

  let muted = false;
  let mutedTimer: ReturnType<typeof setTimeout> | undefined;
  let unwatch: (() => void) | undefined;
  const every = o.every ?? everyMs;
  const mode: ReplyStream = o.replyStream ?? "pass";
  let reply: { readonly from: number; filled: number; readonly cap: ReturnType<typeof setTimeout>; readonly filler: (() => void) | undefined } | undefined;
  let lastFrame = Date.now();
  let gapFilled = 0;
  let filled = 0;
  const clock = (): number => (total + filled) / 32;
  const stopTimers = (): void => {
    clearTimeout(mutedTimer);
    clearTimeout(idle);
    clearTimeout(longest);
    reply?.filler?.();
    clearTimeout(reply?.cap);
  };
  const dropStreams = (): void => {
    for (const s of streams) {
      if (s.settle) {
        s.settle();
        continue;
      }
      s.up.removeAllListeners("message");
      if (s.ready && s.up.readyState === s.up.OPEN) {
        s.up.send(JSON.stringify({ type: "cancel" }));
        s.up.close(1000);
      } else s.up.terminate();
    }
    streams.clear();
  };
  const finish = (report: boolean): void => {
    if (finished) return;
    if (report) loop?.notSentAtEnd();
    finished = true;
    stopTimers();
    loop?.freeze();
    unwatch?.();
    dropStreams();
    release();
  };
  const settled = (): Promise<void> => {
    if (!loop) return Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((ok) => (timer = setTimeout(ok, o.settleMs ?? 15_000)));
    return Promise.race([loop.settled(), late]).finally(() => clearTimeout(timer));
  };
  const fail = (code: Code, text: string, close = 1011): void => {
    if (finished || closing) return;
    closing = true;
    stopTimers();
    loop?.freeze();
    void settled().then(() => {
      const kept = loop?.remainder() ?? "";
      const msg = loop?.message ?? 1;
      log(`handsfree: error code=${code} close=${close} after ${Date.now() - started} ms, msg ${msg}: ${text}`);
      finish(true);
      send({ type: "error", code, text, msg, kept, ...(code === "send-unknown" || loop?.maybeSent ? { maybe_sent: true } : {}) });
      if (ws.readyState === ws.OPEN) ws.close(close, code);
    });
  };

  let idle = setTimeout(() => fail("idle", "no audio"), o.idleMs ?? 10_000);
  const longest = setTimeout(() => fail("too-long", "session over its time limit"), o.maxSessionMs ?? 2 * 60 * 60_000);
  const armIdle = (): void => {
    clearTimeout(idle);
    if (!muted && !reply) idle = setTimeout(() => fail("idle", "no audio"), o.idleMs ?? 10_000);
  };

  const open = (): Stream => {
    const s: Stream = {
      gen: ++gen,
      up: new WebSocket(`ws+unix://${o.socket}:/stt/stream?${new URLSearchParams({ lang })}`, {
        headers: { ...(session !== noSession ? { [sessionHeader]: session } : {}), ...(traceparent ? { traceparent } : {}) },
      }),
      opened: Date.now(),
      ready: false,
      bytes: 0,
      held: [],
      heldBytes: 0,
      retiring: false,
      heard: 0,
      settle: undefined,
    };
    streams.add(s);
    s.up.on("message", (data, binary) => {
      if (finished || binary) return;
      let f: { type?: unknown; text?: unknown; offset_ms?: unknown };
      try {
        f = JSON.parse(data.toString()) as typeof f;
      } catch {
        return fail("speech", "speech sent a frame that is not JSON");
      }
      if (f.type === "ready" && !s.ready) {
        s.ready = true;
        for (const b of s.held.splice(0)) s.up.send(b, { binary: true });
        s.heldBytes = 0;
        if (!speechReady) begin();
        return;
      }
      if ((f.type === "partial" || f.type === "final") && typeof f.text === "string" && typeof f.offset_ms === "number") {
        loop?.speech(s.gen, f as SpeechText);
        const reach = typeof (f as { duration_ms?: unknown }).duration_ms === "number" ? f.offset_ms + ((f as { duration_ms: number }).duration_ms) : f.offset_ms;
        if (f.type === "final" && s.retiring && reach >= s.heard / 32 - retireMarginMs) s.settle?.();
        return;
      }
      if (f.type === "error" && s.retiring) {
        log(`handsfree: a retired speech stream failed: ${String((f as { text?: unknown }).text)}`);
        s.settle?.();
        return;
      }
      fail("speech", f.type === "error" ? `speech: ${String((f as { text?: unknown }).text)}` : "speech ended the stream");
    });
    s.up.once("error", (e) => {
      if (s.retiring) return void streams.delete(s);
      fail("unreachable", `speech unreachable: ${e.message}`);
    });
    s.up.once("close", () => {
      if (!streams.delete(s) || s.retiring) return;
      fail("speech", "speech closed the stream");
    });
    return s;
  };

  let speechReady = false;
  const begin = (): void => {
    speechReady = true;
    if (!stop || finished || closing || !loop) return;
    loop.setStop(stop);
    const k = { ...defaultKnobs, ...o.knobs };
    send({ type: "ready", stop: { text: stop.text, source: stop.source, ...(stop.refused !== undefined ? { refused: stop.refused } : {}) }, threshold: k.threshold, gap_ms: k.gapMs, speaking: true, mute: true });
    log(`handsfree: ready aria=${short} stop=${stop.source}`);
    loop.start();
  };
  const stopLate = setTimeout(() => fail("stop", "the figaro's form did not answer in time"), o.stopReadMs ?? 5_000);
  o.figaro.stop(id).then(
    (v) => {
      clearTimeout(stopLate);
      if (finished || closing) return;
      stop = stopRule(v, fallback);
      if (speechReady) begin();
    },
    (e: unknown) => {
      clearTimeout(stopLate);
      fail("stop", `could not read the figaro's form: ${e instanceof Error ? e.message : String(e)}`);
    },
  );

  const rotate = (at: number): void => {
    const old = current as Stream;
    old.retiring = true;
    loop?.retire(old.gen, at);
    current = open();
    loop?.stream(current.gen, at);
    log(`handsfree: speech stream ${old.gen} retired after ${Date.now() - old.opened} ms, ${old.bytes} bytes`);
    retire(old);
  };

  const retire = (s: Stream): void => {
    s.heard = s.bytes;
    const silence = Buffer.alloc(3200);
    let fed = 0;
    const feed = setInterval(() => {
      if (s.up.readyState !== s.up.OPEN || fed >= 15) return;
      if (o.daily && !o.daily.counters.take([{ name: "stt-ms", amount: silence.length / 32, limit: o.daily.sttMs }])) return void (fed = 15);
      fed++;
      s.up.send(silence, { binary: true });
    }, 100);
    const late = setTimeout(() => s.settle?.(), o.retireMs ?? 1500);
    s.settle = () => {
      s.settle = undefined;
      clearInterval(feed);
      clearTimeout(late);
      s.up.removeAllListeners("message");
      streams.delete(s);
      if (s.up.readyState === s.up.OPEN) {
        s.up.send(JSON.stringify({ type: "cancel" }));
        s.up.close(1000);
      } else s.up.terminate();
      if (!finished && !closing) loop?.promote(s.gen);
    };
  };

  const toSpeech = (b: Buffer): void => {
    if (!current) return;
    let s = current;
    const due = Date.now() - s.opened >= (o.rotateMs ?? 270_000) || s.bytes + b.length > (o.rotateBytes ?? 8_640_000);
    if (s.ready && due && ![...streams].some((x) => x.retiring)) {
      rotate(clock() - b.length / 32);
      s = current as Stream;
    }
    s.bytes += b.length;
    if (s.ready) {
      s.up.send(b, { binary: true });
      return;
    }
    s.heldBytes += b.length;
    if (s.heldBytes > maxHeldBytes) return fail("unreachable", "speech not ready within 2 s of audio");
    s.held.push(b);
  };

  const hear = (b: Buffer): void => {
    if (current && o.daily && !o.daily.counters.take([{ name: "stt-ms", amount: b.length / 32, limit: o.daily.sttMs }])) return fail("budget", "the hands-free speech budget for today is spent");
    toSpeech(b);
    loop?.tick(clock());
  };

  const pause = (): void => {
    const s = current;
    current = undefined;
    if (!s) return;
    s.retiring = true;
    loop?.retire(s.gen, clock());
    retire(s);
  };

  const resume = (): void => {
    if (current || muted || (reply && mode === "retire") || ending || finished || closing) return;
    current = open();
    loop?.stream(current.gen, clock());
  };

  const fill = (): void => {
    const r = reply;
    if (!r || muted || !current || ending || finished || closing) return;
    const since = Date.now() - Math.max(lastFrame, r.from);
    if (since < (o.fillAfterMs ?? 120)) return;
    for (let owed = since * 32 - gapFilled; owed >= fillFrameBytes && reply === r && !finished && !closing; owed -= fillFrameBytes) {
      filled += fillFrameBytes;
      gapFilled += fillFrameBytes;
      r.filled += fillFrameBytes;
      hear(Buffer.alloc(fillFrameBytes));
    }
  };

  const openReply = (): void => {
    if (mode === "pass" || reply || ending || finished || closing) return;
    clearTimeout(idle);
    gapFilled = 0;
    reply = { from: Date.now(), filled: 0, cap: setTimeout(() => closeReply("cap"), maxWindowMs), filler: mode === "fill" ? every(fill, fillEveryMs) : undefined };
    if (mode === "retire") pause();
    log(`handsfree: reply began, speech stream ${mode === "retire" ? "retired" : "kept"}`);
  };

  const closeReply = (why: "quiet" | "window" | "cap"): void => {
    const r = reply;
    if (!r) return;
    reply = undefined;
    r.filler?.();
    clearTimeout(r.cap);
    log(`handsfree: reply ended by ${why} after ${Date.now() - r.from} ms${mode === "fill" ? `, ${Math.round(r.filled / 32)} ms filled` : ""}`);
    if (ending || finished || closing) return;
    resume();
    armIdle();
  };

  loop = new DecideLoop({
    aria: id,
    figaro: o.figaro,
    stop: stopRule({ text: undefined }, fallback),
    fallbackStop: fallback,
    ...(o.knobs ? { knobs: o.knobs } : {}),
    ...(o.clock ? { clock: o.clock } : {}),
    ...(o.budget
      ? { budget: o.budget }
      : o.daily
        ? {
            budget: {
              take: (calls: number, tokens: number) =>
                (o.daily as NonNullable<typeof o.daily>).counters.take([
                  { name: "decide-calls", amount: calls, limit: (o.daily as NonNullable<typeof o.daily>).decideCalls },
                  { name: "decide-tokens", amount: tokens, limit: (o.daily as NonNullable<typeof o.daily>).decideTokens },
                ]),
            },
          }
        : {}),
    emit: (f) => send(f),
    fail: (code, text) => fail(code, text),
    windowEnded: () => closeReply("window"),
    log,
  });
  current = open();
  loop.stream(current.gen, 0);
  if (o.sayRegistry) {
    const l = loop;
    unwatch = o.sayRegistry.register(session, id, { started: () => undefined, chunk: (turn, bytes) => l.sayChunk(bytes, turn), ended: (_turn, why) => l.sayEnded(why) });
  }

  ws.on("message", (data, binary) => {
    if (finished || closing) return;
    const b = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
    if (binary) {
      if (ending) return;
      if (b.length === 0 || b.length % 2 !== 0 || b.length > maxFrameBytes) return fail("bad-request", `audio frames are 2 to ${maxFrameBytes} bytes of s16le`, 1008);
      total += b.length;
      const rate = o.maxBytesPerSecond ?? 64_000;
      if (total > rate * ((Date.now() - started) / 1000) + 2 * rate) return fail("bad-request", "audio faster than twice real time", 1008);
      lastFrame = Date.now();
      gapFilled = 0;
      if (muted) return;
      armIdle();
      hear(b);
      return;
    }
    let type: unknown;
    let parsed: unknown;
    try {
      parsed = JSON.parse(b.toString());
      type = (parsed as { type?: unknown }).type;
    } catch {
      return fail("bad-request", "text frames are JSON", 1008);
    }
    if (type === "clear") {
      loop?.clear();
      return;
    }
    if (type === "speaking") {
      const { ms, turn } = parsed as { ms?: unknown; turn?: unknown };
      loop?.speaking(typeof ms === "number" ? ms : undefined, typeof turn === "number" ? turn : undefined);
      openReply();
      return;
    }
    if (type === "quiet") {
      const clipped = (parsed as { clipped_ms?: unknown }).clipped_ms;
      if (typeof clipped === "number" && Number.isFinite(clipped) && clipped >= 0) log(`handsfree: quiet clipped_ms=${Math.min(Math.round(clipped), 3_600_000)}`);
      closeReply("quiet");
      loop?.quiet();
      return;
    }
    if (type === "mute") {
      if (muted || ending) return;
      muted = true;
      clearTimeout(idle);
      mutedTimer = setTimeout(() => fail("idle", "muted too long"), o.maxMutedMs ?? 30 * 60_000);
      loop?.mute(true);
      pause();
      log(`handsfree: muted after ${Date.now() - started} ms`);
      return;
    }
    if (type === "unmute") {
      if (!muted || ending) return;
      muted = false;
      clearTimeout(mutedTimer);
      armIdle();
      resume();
      loop?.mute(false);
      log(`handsfree: unmuted after ${Date.now() - started} ms`);
      return;
    }
    if (type === "end") {
      if (ending) return;
      ending = true;
      stopTimers();
      loop?.freeze();
      void settled().then(() => {
        if (finished) return;
        const text = loop?.remainder() ?? "";
        const msg = loop?.message ?? 1;
        log(`handsfree: ended after ${Date.now() - started} ms, ${total} bytes, msg ${msg}`);
        finish(true);
        send({ type: "done", msg, text, ...(loop?.maybeSent ? { maybe_sent: true } : {}) });
        if (ws.readyState === ws.OPEN) ws.close(1000);
      });
      return;
    }
    if (type === "cancel") {
      log(`handsfree: cancelled after ${Date.now() - started} ms, ${total} bytes`);
      finish(false);
      ws.close(1000);
      return;
    }
    fail("bad-request", "text frames are {type:end}, {type:cancel}, {type:clear}, {type:speaking}, {type:quiet}, {type:mute} or {type:unmute}", 1008);
  });
  ws.once("close", () => {
    if (finished) return;
    log(`handsfree: client left after ${Date.now() - started} ms, ${total} bytes`);
    finish(false);
  });
}
