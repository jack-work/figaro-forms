export interface HandsfreeFigaro {
  stop(aria: string): Promise<string | undefined>;
  decide(question: string, context: string): Promise<number>;
  send(aria: string, text: string): Promise<void>;
}

export interface Clock {
  now(): number;
  after(ms: number, fn: () => void): () => void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

export interface LoopKnobs {
  readonly threshold: number;
  readonly gapMs: number;
  readonly failLimit: number;
  readonly maxChars: number;
  readonly supersedeMs: number;
  readonly hedgeMs: number;
}

export const defaultKnobs: LoopKnobs = { threshold: 0.9, gapMs: 100, failLimit: 5, maxChars: 40_000, supersedeMs: 700, hedgeMs: 600 };

const maxCalls = 2;

interface Check {
  readonly text: string;
  readonly said: string;
  readonly msg: number;
  readonly rule: string;
  readonly started: number;
  calls: number;
  failed: number;
  done: boolean;
  stale: boolean;
  hedge: (() => void) | undefined;
}

export const defaultStop = "the speaker ends with the words over and out";

export interface StopRule {
  readonly text: string;
  readonly source: "form" | "default";
}

export type LoopFrame =
  | { type: "partial"; msg: number; text: string }
  | { type: "check"; msg: number; p: number; ms: number }
  | { type: "sent"; msg: number; text: string }
  | { type: "stop"; text: string; source: StopRule["source"] };

export type LoopFailure = "decide" | "send" | "too-long";

export function stopRule(formValue: string | undefined, fallback: string): StopRule {
  const v = formValue?.trim();
  return v ? { text: v, source: "form" } : { text: fallback, source: "default" };
}

export function question(stop: string): string {
  const rule = stop.trim().replace(/[.\s]+$/, "");
  return `Live speech transcript, dictated to an assistant. Stop rule: ${rule}. Judging only by the stop rule, has the speaker finished, so the transcript should be sent now?`;
}

const wordOf = (token: string): string => token.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export function words(text: string): string {
  return text
    .split(/\s+/)
    .map(wordOf)
    .filter((w) => w !== "")
    .join(" ");
}

export function afterWords(text: string, prefix: string): string | undefined {
  const want = words(prefix).split(" ").filter((w) => w !== "");
  const tokens = text.split(/\s+/).filter((t) => t !== "");
  let i = 0;
  let k = 0;
  while (k < want.length) {
    if (i >= tokens.length) return undefined;
    const w = wordOf(tokens[i] as string);
    i++;
    if (w === "") continue;
    if (w !== want[k]) return undefined;
    k++;
  }
  while (i < tokens.length && wordOf(tokens[i] as string) === "") i++;
  return tokens.slice(i).join(" ");
}

export function dropWords(text: string, n: number): string {
  const tokens = text.split(/\s+/).filter((t) => t !== "");
  let i = 0;
  let k = 0;
  while (i < tokens.length && k < n) {
    if (wordOf(tokens[i] as string) !== "") k++;
    i++;
  }
  while (i < tokens.length && wordOf(tokens[i] as string) === "") i++;
  return tokens.slice(i).join(" ");
}

interface Phrase {
  readonly gen: number;
  readonly offset: number;
  raw: string;
  final: boolean;
  consumed: string[];
}

export interface SpeechText {
  readonly type: "partial" | "final";
  readonly text: string;
  readonly offset_ms: number;
}

export type Mark = readonly { readonly gen: number; readonly offset: number; readonly raw: string; readonly final: boolean }[];

const visible = (p: Phrase): string => {
  const raw = p.raw.trim();
  if (p.consumed.length === 0) return raw;
  return afterWords(raw, p.consumed.join(" ")) ?? dropWords(raw, p.consumed.length);
};

export class Transcript {
  private phrases: Phrase[] = [];

  apply(gen: number, f: SpeechText): void {
    const known = this.phrases.find((p) => p.gen === gen && p.offset === f.offset_ms);
    if (known?.final) return;
    const final = f.type === "final";
    if (known) {
      known.raw = f.text;
      known.final = final;
      return;
    }
    const phrase: Phrase = { gen, offset: f.offset_ms, raw: f.text, final, consumed: [] };
    const before = this.phrases.findIndex((p) => p.gen > gen || (p.gen === gen && p.offset > f.offset_ms));
    if (before < 0) this.phrases.push(phrase);
    else this.phrases.splice(before, 0, phrase);
  }

