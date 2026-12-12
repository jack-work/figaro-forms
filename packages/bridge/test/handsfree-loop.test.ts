import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DecideLoop, afterWords, question, stopRule, words, type Clock, type LoopFrame, type SpeechText } from "../src/handsfree.js";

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
    readonly failure: { at: number; code: string } | null;
    readonly remainder: string;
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

async function run(row: Row) {
  const clock = new FakeClock();
  const frames: ({ at: number } & LoopFrame)[] = [];
  const decides: { at: number; context: string; rule: string }[] = [];
  const sends: { at: number; text: string }[] = [];
  let failure: { at: number; code: string } | null = null;
  let inFlight = 0;
  let maxInFlight = 0;
  const answered: number[] = [];
  const decideAnswers = [...row.decide];
  const sendAnswers = [...(row.send ?? [])];
  const stopReads = [...(row.stopReads ?? [])];
  const later = <T>(a: Answer, value: T): Promise<T> =>
    new Promise((ok, fail) => clock.after(a.ms, () => (a.error !== undefined ? fail(new Error(a.error)) : ok(value))));
  const loop = new DecideLoop({
    aria: "0123456789abcdef0123456789abcdef",
    stop: stopRule(row.form, "the speaker ends with the words over and out"),
    fallbackStop: "the speaker ends with the words over and out",
    ...(row.knobs ? { knobs: row.knobs } : {}),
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
    fail: (code) => (failure = { at: clock.t, code }),
  });
  for (const ev of row.events) {
    await clock.runUntil(ev.at);
    if ("speech" in ev) loop.speech(ev.speech.gen ?? 1, ev.speech);
    else if ("clear" in ev) loop.clear();
    else await Promise.race([loop.end(), clock.runUntil(row.until)]);
    await flush();
  }
  await clock.runUntil(row.until);
  return { frames, decides, sends, failure, remainder: loop.remainder(), maxInFlight, answered, unusedDecides: decideAnswers.length };
}

const rows = (JSON.parse(readFileSync(new URL("./fixtures/handsfree-loop.json", import.meta.url), "utf8")) as { rows: Row[] }).rows;

describe("hands-free decide loop (fixtures/handsfree-loop.json)", () => {
  it.each(rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const got = await run(row);
    expect(got.frames).toEqual(row.expect.frames);
    expect(got.decides.map(({ at, context }) => ({ at, context }))).toEqual(row.expect.decides.map(({ at, context }) => ({ at, context })));
    for (const [i, d] of row.expect.decides.entries()) if (d.rule !== undefined) expect(got.decides[i]?.rule).toBe(question(d.rule));
    expect(got.sends).toEqual(row.expect.sends);
    expect(got.failure).toEqual(row.expect.failure);
    expect(got.remainder).toBe(row.expect.remainder);
    expect(got.unusedDecides).toBe(0);
    expect(got.maxInFlight).toBeLessThanOrEqual(1);
    const gap = row.knobs?.gapMs ?? 100;
    for (const [i, d] of got.decides.entries()) if (i > 0) expect(d.at - (got.answered[i - 1] as number)).toBeGreaterThanOrEqual(gap);
  });
});

describe("hands-free words", () => {
  it.each([
    ["Over and out.", "over", "and out."],
    ["ship it over and out of here", "ship it, over and out", "of here"],
    ["Ship it. Over and out.", "ship it over and out", ""],
    ["ship it over and doubt", "ship it over and out", undefined],
    ["ship", "ship it", undefined],
  ])("%j after %j is %j", (text, prefix, rest) => {
    expect(afterWords(text, prefix)).toBe(rest);
  });

  it("compares words without case or punctuation", () => {
    expect(words("Ship it.  Over, and OUT!")).toBe("ship it over and out");
  });

  it("asks the stop rule without its trailing full stop", () => {
    expect(question("I say send it.")).toContain("Stop rule: I say send it. Judging");
  });
});
