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
}

export const defaultKnobs: LoopKnobs = { threshold: 0.9, gapMs: 100, failLimit: 5, maxChars: 40_000 };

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

interface Phrase {
  readonly gen: number;
  readonly offset: number;
  text: string;
  final: boolean;
}

export interface SpeechText {
  readonly type: "partial" | "final";
  readonly text: string;
  readonly offset_ms: number;
}

const keyOf = (gen: number, offset: number): string => `${gen}:${offset}`;

export class Transcript {
  private phrases: Phrase[] = [];
  private readonly carry = new Map<string, string>();

  apply(gen: number, f: SpeechText): void {
    const key = keyOf(gen, f.offset_ms);
    const at = this.phrases.findIndex((p) => p.gen === gen && p.offset === f.offset_ms);
    const known = at >= 0 ? this.phrases[at] : undefined;
    if (known?.final) return;
    const final = f.type === "final";
    let text = f.text.trim();
    const sent = this.carry.get(key);
    if (sent !== undefined) {
      text = afterWords(text, sent) ?? "";
      if (final) this.carry.delete(key);
    }
    if (known) {
      known.text = text;
      known.final = final;
      return;
    }
    const phrase: Phrase = { gen, offset: f.offset_ms, text, final };
    const before = this.phrases.findIndex((p) => p.gen > gen || (p.gen === gen && p.offset > f.offset_ms));
    if (before < 0) this.phrases.push(phrase);
    else this.phrases.splice(before, 0, phrase);
  }

  text(): string {
    return this.phrases
      .map((p) => p.text)
      .filter((t) => t !== "")
      .join(" ");
  }

  mark(): readonly Phrase[] {
    return this.phrases.map((p) => ({ ...p }));
  }

  cut(mark: readonly Phrase[]): void {
    for (const m of mark) {
      const at = this.phrases.findIndex((p) => p.gen === m.gen && p.offset === m.offset);
      if (at < 0) continue;
      const now = this.phrases[at] as Phrase;
      if (m.final) {
        this.phrases.splice(at, 1);
        continue;
      }
      if (!now.final) this.carry.set(keyOf(m.gen, m.offset), m.text);
      now.text = afterWords(now.text, m.text) ?? "";
    }
    this.phrases = this.phrases.filter((p) => p.text !== "" || !p.final);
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
}

export class DecideLoop {
  private readonly transcript = new Transcript();
  private readonly knobs: LoopKnobs;
  private readonly clock: Clock;
  private stop: StopRule;
  private msg = 1;
  private shown = "";
  private judged: string | undefined;
  private checking = false;
  private sending: Promise<void> | undefined;
  private failures = 0;
  private answeredAt = Number.NEGATIVE_INFINITY;
  private waiting: (() => void) | undefined;
  private frozen = false;

  constructor(private readonly o: LoopOptions) {
    this.knobs = { ...defaultKnobs, ...o.knobs };
    this.clock = o.clock ?? realClock;
    this.stop = o.stop;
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
    this.shown = "";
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
    if (text === this.shown) return;
    this.shown = text;
    if (text.length > this.knobs.maxChars) {
      this.freeze();
      this.o.fail("too-long", `message ${this.msg} is over ${this.knobs.maxChars} characters`);
      return;
    }
    this.o.emit({ type: "partial", msg: this.msg, text });
  }

  private poke(): void {
    if (this.frozen || this.checking || this.sending || this.waiting) return;
    const text = this.transcript.text();
    const said = words(text);
    if (said === "" || said === this.judged) return;
    const backoff = this.failures === 0 ? this.knobs.gapMs : this.knobs.gapMs * 2 ** this.failures;
    const wait = this.answeredAt + backoff - this.clock.now();
    if (wait > 0) {
      this.waiting = this.clock.after(wait, () => {
        this.waiting = undefined;
        this.poke();
      });
      return;
    }
    this.check(text, said);
  }

  private check(text: string, said: string): void {
    this.checking = true;
    const msg = this.msg;
    const rule = this.stop.text;
    const started = this.clock.now();
    this.o.figaro.decide(question(rule), text).then(
      (p) => {
        this.checking = false;
        this.answeredAt = this.clock.now();
        if (this.frozen) return;
        this.failures = 0;
        if (msg !== this.msg || rule !== this.stop.text) return this.poke();
        this.judged = said;
        this.o.emit({ type: "check", msg, p, ms: this.answeredAt - started });
        const now = this.transcript.text();
        if (p >= this.knobs.threshold && words(now) === said) return this.send(now);
        this.poke();
      },
      (e: unknown) => {
        this.checking = false;
        this.answeredAt = this.clock.now();
        if (this.frozen) return;
        this.failures++;
        this.o.log?.(`handsfree: decide failed (${this.failures} in a row): ${e instanceof Error ? e.message : String(e)}`);
        if (this.failures >= this.knobs.failLimit) {
          this.freeze();
          this.o.fail("decide", `the decide model failed ${this.failures} times in a row`);
          return;
        }
        this.poke();
      },
    );
  }

  private send(text: string): void {
    const mark = this.transcript.mark();
    const msg = this.msg;
    this.sending = this.o.figaro.send(this.o.aria, text).then(
      () => {
        this.sending = undefined;
        this.transcript.cut(mark);
        this.msg = msg + 1;
        this.judged = undefined;
        this.o.emit({ type: "sent", msg, text });
        this.shown = "";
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