  text(): string {
    return this.phrases
      .map(visible)
      .filter((t) => t !== "")
      .join(" ");
  }

  mark(): Mark {
    return this.phrases.map(({ gen, offset, raw, final }) => ({ gen, offset, raw, final }));
  }

  cut(mark: Mark): void {
    for (const m of mark) {
      const at = this.phrases.findIndex((p) => p.gen === m.gen && p.offset === m.offset);
      if (at < 0) continue;
      const now = this.phrases[at] as Phrase;
      if (m.final) {
        this.phrases.splice(at, 1);
        continue;
      }
      const said = words(m.raw).split(" ").filter((w) => w !== "");
      if (said.length > now.consumed.length) now.consumed = said;
    }
  }
}

export interface LoopOptions {
  readonly aria: string;
  readonly figaro: HandsfreeFigaro;
  readonly stop: StopRule;
  readonly fallbackStop: string;
  readonly knobs?: Partial<LoopKnobs>;
  readonly clock?: Clock;
  readonly emit: (f: LoopFrame) => void;
  readonly fail: (code: LoopFailure, text: string) => void;
  readonly log?: (line: string) => void;
  readonly transcript?: Transcript;
}

export class DecideLoop {
  private readonly transcript: Transcript;
  private readonly knobs: LoopKnobs;
  private readonly clock: Clock;
  private stop: StopRule;
  private msg = 1;
  private shown = { text: "", msg: 1 };
  private judged: string | undefined;
  private live: Check | undefined;
  private calls = 0;
  private sending: Promise<void> | undefined;
  private failures = 0;
  private answeredAt = Number.NEGATIVE_INFINITY;
  private waiting: (() => void) | undefined;
  private frozen = false;

  constructor(private readonly o: LoopOptions) {
    this.knobs = { ...defaultKnobs, ...o.knobs };
    this.clock = o.clock ?? realClock;
    this.stop = o.stop;
    this.transcript = o.transcript ?? new Transcript();
  }

  start(): void {
    this.show();
    this.poke();
  }

  settled(): Promise<void> {
    return this.sending ?? Promise.resolve();
  }

  get message(): number {
    return this.msg;
  }

  remainder(): string {
    return this.transcript.text();
  }

  speech(gen: number, f: SpeechText): void {
    if (this.frozen) {
      this.transcript.apply(gen, f);
      return;
    }
    this.transcript.apply(gen, f);
    this.show();
    this.poke();
  }

  clear(): void {
    if (this.frozen) return;
    this.transcript.cut(this.transcript.mark());
    this.msg++;
    this.judged = undefined;
    this.failures = 0;
    this.show();
    this.poke();
  }

  async end(): Promise<void> {
    this.freeze();
    await this.sending;
  }

  freeze(): void {
    this.frozen = true;
    this.waiting?.();
    this.waiting = undefined;
  }

  private show(): void {
    const text = this.transcript.text();
    const moved = this.msg !== this.shown.msg;
    if (text === this.shown.text && !moved) return;
    if (moved && text === "") {
      this.shown = { text, msg: this.msg };
      return;
    }
    this.shown = { text, msg: this.msg };
    if (text.length > this.knobs.maxChars) {
      const why = `message ${this.msg} is over ${this.knobs.maxChars} characters`;
      this.freeze();
      void this.settled().then(() => this.o.fail("too-long", why));
      return;
    }
    this.o.emit({ type: "partial", msg: this.msg, text });
  }

  private poke(): void {
    if (this.frozen || this.sending || this.waiting) return;
    const text = this.transcript.text();
    const said = words(text);
    if (said === "" || said === this.judged) return;
    const live = this.live;
    if (live) {
      if (live.said === said && live.msg === this.msg && live.rule === this.stop.text) return;
      if (this.knobs.supersedeMs <= 0) return;
      const age = this.clock.now() - live.started;
      if (age < this.knobs.supersedeMs) {
        this.later(this.knobs.supersedeMs - age);
        return;
      }
      if (this.calls >= maxCalls) return;
      this.drop(live);
      this.launch(text, said);
      return;
    }
    const backoff = this.failures === 0 ? this.knobs.gapMs : this.knobs.gapMs * 2 ** this.failures;
    const wait = this.answeredAt + backoff - this.clock.now();
    if (wait > 0) {
      this.later(wait);
      return;
    }
    if (this.calls >= maxCalls) return;
    this.launch(text, said);
  }

