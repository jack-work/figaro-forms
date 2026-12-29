import type { InputSelector } from "./audio-selector.js";
import { pcmFormat, type SpeechDial, type SpeechSession } from "./speech.js";
import { takeSentences } from "./sentences.js";
import type { SayEnd, SayWatcher } from "./say-window.js";
import { shortAria } from "./ids.js";

export interface SayListener {
  json(frame: Record<string, unknown>): void;
  binary(pcm: Buffer): void;
}

export interface Budget {
  take(chars: number): boolean;
}

export interface SayLimits {
  readonly maxChars: number;
  readonly runIdleMs: number;
}

export const defaultSayLimits: SayLimits = { maxChars: 3000, runIdleMs: 20_000 };

export const cutLine = "The rest is on screen.";

export type SayStop = "interrupt" | "new-turn" | "client" | "reaped" | "left";

export interface SayOptions {
  readonly aria: string;
  readonly turn: number;
  readonly key: string | undefined;
  readonly input?: InputSelector;
  readonly speechKey?: string;
  readonly live: boolean;
  readonly listener: SayListener;
  readonly speech: SpeechDial;
  readonly voice: Promise<string | undefined>;
  readonly sessions: readonly string[];
  readonly limits: SayLimits;
  readonly budgets: readonly Budget[];
  readonly watchers: () => readonly SayWatcher[];
  readonly cursor: () => number;
  readonly log: (line: string) => void;
  readonly settled: () => void;
  readonly traceparent?: string;
}

