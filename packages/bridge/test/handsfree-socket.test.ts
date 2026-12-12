import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startGateway } from "../src/gateway.js";
import { speechOverSocket } from "../src/speech.js";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { fakePcm, startFakeSpeech } from "./fake-speech.js";

type Step = { audio: number } | { until: string } | { sleep: number } | { text: Record<string, unknown> } | { second: string };

interface Row {
  readonly name: string;
  readonly form: { stop?: string } | "refused";
  readonly decide: { p: number } | { error: string };
  readonly qua?: "refused";
  readonly speech: Record<string, unknown>[][][];
  readonly speechFailAfter?: number;
  readonly query?: string;
  readonly maxSessions?: number;
  readonly rotateMs?: number;
  readonly steps: Step[];
  readonly expect: {
    readonly types: string[];
    readonly frames?: Record<string, Record<string, unknown>>;
    readonly close: number;
    readonly quas: string[];
    readonly decides: number;
    readonly outfit?: string;
    readonly speechControl?: Record<string, unknown>[][];
  };
}

const secret = "s".repeat(40);
const ariaHex = "0123456789abcdef0123456789abcdef";
const headers = { "x-figaro-edge": secret, "remote-user": "ada-example" };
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

function dial(port: number, query: string): { ws: WebSocket; got: Record<string, unknown>[]; closed: Promise<number> } {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/stt/handsfree${query}`, { headers });
  cleanups.push(() => ws.terminate());
  const got: Record<string, unknown>[] = [];
  ws.on("message", (d, binary) => {
    if (!binary) got.push(JSON.parse(d.toString()) as Record<string, unknown>);
  });
  const closed = new Promise<number>((ok) => ws.once("close", (code) => ok(code)));
  return { ws, got, closed };
}

async function run(row: Row) {
  const speech = await startFakeSpeech();
  cleanups.push(() => speech.stop());
  speech.streamScript = row.speech;
  speech.streamFailAfter = row.speechFailAfter;
  const asUser = new FakeAria();
  const own = new FakeAria();
  asUser.addAria(ariaHex);
  if (row.form === "refused") asUser.refuseForm.set(ariaHex, { code: -32020, message: "refused" });
  else asUser.forms.set(ariaHex, { value: row.form.stop === undefined ? { name: "invented" } : { system: { handsfree: { stop: row.form.stop } } }, version: 1, incarnation: 1 });
  if (row.qua === "refused") asUser.refuseQua.set(ariaHex, { code: -32020, message: "refused" });
  if ("p" in row.decide) own.answers.set("figaro.decide", { kind: "yes_no", rows: [{ option: "yes", probability: row.decide.p }, { option: "no", probability: 1 - row.decide.p }] });
  const gw = await startGateway({
    listen: { port: 0 },
    edge: { secret, admin: "ada-example", peers: ["127.0.0.1"] },
    upstream: () => asUser.dial,
    speech: speechOverSocket(speech.path),
    speechSocket: speech.path,
    store: "sample",
    handsfree: {
      outfit: "handsfree-decide",
      decideUpstream: () => own.dial,
      knobs: { gapMs: 10, failLimit: 2 },
      ...(row.maxSessions !== undefined ? { maxSessions: row.maxSessions } : {}),
      ...(row.rotateMs !== undefined ? { rotateMs: row.rotateMs } : {}),
    },
  });
  cleanups.push(() => gw.close());
  const addr = gw.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const c = dial(port, row.query ?? `?aria=${encodeURIComponent(`sample/${ariaHex}`)}`);
  await new Promise<void>((ok) => c.ws.once("open", () => ok()));
  for (const step of row.steps) {
    if ("audio" in step) for (let i = 0; i < step.audio; i++) c.ws.send(fakePcm(3200), { binary: true });
    else if ("until" in step) {
      const [type, n] = step.until.split("#");
      await until(step.until, () => c.got.filter((f) => f.type === type).length >= Number(n ?? 1));
    }
    else if ("sleep" in step) await tick(step.sleep);
    else if ("text" in step) c.ws.send(JSON.stringify(step.text));
    else {
      const second = dial(port, `?aria=${encodeURIComponent(`sample/${ariaHex}`)}`);
      expect(await second.closed).toBe(1011);
      expect(second.got.map((f) => f.code)).toEqual([step.second]);
    }
  }
  const close = await c.closed;
  const quaCalls = asUser.calls.filter((x) => x.method === "figaro.qua");
  const decideCalls = own.calls.filter((x) => x.method === "figaro.decide");
  return { got: c.got, close, quaCalls, decideCalls, delegatedDecides: asUser.calls.filter((x) => x.method === "figaro.decide").length, speech };
}

const rows = (JSON.parse(readFileSync(new URL("./fixtures/handsfree-socket.json", import.meta.url), "utf8")) as { rows: Row[] }).rows;

describe("WS /stt/handsfree (fixtures/handsfree-socket.json)", () => {
  it.each(rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const got = await run(row);
    expect(got.got.map((f) => f.type)).toEqual(row.expect.types);
    for (const [type, want] of Object.entries(row.expect.frames ?? {})) expect(got.got.find((f) => f.type === type)).toMatchObject(want);
    expect(got.close).toBe(row.expect.close);
    expect(got.quaCalls.map((x) => ({ figaro_id: x.params.figaro_id, text: x.params.text }))).toEqual(row.expect.quas.map((text) => ({ figaro_id: ariaHex, text })));
    expect(got.decideCalls).toHaveLength(row.expect.decides);
    expect(got.delegatedDecides).toBe(0);
    for (const d of got.decideCalls) {
      expect(Object.keys(d.params).sort()).toEqual(["context", "outfit", "question"]);
      expect(d.params.outfit).toBe(row.expect.outfit ?? "handsfree-decide");
    }
    if (row.expect.speechControl) {
      await until("speech control frames", () => got.speech.streams.length === row.expect.speechControl?.length);
      expect(got.speech.streams.map((s) => s.frames)).toEqual(row.expect.speechControl);
    }
  });
});