  private later(ms: number): void {
    this.waiting = this.clock.after(ms, () => {
      this.waiting = undefined;
      this.poke();
    });
  }

  private drop(c: Check): void {
    c.stale = true;
    c.hedge?.();
    c.hedge = undefined;
    if (this.live === c) this.live = undefined;
  }

  private launch(text: string, said: string): void {
    const c: Check = { text, said, msg: this.msg, rule: this.stop.text, started: this.clock.now(), calls: 0, failed: 0, done: false, stale: false, hedge: undefined };
    this.live = c;
    this.call(c);
    if (this.knobs.hedgeMs > 0)
      c.hedge = this.clock.after(this.knobs.hedgeMs, () => {
        c.hedge = undefined;
        if (c.done || c.stale || this.frozen || this.sending || this.calls >= maxCalls) return;
        if (words(this.transcript.text()) !== c.said) return;
        this.call(c);
      });
  }

  private call(c: Check): void {
    c.calls++;
    this.calls++;
    this.o.figaro.decide(question(c.rule), c.text).then(
      (p) => this.answered(c, p),
      (e: unknown) => this.failedCall(c, e),
    );
  }

  private settle(c: Check): void {
    c.done = true;
    c.hedge?.();
    c.hedge = undefined;
    if (this.live === c) this.live = undefined;
    this.answeredAt = this.clock.now();
  }

  private answered(c: Check, p: number): void {
    this.calls--;
    if (c.done || c.stale) return this.poke();
    this.settle(c);
    if (this.frozen) return;
    this.failures = 0;
    if (c.msg !== this.msg || c.rule !== this.stop.text) return this.poke();
    this.judged = c.said;
    this.o.emit({ type: "check", msg: c.msg, p, ms: this.answeredAt - c.started });
    const now = this.transcript.text();
    if (p >= this.knobs.threshold && words(now) === c.said) return this.send(now);
    this.poke();
  }

  private failedCall(c: Check, e: unknown): void {
    this.calls--;
    c.failed++;
    if (c.done || c.stale) return this.poke();
    if (c.failed < c.calls) return;
    this.settle(c);
    if (this.frozen) return;
    this.failures++;
    this.o.log?.(`handsfree: decide failed (${this.failures} in a row): ${e instanceof Error ? e.message : String(e)}`);
    if (this.failures >= this.knobs.failLimit) {
      this.freeze();
      this.o.fail("decide", `the decide model failed ${this.failures} times in a row`);
      return;
    }
    this.poke();
  }

  private send(text: string): void {
    const mark = this.transcript.mark();
    const msg = this.msg;
    this.sending = this.o.figaro.send(this.o.aria, text).then(
      () => {
        this.sending = undefined;
        this.transcript.cut(mark);
        this.msg = Math.max(this.msg, msg + 1);
        this.judged = undefined;
        this.o.emit({ type: "sent", msg, text });
        if (this.frozen) return;
        this.show();
        this.restop();
        this.poke();
      },
      (e: unknown) => {
        this.sending = undefined;
        if (this.frozen) return;
        this.freeze();
        this.o.fail("send", `the figaro did not take the message: ${e instanceof Error ? e.message : String(e)}`);
      },
    );
  }

  private restop(): void {
    this.o.figaro.stop(this.o.aria).then(
      (v) => {
        if (this.frozen) return;
        const next = stopRule(v, this.o.fallbackStop);
        if (next.text === this.stop.text && next.source === this.stop.source) return;
        this.stop = next;
        this.judged = undefined;
        this.o.emit({ type: "stop", text: next.text, source: next.source });
        this.poke();
      },
      (e: unknown) => this.o.log?.(`handsfree: stop re-read failed, keeping the rule: ${e instanceof Error ? e.message : String(e)}`),
    );
  }
}
