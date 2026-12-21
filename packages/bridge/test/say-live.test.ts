import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { AriaClient } from "figaro-forms/aria";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { AudioHub, type AudioListener } from "../src/audio.js";
import { CharBudget } from "../src/say.js";
import { SayRegistry, type SayWatcher } from "../src/say-window.js";
import { speechOverSocket } from "../src/speech.js";
import { startFakeSpeech } from "./fake-speech.js";

type Step =
  | { finished: number; prose: string[] }
  | { open: number }
  | { prose: string; turn: number; node: number }
  | { tool: number; node: number }
  | { seal: number }
  | { done: string }
  | { say: number; as: string }
  | { cancel: string }
  | { leave: string }
  | { until: string; of?: string; type?: string; n?: number; calls?: number; closed?: number }
  | { sleep: number }
  | { update: number; nodes: readonly { node: number; prose?: string; tool?: boolean }[]; unseen?: boolean }
  | { reconnect: true }
  | { holdReads: "as-taken" | "at-release" }
  | { releaseReads: true }
  | { sayLater: number; as: string }
  | { settled: true }
  | { holdSpeech: boolean }
  | { releaseSpeech: true }
  | { untilSpoken: string }
  | { refuseRead: string };

interface Row {
  readonly name: string;
  readonly defends: string;
  readonly listeners: Record<string, string>;
  readonly maxChars?: number;
  readonly runIdleMs?: number;
  readonly sessionChars?: number;
  readonly dailyChars?: number;
  readonly voice?: string;
  readonly rejectVoice?: boolean;
  readonly failAfterFirstAudio?: boolean;
  readonly stored?: boolean | "keyed";
  readonly steps: readonly Step[];
  readonly expect: {
    readonly frames?: Record<string, readonly string[]>;
    readonly speech?: readonly (readonly Record<string, unknown>[])[];
    readonly speechUrl?: readonly { readonly has?: readonly string[]; readonly lacks?: readonly string[] }[];
    readonly closed?: readonly boolean[];
    readonly watcher?: readonly string[];
    readonly watcherBytesMatch?: boolean;
    readonly contiguous?: string;
    readonly logsLack?: readonly string[];
    readonly spoken?: string;
    readonly speechCalls?: number;
  };
}

const aria = "0123456789abcdef0123456789abcdef";
const rows = JSON.parse(readFileSync(new URL("./fixtures/say-live.json", import.meta.url), "utf8")) as { rows: Row[] };

class Tap implements AudioListener {
  readonly frames: (Record<string, unknown> | Buffer)[] = [];
  constructor(
    readonly session: string,
    readonly sayOnly: boolean,
    readonly budget: CharBudget,
  ) {}
  json(f: Record<string, unknown>): void {
    this.frames.push(f);
  }
  binary(b: Buffer): void {
    this.frames.push(b);
  }
  of(type: string): Record<string, unknown>[] {
    return this.frames.filter((f): f is Record<string, unknown> => !Buffer.isBuffer(f) && f.type === type);
  }
  shape(): string[] {
    const out: string[] = [];
    for (const f of this.frames) {
      if (Buffer.isBuffer(f) || f.type === "audio.chunk") {
        if (out[out.length - 1] !== "chunks") out.push("chunks");
        continue;
      }
      const t = String(f.type);
      const extra = t === "audio.cancel" ? ` ${String(f.why)}` : t === "error" ? ` ${String(f.code)}` : t === "audio.end" && f.cut ? " cut" : t === "audio.start" && f.live ? " live" : "";
      out.push(`${t} ${String(f.turn)}${extra}`);
    }
    return out;
  }
}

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

