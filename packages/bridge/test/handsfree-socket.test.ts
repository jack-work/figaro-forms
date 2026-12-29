import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { Dial, SocketEvents } from "figaro-forms";
import { startGateway } from "../src/gateway.js";
import { SayRegistry } from "../src/say-window.js";
import { handsFreeParam } from "../src/handsfree.js";
import { speechOverSocket } from "../src/speech.js";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { fakePcm, startFakeSpeech } from "./fake-speech.js";

type Step =
  | { audio: number; bytes?: number }
  | { until: string }
  | { sleep: number }
  | { text: Record<string, unknown> }
  | { second: string }
  | { next: true }
  | { dropUser: true }
  | { restoreUser: true }
  | { speechClosed: "allButLast" }
  | { endAndClose: true }
  | { say: number }
  | { sayEnded: "end" | "cancel" | "error" | "left" };

interface Gateway {
  readonly secret: string;
  readonly admin: string;
  readonly store: string;
  readonly aria: string;
  readonly outfit: string;
  readonly hf: Record<string, unknown>;
}

interface Row {
  readonly name: string;
  readonly form: { stop?: string; log?: "unreadable" | { stop?: Record<string, unknown>; system?: Record<string, unknown> } } | "refused";
  readonly decide: { p: number } | { error: string };
  readonly qua?: "refused";
  readonly quaRefusal?: string;
  readonly speech: Record<string, unknown>[][][];
  readonly speechFailAfter?: number;
  readonly speechReady?: boolean;
  readonly speechClosesOnEnd?: boolean;
  readonly speechMissing?: boolean;
  readonly speechLateFinal?: string;
  readonly userDelayMs?: Record<string, number>;
  readonly decideDelayMs?: number;
  readonly query?: string;
  readonly headers?: Record<string, string>;
  readonly hf?: Record<string, unknown>;
  readonly steps: Step[];
  readonly settleMs?: number;
  readonly expect: {
    readonly types: string[] | null;
    readonly frames?: Record<string, Record<string, unknown>>;
    readonly close: number;
    readonly reason?: string;
    readonly logs?: string[];
    readonly opens?: number;
    readonly noLog?: string[];
    readonly clientFrames?: number[];
    readonly decideKeys?: string[];
    readonly deadlineMs?: number;
    readonly quas: string[];
    readonly decides: number | null;
    readonly speechControl?: Record<string, unknown>[][];
  };
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/handsfree-socket.json", import.meta.url), "utf8")) as { gateway: Gateway; rows: Row[] };
const g = fixture.gateway;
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

function dial(port: number, query: string, headers: Record<string, string>) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/stt/handsfree${query}`, { headers: { "x-figaro-edge": g.secret, "remote-user": g.admin, ...headers } });
  cleanups.push(() => ws.terminate());
  const got: Record<string, unknown>[] = [];
  ws.on("message", (d, binary) => {
    if (!binary) got.push(JSON.parse(d.toString()) as Record<string, unknown>);
  });
  const closed = new Promise<{ code: number; reason: string }>((ok) => ws.once("close", (code, reason) => ok({ code, reason: reason.toString() })));
  const opened = new Promise<void>((ok) => ws.once("open", () => ok()));
  return { ws, got, closed, opened };
}

function delayed(sock: { send(f: string): void; close(): void }, delays: Record<string, number>) {
  return {
    send: (f: string) => {
      const method = /"method":"([^"]+)"/.exec(f)?.[1] ?? "";
      const ms = delays[method];
      if (ms === undefined) sock.send(f);
      else
        setTimeout(() => {
          try {
            sock.send(f);
          } catch {
            return;
          }
        }, ms);
    },
    close: () => sock.close(),
  };
}

function userDial(fake: FakeAria, row: Row, state: { down: boolean; live: SocketEvents | undefined }): Dial {
  return async (events) => {
    if (state.down) throw new Error("upstream down");
    state.live = events;
    return delayed(await fake.dial(events), row.userDelayMs ?? {});
  };
}

function ownDial(fake: FakeAria, row: Row): Dial {
  return async (events) => delayed(await fake.dial(events), row.decideDelayMs === undefined ? {} : { "figaro.decide": row.decideDelayMs });
}

async function run(row: Row) {
  const speech = await startFakeSpeech();
  cleanups.push(() => speech.stop());
  speech.streamScript = row.speech;
  speech.streamFailAfter = row.speechFailAfter;
  speech.streamReady = row.speechReady ?? true;
  speech.streamClosesOnEnd = row.speechClosesOnEnd ?? true;
  speech.streamLateFinal = row.speechLateFinal;
  const asUser = new FakeAria();
  const own = new FakeAria();
  asUser.addAria(g.aria);
  if (row.form === "refused") asUser.refuseForm.set(g.aria, { code: -32020, message: "refused" });
  else asUser.forms.set(g.aria, { value: row.form.stop === undefined ? { name: "invented" } : { system: { handsfree: { stop: row.form.stop } } }, version: 1, incarnation: 1 });
  const logOf = row.form === "refused" ? undefined : row.form.log;
  if (logOf !== "unreadable") {
    asUser.answers.set('figaro.form.log ["system.handsfree.stop"]', { records: [logOf?.stop ?? { version: 2, by: { principal: "user:1000" }, patch: {} }] } as never);
    asUser.answers.set('figaro.form.log ["system"]', { records: [logOf?.system ?? logOf?.stop ?? { version: 2, by: { principal: "user:1000" }, patch: {} }] } as never);
  }
  if (row.qua === "refused") asUser.refuseQua.set(g.aria, { code: -32020, message: row.quaRefusal ?? "refused" });
  if ("error" in row.decide) own.refuseMethod.set("figaro.decide", { code: -32000, message: row.decide.error });
  if ("p" in row.decide) own.answers.set("figaro.decide", { kind: "yes_no", rows: [{ option: "yes", probability: row.decide.p }, { option: "no", probability: 1 - row.decide.p }] });
  const state = { down: false, live: undefined as SocketEvents | undefined };
  const logs: string[] = [];
  const speechPath = row.speechMissing ? `${speech.path}.missing` : speech.path;
  const sayRegistry = new SayRegistry();
  const gw = await startGateway({
    sayRegistry,
    listen: { port: 0 },
    edge: { secret: g.secret, admin: g.admin, peers: ["127.0.0.1"] },
    upstream: () => userDial(asUser, row, state),
    speech: speechOverSocket(speechPath),
    speechSocket: speechPath,
    store: g.store,
    log: (line) => logs.push(line),
    handsfree: { outfit: g.outfit, decideUpstream: () => ownDial(own, row), ...g.hf, ...row.hf } as never,
  });
  cleanups.push(() => gw.close());
  const addr = gw.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const query = row.query ?? `?aria=${encodeURIComponent(`${g.store}/${g.aria}`)}`;
  let c = dial(port, query, row.headers ?? {});
  await c.opened;
  for (const step of row.steps) {
    if ("audio" in step) for (let i = 0; i < step.audio; i++) c.ws.send(fakePcm(step.bytes ?? 3200), { binary: true });
    else if ("until" in step) {
      const [type, n] = step.until.split("#");
      await until(step.until, () => c.got.filter((f) => f.type === type).length >= Number(n ?? 1));
    } else if ("sleep" in step) await tick(step.sleep);
    else if ("text" in step) c.ws.send(JSON.stringify(step.text));
    else if ("say" in step) {
      for (const w of sayRegistry.watchers("-", g.aria)) w.chunk(1, step.say, Date.now());
    } else if ("sayEnded" in step) {
      for (const w of sayRegistry.watchers("-", g.aria)) w.ended(1, step.sayEnded);
    } else if ("endAndClose" in step) {
      c.ws.send(JSON.stringify({ type: "end" }));
      c.ws.close(1000);
    }
    else if ("second" in step) {
      const second = dial(port, query, {});
      expect((await second.closed).code).toBe(1011);
      expect(second.got.map((f) => f.code)).toEqual([step.second]);
    } else if ("next" in step) {
      await c.closed;
      c = dial(port, query, {});
      await c.opened;
    } else if ("dropUser" in step) {
      state.down = true;
      state.live?.closed("dropped");
    } else if ("restoreUser" in step) state.down = false;
    else await until("older speech streams closed", () => speech.streams.length > 1 && speech.streams.slice(0, -1).every((s) => s.closed));
  }
  const close = await c.closed;
  await tick(row.settleMs ?? 0);
  const quaCalls = asUser.calls.filter((x) => x.method === "figaro.qua");
  const decideCalls = own.calls.filter((x) => x.method === "figaro.decide");
  return { got: c.got, close, quaCalls, decideCalls, delegatedDecides: asUser.calls.filter((x) => x.method === "figaro.decide").length, ownOther: own.calls.filter((x) => x.method !== "figaro.decide" && x.method !== "angelus.hello").length, speech, logs };
}

const said = (row: Row): string[] => [
  ...row.speech.flat(2).filter((f) => f.type === "partial" || f.type === "final").map((f) => String(f.text ?? "")),
  ...(row.form !== "refused" && row.form.stop !== undefined ? [row.form.stop] : []),
].filter((t) => t.trim() !== "");

describe("WS /stt/handsfree (fixtures/handsfree-socket.json)", () => {
  it.each(fixture.rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const got = await run(row);
    if (process.env.HANDSFREE_DUMP) console.log(JSON.stringify({ name: row.name, types: got.got.map((f) => f.type), unsent: got.got.filter((f) => f.type === "unsent") }));
    if (row.expect.types !== null) expect(got.got.map((f) => f.type)).toEqual(row.expect.types);
    for (const st of got.speech.streams) expect(st.frames.map((f) => f.type)).not.toContain("end");
    for (const [type, want] of Object.entries(row.expect.frames ?? {})) expect(got.got.find((f) => f.type === type)).toMatchObject(want);
    expect(got.close.code).toBe(row.expect.close);
    if (row.expect.reason !== undefined) expect(got.close.reason).toBe(row.expect.reason);
    for (const pattern of row.expect.logs ?? []) expect(got.logs.some((line) => new RegExp(pattern).test(line))).toBe(true);
    expect(got.logs.filter((line) => line.startsWith("handsfree: open "))).toHaveLength(row.expect.opens ?? 1);
    for (const line of got.logs) expect(line).not.toContain(g.aria);
    if (row.expect.clientFrames) expect(got.speech.streams.map((st) => st.audio.filter((b) => b.some((x) => x !== 0)).length)).toEqual(row.expect.clientFrames);
    for (const pattern of row.expect.noLog ?? []) expect(got.logs.filter((line) => new RegExp(pattern).test(line))).toEqual([]);
    expect(got.quaCalls.map((x) => x.params)).toEqual(row.expect.quas.map((text) => ({ figaro_id: g.aria, text, [handsFreeParam]: true })));
    if (row.expect.decides !== null) expect(got.decideCalls).toHaveLength(row.expect.decides);
    expect(got.delegatedDecides).toBe(0);
    expect(got.ownOther).toBe(0);
    for (const d of got.decideCalls) {
      expect(Object.keys(d.params).sort()).toEqual(row.expect.decideKeys ?? ["context", "deadline_ms", "outfit", "question"]);
      if (row.expect.deadlineMs !== undefined) expect(d.params.deadline_ms).toBe(row.expect.deadlineMs);
      expect(d.params.outfit).toBe(g.outfit);
    }
    const sent = got.got.find((f) => f.type === "sent");
    const ended = got.got.find((f) => f.type === "error" || f.type === "done");
    if (sent && ended) expect(String(ended.kept ?? ended.text ?? "")).not.toContain(String(sent.text));
    for (const line of got.logs) for (const words of said(row)) expect(line).not.toContain(words);
    if (row.expect.speechControl) {
      await until("speech control frames", () => got.speech.streams.length === row.expect.speechControl?.length);
      expect(got.speech.streams.map((s) => s.frames)).toEqual(row.expect.speechControl);
    }
  });
});
