import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DecideLoop, afterWords, dropWords, question, stopRule, words, type Clock, type LoopFrame, type SpeechText } from "../src/handsfree.js";

interface Answer {
  readonly ms: number;
  readonly p?: number;
  readonly error?: string;
}

interface Row {
  readonly name: string;
  readonly knobs?: Record<string, number>;
  readonly form?: string;
  readonly decide: Answer[];
  readonly send?: Answer[];
  readonly stopReads?: (string | null)[];
  readonly events: ({ at: number } & ({ speech: SpeechText & { gen?: number } } | { clear: true } | { end: true }))[];
  readonly until: number;
  readonly expect: {
    readonly frames: ({ at: number } & Record<string, unknown>)[];
    readonly decides: { at: number; context: string; rule?: string }[];
    readonly sends: { at: number; text: string }[];
    readonly failure: { at: number; code: string; kept: string } | null;
    readonly remainder: string;
    readonly maxInFlight?: number;
    readonly abandoned?: number[];
  };
}

class FakeClock implements Clock {
  t = 0;
  private timers: { at: number; seq: number; fn: () => void }[] = [];
  private seq = 0;
  now(): number {
    return this.t;
  }
  after(ms: number, fn: () => void): () => void {
    const timer = { at: this.t + ms, seq: this.seq++, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((x) => x !== timer);
    };
  }
  next(): number | undefined {
    return this.timers.reduce<number | undefined>((m, x) => (m === undefined || x.at < m ? x.at : m), undefined);
  }
  async runUntil(t: number): Promise<void> {
    for (;;) {
      await flush();
      const due = this.timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = t;
    await flush();
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

interface Defaults {
  readonly aria: string;
  readonly fallbackStop: string;
  readonly knobs: Record<string, number>;
}

async function run(row: Row, d: Defaults) {
  const clock = new FakeClock();
  const frames: ({ at: number } & LoopFrame)[] = [];
  const decides: { at: number; context: string; rule: string }[] = [];
  const sends: { at: number; text: string }[] = [];
  let failure: { at: number; code: string; kept: string } | null = null;
  const logs: { at: number; line: string }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const answered: number[] = [];
  const decideAnswers = [...row.decide];
  const sendAnswers = [...(row.send ?? [])];
  const stopReads = [...(row.stopReads ?? [])];
  const later = <T>(a: Answer, value: T): Promise<T> =>
    new Promise((ok, fail) => clock.after(a.ms, () => (a.error !== undefined ? fail(new Error(a.error)) : ok(value))));
  const knobs = { ...d.knobs, ...row.knobs };
  const loop: DecideLoop = new DecideLoop({
    aria: d.aria,
    stop: stopRule(row.form, d.fallbackStop),
    fallbackStop: d.fallbackStop,
    knobs,
    clock,
    figaro: {
      stop: async () => {
        const v = stopReads.shift();
        return v === null || v === undefined ? undefined : v;
      },
      decide: (q, context) => {
        const a = decideAnswers.shift();
        if (!a) throw new Error(`decide called more often than the row answers, at ${clock.t}`);
        decides.push({ at: clock.t, context, rule: q });
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return later(a, a.p ?? 0).finally(() => {
          inFlight--;
          answered.push(clock.t);
        });
      },
      send: (_aria, text) => {
        const a = sendAnswers.shift() ?? { ms: 0 };
        sends.push({ at: clock.t, text });
        return later(a, undefined);
      },
    },
    emit: (f) => frames.push({ at: clock.t, ...f }),
    fail: (code) => (failure = { at: clock.t, code, kept: loop.remainder() }),
    log: (line) => logs.push({ at: clock.t, line }),
  });
  for (const ev of row.events) {
    await clock.runUntil(ev.at);
    if ("speech" in ev) loop.speech(ev.speech.gen ?? 1, ev.speech);
    else if ("clear" in ev) loop.clear();
    else await Promise.race([loop.end(), clock.runUntil(row.until)]);
    await flush();
  }
  await clock.runUntil(row.until);
  return { frames, decides, sends, failure, remainder: loop.remainder(), maxInFlight, answered, unusedDecides: decideAnswers.length, gap: knobs.gapMs as number, overlap: (knobs.deadlineMs as number) > 0, logs };
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/handsfree-loop.json", import.meta.url), "utf8")) as { defaults: Defaults; rows: Row[] };
const rows = fixture.rows;

describe("hands-free decide loop (fixtures/handsfree-loop.json)", () => {
  it.each(rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const got = await run(row, fixture.defaults);
    if (process.env.HANDSFREE_DUMP) console.log(JSON.stringify({ name: row.name, frames: got.frames, decides: got.decides.map(({ at, context }) => ({ at, context })), sends: got.sends, failure: got.failure, remainder: got.remainder }));
    expect(got.frames).toEqual(row.expect.frames);
    expect(got.decides.map(({ at, context }) => ({ at, context }))).toEqual(row.expect.decides.map(({ at, context }) => ({ at, context })));
    for (const [i, d] of row.expect.decides.entries()) if (d.rule !== undefined) expect(got.decides[i]?.rule).toBe(question(d.rule));
    expect(got.sends).toEqual(row.expect.sends);
    expect(got.failure).toEqual(row.expect.failure);
    expect(got.remainder).toBe(row.expect.remainder);
    expect(got.unusedDecides).toBe(0);
    expect(got.maxInFlight).toBeLessThanOrEqual(got.overlap ? 2 : 1);
    if (row.expect.maxInFlight !== undefined) expect(got.maxInFlight).toBe(row.expect.maxInFlight);
    if (row.expect.abandoned !== undefined) expect(got.logs.filter((l) => l.line.startsWith("handsfree: decide abandoned")).map((l) => l.at)).toEqual(row.expect.abandoned);
    const gap = got.gap;
    const msgs = got.frames.filter((f) => f.type === "partial").map((f) => (f as { msg: number }).msg);
    for (const [i, m] of msgs.entries()) if (i > 0) expect(m).toBeGreaterThanOrEqual(msgs[i - 1] as number);
    const failed = got.failure as { kept: string } | null;
    if (failed) for (const f of got.frames) if (f.type === "sent") expect(failed.kept.includes(f.text)).toBe(false);
    if (!got.overlap) for (const [i, d] of got.decides.entries()) if (i > 0) expect(d.at - (got.answered[i - 1] as number)).toBeGreaterThanOrEqual(gap);
  });
});

interface WordsRow {
  readonly name: string;
  readonly fn: "afterWords" | "dropWords" | "words" | "question";
  readonly args: (string | number)[];
  readonly want: string | null;
}

const wordsRows = (JSON.parse(readFileSync(new URL("./fixtures/handsfree-words.json", import.meta.url), "utf8")) as { rows: WordsRow[] }).rows;

describe("hands-free words (fixtures/handsfree-words.json)", () => {
  it.each(wordsRows.map((r) => [r.name, r] as const))("%s", (_name, row) => {
    const fns = { afterWords, dropWords, words, question } as Record<string, (...a: (string | number)[]) => string | undefined>;
    expect((fns[row.fn] as (...a: (string | number)[]) => string | undefined)(...row.args) ?? null).toBe(row.want);
  });
});
