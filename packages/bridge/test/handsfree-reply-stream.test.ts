import { appendFileSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { Dial } from "figaro-forms";
import { startGateway } from "../src/gateway.js";
import { handsFreeParam } from "../src/handsfree.js";
import { SayRegistry } from "../src/say-window.js";
import { DailyCounters } from "../src/daily-counters.js";
import { speechOverSocket } from "../src/speech.js";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { fakePcm, startFakeSpeech, type FakeSpeech } from "./fake-speech.js";

type Step =
  | { until: string }
  | { talk: number }
  | { silence: number }
  | { pause: number }
  | { text: Record<string, unknown> }
  | { say: number }
  | { sayEnded: "end" | "cancel" }
  | { downstream: "error" | "done" }
  | { fillTimers: number }
  | { close: true }
  | { end: true };

interface Row {
  readonly name: string;
  readonly mode: "pass" | "fill" | "retire";
  readonly hf?: Record<string, unknown>;
  readonly speech?: { idleMs?: number; busyFrom?: number; firstReadyAfterMs?: number };
  readonly dailySttMs?: number;
  readonly steps: Step[];
  readonly expect: {
    readonly quas: string[];
    readonly last: string;
    readonly streams?: number;
    readonly dropped?: number;
    readonly cancels?: number;
    readonly billedMs?: [number, number];
    readonly filledMs?: [number, number];
    readonly logs?: string[];
    readonly sttMs?: [number, number];
    readonly fillTimers?: number;
    readonly close?: number;
  };
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/handsfree-reply-stream.json", import.meta.url), "utf8")) as {
  gateway: { secret: string; admin: string; store: string; aria: string; outfit: string; hf: Record<string, unknown>; decide: { p: number } };
  phrases: string[];
  rows: Row[];
};
const g = fixture.gateway;
const frameBytes = 1280;
const frameMs = 40;

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await tick(5);
  }
}

async function paced(ws: WebSocket, frames: number, voiced: boolean): Promise<void> {
  for (let i = 0; i < frames && ws.readyState === ws.OPEN; i++) {
    ws.send(fakePcm(frameBytes, voiced ? 1 : 0), { binary: true });
    await tick(frameMs);
  }
}