const sentence = /[^]*?(?:[.!?…]["')\]*_]*\s+|\n)/y;

export function sentencesOf(text: string): string[] {
  const out: string[] = [];
  sentence.lastIndex = 0;
  let at = 0;
  for (;;) {
    sentence.lastIndex = at;
    const m = sentence.exec(text);
    if (!m || m[0] === "") break;
    out.push(m[0]);
    at += m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

export class Say {
  private readonly heard = new Map<number, number>();
  private node = -1;
  private buf = "";
  private fed = 0;
  private cut = false;
  private ended = false;
  private dead = false;
  private run: SpeechSession | undefined;
  private runTexts: string[] = [];
  private opening = false;
  private ending = false;
  private wantEnd = false;
  private readonly queue: string[] = [];
  private runs = 0;
  private voice: string | undefined;
  private voiceRead = false;
  private retried = false;
  private heardAudio = false;
  private started = false;
  private offset = 0;
  private carry = Buffer.alloc(0);
  private idle: ReturnType<typeof setTimeout> | undefined;
  private audioId: string | undefined;

  constructor(private readonly o: SayOptions) {}

  get turn(): number {
    return this.o.turn;
  }

  matches(turn: unknown, input?: InputSelector): boolean {
    return this.o.turn === turn && this.o.input?.source === input?.source && this.o.input?.part === input?.part;
  }

  get live(): boolean {
    return this.o.live;
  }

  get spoke(): boolean {
    return this.fed > 0;
  }

  prose(node: number, text: string): void {
    if (this.dead || this.ended || node < this.node) return;
    if (node > this.node) {
      if (this.node >= 0) {
        this.feed(this.buf);
        this.buf = "";
        this.feed("\n\n");
      }
      this.node = node;
    }
    const had = this.heard.get(node) ?? 0;
    if (text.length > had) {
      this.buf += text.slice(had);
      this.heard.set(node, text.length);
    }
    const { ready, rest } = takeSentences(this.buf, false);
    if (ready !== "") {
      this.buf = rest;
      this.feed(ready);
    }
  }

  other(node: number): void {
    if (!this.o.live || this.dead || this.ended || node <= this.node || this.node < 0) return;
    this.feed(this.buf);
    this.buf = "";
    this.endRun();
  }

  finish(): void {
    if (this.dead || this.ended) return;
    this.feed(this.buf);
    this.buf = "";
    if (this.dead) return;
    this.ended = true;
    this.clearIdle();
    if (this.run || this.opening) this.endRun();
    else if (this.queue.length > 0) this.openRun();
    else this.complete();
  }

  cancel(why: SayStop, tell = true): void {
    if (this.dead) return;
    this.dead = true;
    this.clearIdle();
    this.run?.cancel();
    this.run = undefined;
    this.o.log(`say cancelled aria=${shortAria(this.o.aria)} turn=${this.o.turn} why=${why} runs=${this.runs} bytes=${this.offset}`);
    if (tell && (this.started || this.fed > 0)) this.o.listener.json({ type: "audio.cancel", turn: this.o.turn, ...this.o.input, ...(this.o.key ? { key: this.o.key } : {}), why });
    this.notifyEnd(why === "left" || why === "reaped" ? "left" : "cancel");
    this.o.settled();
  }

  private feed(text: string): void {
    if (text === "" || this.dead || this.cut) return;
    if (this.fed + text.length > this.o.limits.maxChars) {
      const pieces = sentencesOf(text);
      if (pieces.length > 1) {
        for (const p of pieces) this.feed(p);
        return;
      }
      this.cut = true;
      this.o.log(`say cut aria=${shortAria(this.o.aria)} turn=${this.o.turn} at ${this.fed} chars`);
      if (!this.charge(cutLine.length + 1)) return;
      this.write(`${this.fed > 0 ? " " : ""}${cutLine}`);
      this.ended = true;
      this.clearIdle();
      if (this.run || this.opening) this.endRun();
      return;
    }
    if (!this.charge(text.length)) return;
    this.write(text);
  }

  private charge(chars: number): boolean {
    for (const b of this.o.budgets) {
      if (b.take(chars)) continue;
      this.fail("budget", "the read-aloud character budget is spent");
      return false;
    }
    this.fed += chars;
    return true;
  }

  private write(text: string): void {
    if (this.o.live && !this.ended) this.armIdle();
    if (this.run && !this.ending) {
      this.runTexts.push(text);
      this.run.write(text);
      return;
    }
    this.queue.push(text);
    if (!this.run && !this.opening) this.openRun();
  }

  private armIdle(): void {
    this.clearIdle();
    this.idle = setTimeout(() => {
      this.idle = undefined;
      if (this.dead || this.ended) return;
      this.feed(this.buf);
      this.buf = "";
      this.endRun();
    }, this.o.limits.runIdleMs);
    this.idle.unref?.();
  }

  private clearIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = undefined;
  }

  private endRun(): void {
    if (this.opening) {
      this.wantEnd = true;
      return;
    }
    if (!this.run || this.ending) return;
    this.ending = true;
    this.run.end();
  }

  private openRun(wantEnd = false): void {
    this.opening = true;
    this.wantEnd = wantEnd;
    const go = (voice: string | undefined): void => {
      if (this.dead) return;
      this.runs++;
      this.opening = false;
      this.ending = false;
      this.runTexts = this.queue.splice(0);
      this.o.log(`tts open aria=${shortAria(this.o.aria)} turn=${this.o.turn} run=${this.runs}${voice ? " voice=" + voice : ""}`);
      let session: SpeechSession;
      try {
        session = this.dial(voice);
      } catch (e) {
        this.fail("speech", e instanceof Error ? e.message : String(e));
        return;
      }
      this.run = session;
      for (const t of this.runTexts) session.write(t);
      if (this.wantEnd || this.ended) {
        this.ending = true;
        session.end();
      }
    };
    if (this.voiceRead) return go(this.voice);
    void this.o.voice.then((v) => {
      this.voiceRead = true;
      this.voice = v;
      go(v);
    });
  }

  private dial(voice: string | undefined): SpeechSession {
    const single = this.o.key !== undefined && this.runs === 1 && !this.cut;
    return this.o.speech(
      { ...(single ? { key: this.o.speechKey ?? this.o.key } : {}), ...(voice ? { voice } : {}), sessions: this.o.sessions, ...(this.o.traceparent ? { traceparent: this.o.traceparent } : {}) },
      {
        audio: (pcm) => {
          if (this.dead) return;
          this.heardAudio = true;
          this.audio(pcm);
        },
        done: (audioId) => {
          if (this.dead) return;
          this.run = undefined;
          this.ending = false;
          this.audioId = audioId;
          if (this.queue.length > 0) this.openRun();
          else if (this.ended) this.complete();
        },
        error: (text) => {
          if (this.dead) return;
          if (voice && !this.heardAudio && !this.retried) {
            this.retried = true;
            this.voice = undefined;
            this.o.log(`tts retry without voice aria=${shortAria(this.o.aria)} turn=${this.o.turn}`);
            this.queue.unshift(...this.runTexts);
            this.run = undefined;
            this.runs--;
            this.openRun(this.ending);
            return;
          }
          this.fail("speech", text);
        },
      },
    );
  }

  private audio(chunk: Buffer): void {
    const pcm = Buffer.concat([this.carry, chunk]);
    const even = pcm.length - (pcm.length % 2);
    this.carry = pcm.subarray(even);
    if (even === 0) return;
    const out = pcm.subarray(0, even);
    const l = this.o.listener;
    if (!this.started) {
      this.started = true;
      l.json({ type: "audio.start", turn: this.o.turn, ...this.o.input, ...(this.o.key ? { key: this.o.key } : {}), say: true, ...(this.o.live ? { live: true } : {}), ...pcmFormat, node: this.node, chars: this.fed, cursor: this.o.cursor() });
      for (const w of this.o.watchers()) w.started(this.o.turn);
    }
    l.json({ type: "audio.chunk", turn: this.o.turn, ...this.o.input, node: this.node, chars: this.fed, cursor: this.o.cursor(), bytes: out.length, offset: this.offset });
    l.binary(out);
    const at = Date.now();
    for (const w of this.o.watchers()) w.chunk(this.o.turn, out.length, at);
    this.offset += out.length;
  }

  private complete(): void {
    this.dead = true;
    this.clearIdle();
    if (this.fed === 0) {
      this.o.listener.json({ type: "error", turn: this.o.turn, ...this.o.input, code: "silent", text: `turn ${this.o.turn} has no output prose` });
    } else {
      this.o.log(`say done aria=${shortAria(this.o.aria)} turn=${this.o.turn} runs=${this.runs} chars=${this.fed} bytes=${this.offset}${this.cut ? " cut" : ""}`);
      const id = this.o.key !== undefined && this.runs === 1 && !this.cut && this.audioId !== undefined ? { audio_id: this.audioId } : {};
      this.o.listener.json({ type: "audio.end", turn: this.o.turn, ...this.o.input, ...(this.o.key ? { key: this.o.key } : {}), ...(this.cut ? { cut: true } : {}), ...id });
    }
    this.notifyEnd("end");
    this.o.settled();
  }

  private fail(code: string, text: string): void {
    if (this.dead) return;
    this.dead = true;
    this.clearIdle();
    this.run?.cancel();
    this.run = undefined;
    this.o.log(`say failed aria=${shortAria(this.o.aria)} turn=${this.o.turn} code=${code} runs=${this.runs} bytes=${this.offset}`);
    this.o.listener.json({ type: "error", turn: this.o.turn, ...this.o.input, code, text });
    this.notifyEnd("error");
    this.o.settled();
  }

  private notifyEnd(why: SayEnd): void {
    for (const w of this.o.watchers()) w.ended(this.o.turn, why);
  }
}

export class CharBudget implements Budget {
  private used = 0;
  constructor(private readonly limit: number) {}
  take(chars: number): boolean {
    if (this.limit <= 0) return true;
    if (this.used + chars > this.limit) return false;
    this.used += chars;
    return true;
  }
}