describe("say on a follow=say socket (fixture rows)", () => {
  for (const row of rows.rows) {
    it(`${row.name}: ${row.defends}`, async () => {
      const fake = new FakeAria();
      fake.addAria(aria);
      const speech = await startFakeSpeech();
      cleanups.push(() => speech.stop());
      speech.rejectVoice = row.rejectVoice ?? false;
      speech.failAfterFirstAudio = row.failAfterFirstAudio ?? false;
      const registry = new SayRegistry();
      const watched: string[] = [];
      let watchedBytes = 0;
      const watcher: SayWatcher = {
        started: (t) => watched.push(`started ${t}`),
        chunk: (t, b) => {
          watchedBytes += b;
          if (watched[watched.length - 1] !== `chunk ${t}`) watched.push(`chunk ${t}`);
        },
        ended: (t, why) => watched.push(`ended ${t} ${why}`),
      };
      cleanups.push(registry.register("s-1", aria, watcher));
      const logs: string[] = [];
      const hub = new AudioHub({
        connect: () => new AriaClient({ dial: fake.dial, retryMinMs: 5, releaseGraceMs: 0 }),
        speech: speechOverSocket(speech.path),
        store: "gluck",
        registry,
        log: (l) => logs.push(l),
        sayLimits: { ...(row.maxChars !== undefined ? { maxChars: row.maxChars } : {}), runIdleMs: row.runIdleMs ?? 60_000 },
        ...(row.dailyChars !== undefined ? { daily: new CharBudget(row.dailyChars) } : {}),
        ...(row.voice ? { voiceOf: async () => row.voice } : {}),
        ...(row.stored === true ? { stored: async () => true } : {}),
        ...(row.stored === "keyed" ? { stored: async (key: string) => speech.calls.some((c) => c.url.includes(`key=${encodeURIComponent(key)}`) && c.frames.some((f) => f.end === true)) } : {}),
      });
      cleanups.push(() => hub.close());
      const taps = new Map<string, Tap>();
      const leaves = new Map<string, () => void>();
      for (const [name, spec] of Object.entries(row.listeners)) {
        const [kind, chars] = spec.split(":");
        const tap = new Tap(name === "say" ? "s-1" : `s-${name}`, kind === "say", new CharBudget(chars !== undefined ? Number(chars) : (row.sessionChars ?? 50_000)));
        taps.set(name, tap);
        leaves.set(name, await hub.join(aria, tap));
      }
      const tap = (name: string): Tap => {
        const t = taps.get(name);
        if (!t) throw new Error(`no listener ${name}`);
        return t;
      };
      const spoken = (): string =>
        speech.calls
          .flatMap((c) => c.frames)
          .map((f) => (typeof f.text === "string" ? f.text : ""))
          .join("");
      let later: Promise<void> | undefined;
      for (const step of row.steps) {
        if ("finished" in step) fake.finishedTurn(aria, step.finished, "q", step.prose.map((markdown) => ({ type: "prose", role: "output", markdown }) as never));
        else if ("open" in step) fake.openTurn(aria, step.open, "q");
        else if ("prose" in step) fake.update(aria, step.turn, [{ id: step.node, set: { type: "prose", role: "output", markdown: step.prose } }]);
        else if ("tool" in step) fake.update(aria, step.tool, [{ id: step.node, set: { type: "tool", name: "bash", status: "running" } }]);
        else if ("seal" in step) fake.seal(aria, step.seal);
        else if ("done" in step) fake.done(aria, step.done);
        else if ("say" in step) await hub.say(aria, tap(step.as), step.say);
        else if ("cancel" in step) hub.cancel(aria, "client", tap(step.cancel));
        else if ("leave" in step) leaves.get(step.leave)?.();
        else if ("sleep" in step) await new Promise((ok) => setTimeout(ok, step.sleep));
        else if ("update" in step)
          fake.update(
            aria,
            step.update,
            step.nodes.map((n) => (n.tool ? { id: n.node, set: { type: "tool", name: "bash", status: "running" } } : { id: n.node, set: { type: "prose", role: "output", markdown: n.prose ?? "" } })),
            { drop: step.unseen === true },
          );
        else if ("reconnect" in step) fake.drop();
        else if ("refuseRead" in step) fake.refuseRead.set(aria, { code: -32000, message: step.refuseRead });
        else if ("holdReads" in step) {
          if (step.holdReads === "as-taken") fake.holdReadsAsTaken = true;
          else fake.holdReads = true;
        } else if ("releaseReads" in step) fake.release();
        else if ("sayLater" in step) later = hub.say(aria, tap(step.as), step.sayLater);
        else if ("settled" in step) await later;
        else if ("holdSpeech" in step) speech.holdUrl = step.holdSpeech ? "format=pcm" : undefined;
        else if ("releaseSpeech" in step) for (const f of speech.heldEnds.splice(0)) f();
        else if ("untilSpoken" in step) await until(`speech fed ${JSON.stringify(step.untilSpoken)}`, () => spoken().includes(step.untilSpoken));
        else if (step.until === "frame") await until(`${step.type} on ${step.of}`, () => tap(step.of as string).of(step.type as string).length >= (step.n ?? 1));
        else if (step.until === "speech") await until(`${step.calls} speech calls`, () => speech.calls.length >= (step.calls as number));
        else if (step.until === "closed") await until(`speech call ${step.closed} closed`, () => speech.calls[step.closed as number]?.closed === true);
        await tick(20);
      }
      const e = row.expect;
      for (const [name, shape] of Object.entries(e.frames ?? {})) expect(tap(name).shape(), name).toEqual(shape);
      if (e.speech) expect(speech.calls.map((c) => c.frames)).toEqual(e.speech);
      (e.speechUrl ?? []).forEach((u, i) => {
        for (const h of u.has ?? []) expect(speech.calls[i]?.url).toContain(h);
        for (const l of u.lacks ?? []) expect(speech.calls[i]?.url).not.toContain(l);
      });
      if (e.closed) expect(speech.calls.map((c) => c.closed)).toEqual(e.closed);
      if (e.watcher) expect(watched).toEqual(e.watcher);
      if (e.watcherBytesMatch) expect(watchedBytes).toBe(tap("say").frames.filter(Buffer.isBuffer).reduce((n, b) => n + b.length, 0));
      if (e.contiguous) {
        let offset = 0;
        for (const c of tap(e.contiguous).of("audio.chunk")) {
          expect(c.offset).toBe(offset);
          offset += c.bytes as number;
        }
      }
      for (const l of e.logsLack ?? []) expect(logs.filter((x) => x.includes(l))).toEqual([]);
      if (e.spoken !== undefined) expect(spoken()).toBe(e.spoken);
      if (e.speechCalls !== undefined) expect(speech.calls.length).toBe(e.speechCalls);
    });
  }
});