async function run(row: Row, cleanups: (() => Promise<void> | void)[]) {
  const speech: FakeSpeech = await startFakeSpeech();
  cleanups.push(() => speech.stop());
  speech.streamPhrases = fixture.phrases;
  speech.streamIdleMs = row.speech?.idleMs;
  speech.streamBusyFrom = row.speech?.busyFrom;
  speech.firstReadyAfterMs = row.speech?.firstReadyAfterMs;
  const counters = new DailyCounters({});
  const timers = { live: 0 };
  const every = (fn: () => void, ms: number): (() => void) => {
    const t = setInterval(fn, ms);
    let on = true;
    timers.live++;
    return () => {
      if (on) timers.live--;
      on = false;
      clearInterval(t);
    };
  };
  const asUser = new FakeAria();
  const own = new FakeAria();
  asUser.addAria(g.aria);
  asUser.forms.set(g.aria, { value: { name: "invented" }, version: 1, incarnation: 1 });
  own.answers.set("figaro.decide", { kind: "yes_no", rows: [{ option: "yes", probability: g.decide.p }, { option: "no", probability: 1 - g.decide.p }] });
  const logs: string[] = [];
  const sayRegistry = new SayRegistry();
  const gw = await startGateway({
    sayRegistry,
    listen: { port: 0 },
    edge: { secret: g.secret, admin: g.admin, peers: ["127.0.0.1"] },
    upstream: (): Dial => async (events) => asUser.dial(events),
    speech: speechOverSocket(speech.path),
    speechSocket: speech.path,
    store: g.store,
    log: (line) => logs.push(line),
    handsfree: { outfit: g.outfit, decideUpstream: (): Dial => async (events) => own.dial(events), ...g.hf, replyStream: row.mode, every, ...(row.dailySttMs !== undefined ? { daily: { decideCalls: 1_000_000, decideTokens: 1_000_000_000, sttMs: row.dailySttMs } } : {}), ...row.hf } as never,
    ...(row.dailySttMs !== undefined ? { dailyCounters: counters } : {}),
  });
  cleanups.push(() => gw.close());
  const addr = gw.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/stt/handsfree?aria=${encodeURIComponent(`${g.store}/${g.aria}`)}`, { headers: { "x-figaro-edge": g.secret, "remote-user": g.admin } });
  cleanups.push(() => ws.terminate());
  const got: Record<string, unknown>[] = [];
  ws.on("message", (d, binary) => {
    if (!binary) got.push(JSON.parse(d.toString()) as Record<string, unknown>);
  });
  const closed = new Promise<number>((ok) => ws.once("close", (code) => ok(code)));
  await new Promise<void>((ok) => ws.once("open", () => ok()));
  for (const step of row.steps) {
    if ("until" in step) {
      const [type, n] = step.until.split("#");
      await until(step.until, () => got.filter((f) => f.type === type).length >= Number(n ?? 1));
    } else if ("talk" in step) await paced(ws, step.talk, true);
    else if ("silence" in step) await paced(ws, step.silence / frameMs, false);
    else if ("pause" in step) await tick(step.pause);
    else if ("text" in step) ws.send(JSON.stringify(step.text));
    else if ("say" in step) for (const w of sayRegistry.watchers("-", g.aria)) w.chunk(1, step.say, Date.now());
    else if ("sayEnded" in step) for (const w of sayRegistry.watchers("-", g.aria)) w.ended(1, step.sayEnded);
    else if ("downstream" in step) expect(speech.dropStream(step.downstream)).toBe(true);
    else if ("fillTimers" in step) expect(timers.live, "fill timers running").toBe(step.fillTimers);
    else if ("close" in step) ws.close(1000);
    else ws.send(JSON.stringify({ type: "end" }));
  }
  const close = await closed;
  await until("every speech stream closed", () => speech.streams.every((s) => s.closed), 5000);
  const quas = asUser.calls.filter((c) => c.method === "figaro.qua");
  const filled = logs.map((l) => /, (\d+) ms filled/.exec(l)?.[1]).filter((v) => v !== undefined).reduce((a, v) => a + Number(v), 0);
  const billedMs = speech.streams.reduce((a, s) => a + s.audio.reduce((b, x) => b + x.length, 0), 0) / 32;
  const cancels = speech.streams.reduce((a, s) => a + s.frames.filter((f) => f.type === "cancel").length, 0);
  return { got, close, quas, logs, speech, filled, billedMs, cancels, sttMs: counters.used("stt-ms"), fillTimers: timers.live };
}

describe.concurrent("/stt/handsfree reply stream modes (fixtures/handsfree-reply-stream.json)", () => {
  it.each(fixture.rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const cleanups: (() => Promise<void> | void)[] = [];
    try {
      await check(row, await run(row, cleanups));
    } finally {
      for (const c of cleanups.reverse()) await c();
    }
  }, 40_000);
});

async function check(row: Row, r: Awaited<ReturnType<typeof run>>): Promise<void> {
  const last = r.got[r.got.length - 1] ?? {};
  if (process.env.HANDSFREE_REPORT)
    appendFileSync(process.env.HANDSFREE_REPORT, JSON.stringify({ name: row.name, mode: row.mode, last: last.type === "error" ? `error:${String(last.code)}` : last.type, quas: r.quas.length, streams: r.speech.streams.length, cancels: r.cancels, billedMs: r.billedMs, filledMs: r.filled }) + "\n");
  expect(last.type === "error" ? `error:${String(last.code)}` : last.type).toBe(row.expect.last);
  expect(r.close).toBe(row.expect.close ?? (row.expect.last === "done" ? 1000 : 1011));
  if (row.expect.fillTimers !== undefined) expect(r.fillTimers, "fill timers left running").toBe(row.expect.fillTimers);
  expect(r.quas.map((q) => q.params)).toEqual(row.expect.quas.map((text) => ({ figaro_id: g.aria, text, [handsFreeParam]: true })));
  if (row.expect.streams !== undefined) expect(r.speech.streams).toHaveLength(row.expect.streams);
  if (row.expect.dropped !== undefined) expect(r.got.filter((f) => f.type === "dropped")).toHaveLength(row.expect.dropped);
  if (row.expect.cancels !== undefined) expect(r.cancels).toBe(row.expect.cancels);
  for (const s of r.speech.streams) {
    expect(s.frames.map((f) => f.type)).not.toContain("end");
    if (s.closedBy === "gateway") expect(s.frames.some((f) => f.type === "cancel") || s.closeCode === 1006).toBe(true);
  }
  if (row.expect.billedMs) {
    expect(r.billedMs).toBeGreaterThanOrEqual(row.expect.billedMs[0]);
    expect(r.billedMs).toBeLessThanOrEqual(row.expect.billedMs[1]);
  }
  if (row.expect.filledMs) {
    expect(r.filled).toBeGreaterThanOrEqual(row.expect.filledMs[0]);
    expect(r.filled).toBeLessThanOrEqual(row.expect.filledMs[1]);
  }
  if (row.expect.sttMs) {
    expect(r.sttMs).toBeGreaterThanOrEqual(row.expect.sttMs[0]);
    expect(r.sttMs).toBeLessThanOrEqual(row.expect.sttMs[1]);
  }
  for (const pattern of row.expect.logs ?? []) expect(r.logs.some((line) => new RegExp(pattern).test(line))).toBe(true);
  for (const line of r.logs) for (const words of fixture.phrases) expect(line).not.toContain(words);
}
