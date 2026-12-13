import type { Anchor, AppliedFrame, AriaClient, AriaStream, InquirySegment, Message, Node, TurnEnd } from "figaro-forms/aria";
import { pcmFormat, type SpeechDial, type SpeechSession } from "./speech.js";
import { takeSentences } from "./sentences.js";
import { redact } from "./proxy.js";
import { shortAria } from "./ids.js";
import { sessionField, sessionList } from "./session.js";
import { noTracer, type Span, type SpanContext, type Tracer } from "./trace.js";
import type { Metrics } from "./metrics.js";
import { Say as LiveSay, defaultSayLimits, type Budget, type SayLimits, type SayStop } from "./say.js";
import type { SayRegistry } from "./say-window.js";
import { inputSelector, inputKey, sayFields, speechKey, type InputSelector } from "./audio-selector.js";

export interface AudioListener {
  readonly session?: string;
  readonly sayOnly?: boolean;
  readonly budget?: Budget;
  json(frame: Record<string, unknown>): void;
  binary(pcm: Buffer): void;
}

export interface AudioHubOptions {
  readonly connect: () => AriaClient;
  readonly speech: SpeechDial;
  readonly store: string;
  readonly voiceOf?: (aria: string) => Promise<string | undefined>;
  readonly stored?: (key: string, session: string) => Promise<boolean>;
  readonly log?: (line: string) => void;
  readonly tracer?: Tracer;
  readonly metrics?: Metrics;
  readonly leaveGraceMs?: number;
  readonly registry?: SayRegistry;
  readonly sayLimits?: Partial<SayLimits>;
  readonly daily?: Budget;
}

const traceJoinMs = 120_000;

export type CancelReason = "interrupt" | "new-turn" | "client" | "reaped" | "left";

export const ariaIdPattern = /^[0-9a-f]{32}$/;

export function audioKey(store: string, aria: string, turn: number): string {
  return `${store}/${aria}:${turn}/out`;
}

interface Active {
  readonly turn: number;
  readonly key: string;
  partial: boolean;
  readonly texts: Map<number, number>;
  readonly written: string[];
  readonly voice: Promise<string | undefined>;
  node: number;
  buf: string;
  fedNode: number;
  fedChars: number;
  speech: SpeechSession | undefined;
  span: Span | undefined;
  readonly seen: number;
  starting: boolean;
  ended: boolean;
  retried: boolean;
  started: boolean;
  readonly told: Map<AudioListener, number>;
  offset: number;
  chunks: number;
  carry: Buffer;
  dead: boolean;
}

const interruptedReason = /^(interrupt|cancel|abort)/i;

interface Pending {
  readonly turn: number;
  readonly events: ((s: LiveSay) => void)[];
  stopped: SayStop | undefined;
  readonly input?: InputSelector;
}

interface Replayed {
  readonly inquiry?: string;
  readonly segments?: readonly InquirySegment[];
  readonly sealed: boolean;
  readonly nodes: Map<number, Node>;
}

const spoken = (n: Node): boolean => n.type === "prose" && n.role === "output";

class Follower {
  readonly listeners = new Set<AudioListener>();
  private active: Active | undefined;
  private stream: AriaStream | undefined;
  private offs: (() => void)[] = [];
  private finished = 0;
  private readonly lives = new Map<AudioListener, LiveSay>();
  private readonly pending = new Map<AudioListener, Pending>();
  private readonly capped = new Set<AudioListener>();

  constructor(
    readonly aria: string,
    private readonly hub: AudioHub,
  ) {}

  async attach(client: AriaClient): Promise<void> {
    const stream = client.retain(this.aria);
    stream.transcript.setClosedLimit(1);
    this.stream = stream;
    this.offs = [stream.onFrame((a) => this.onFrame(a)), stream.onTurnEnd((e) => this.onTurnEnd(e))];
    try {
      await stream.ready();
    } catch (e) {
      this.detach(client);
      throw e;
    }
    this.baseline(stream.snapshot().view.open);
  }

  private baseline(open: Message | undefined): void {
    if (this.active || !open || open.turn <= this.finished || this.live().length === 0) return;
    const a = this.begin(open.turn);
    open.nodes.forEach((n, i) => {
      if (spoken(n)) a.texts.set(open.from + i, (n.markdown ?? "").length);
    });
    a.partial = [...a.texts.values()].some((n) => n > 0);
  }

  detach(client: AriaClient): void {
    for (const off of this.offs.splice(0)) off();
    this.cancel("reaped", false);
    for (const l of [...this.lives.keys(), ...this.pending.keys()]) this.cancelSay(l, "reaped", false);
    client.release(this.aria);
  }

  cancel(why: CancelReason, tell = true): void {
    const a = this.active;
    if (!a) return;
    this.active = undefined;
    this.finished = Math.max(this.finished, a.turn);
    this.halt(a, why, tell);
  }

  private halt(a: Active, why: CancelReason, tell: boolean): void {
    a.dead = true;
    a.speech?.cancel();
    a.span?.set("tts.cancelled", why);
    a.span?.end();
    this.log(`turn cancelled aria=${shortAria(this.aria)} turn=${a.turn} why=${why} chunks=${a.chunks} bytes=${a.offset}`, this.heard(a));
    if (tell && a.started) this.tellStarted(a, { type: "audio.cancel", turn: a.turn, key: a.key, why });
    else if (tell && (a.written.length > 0 || a.buf !== "")) this.tell(a, { type: "audio.cancel", turn: a.turn, key: a.key, why });
  }

  cancelSelected(listener: AudioListener, turn: unknown, selection: Record<string, unknown>): void {
    const input = inputSelector(selection);
    if (!sayFields(selection) || (selection.source !== undefined && !input) || !Number.isSafeInteger(turn)) return;
    const p = this.pending.get(listener);
    const active = this.lives.get(listener);
    if ((p && p.turn === turn && p.input?.part === input?.part) || active?.matches(turn, input)) this.cancelSay(listener, "client");
  }

  forget(listener: AudioListener): void {
    this.listeners.delete(listener);
    this.capped.delete(listener);
  }

  cancelSay(listener: AudioListener, why: CancelReason, tell = true): void {
    const p = this.pending.get(listener);
    if (p) {
      p.stopped = why;
      this.pending.delete(listener);
    }
    this.lives.get(listener)?.cancel(why, tell);
  }

  async say(client: AriaClient, listener: AudioListener, turn: unknown, selection: Record<string, unknown> = {}): Promise<void> {
    const input = inputSelector(selection);
    const refuse = (code: string, text: string, why?: string): void => {
      this.log(`say refused aria=${shortAria(this.aria)} turn=${typeof turn === "number" && Number.isSafeInteger(turn) ? turn : "invalid"} code=${code}${why ? " " + redact(why) : ""}`, [listener]);
      listener.json({ type: "error", turn, ...input, code, text });
    };
    if (typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 1) return refuse("bad-turn", "turn must be a positive integer");
    if (!sayFields({ type: "say", turn, ...selection }) || (selection.source !== undefined && !input)) return refuse("bad-selector", "say identifies a reply turn or an input part; it does not accept text");
    if (this.lives.has(listener) || this.pending.has(listener)) return refuse("busy", "a say is already running on this socket");
    return this.sayTurn(client, listener, turn, refuse, input);
  }

  private async sayTurn(client: AriaClient, listener: AudioListener, turn: number, refuse: (code: string, text: string, why?: string) => void, input?: InputSelector): Promise<void> {
    const p: Pending = { turn, events: [], stopped: undefined, ...input && { input } };
    this.pending.set(listener, p);
    const drop = (): void => {
      if (this.pending.get(listener) === p) this.pending.delete(listener);
    };
    let replayed: Replayed | undefined;
    try {
      replayed = await this.replay(client, turn, input !== undefined);
    } catch (e) {
      drop();
      if (!p.stopped) refuse("upstream", "could not read the turn", e instanceof Error ? e.message : String(e));
      return;
    }
    if (p.stopped) return;
    if (!replayed) {
      drop();
      return refuse("bad-turn", `no turn ${turn}`);
    }
    const inputText = input ? (replayed.segments?.length ? replayed.segments[input.part]?.text : input.part === 0 ? replayed.inquiry : undefined) : undefined;
    if (input && (typeof inputText !== "string" || inputText.trim() === "")) {
      drop();
      return refuse("bad-selector", "the selected input part is missing or empty");
    }
    if (!input && !replayed.sealed && !listener.sayOnly) {
      drop();
      return refuse("open", `turn ${turn} is still running`);
    }
    const ids = [...replayed.nodes.keys()].sort((x, y) => x - y);
    const key = input ? inputKey(this.hub.options.store, this.aria, turn, input) : replayed.sealed ? audioKey(this.hub.options.store, this.aria, turn) : undefined;
    if (input || replayed.sealed) {
      if (!input && !ids.some((id) => spoken(replayed.nodes.get(id) as Node))) {
        drop();
        return refuse("silent", `turn ${turn} has no output prose`);
      }
      const have = await (this.hub.options.stored?.(speechKey(key as string) as string, sessionField(this.sessions([listener]))) ?? Promise.resolve(false)).catch(() => false);
      if (p.stopped) return;
      if (have) {
        drop();
        this.log(`say stored aria=${shortAria(this.aria)} turn=${turn}`, [listener]);
        listener.json({ type: "audio.stored", turn, ...input, key });
        return;
      }
    }
    drop();
    const o = this.hub.options;
    const say: LiveSay = new LiveSay({
      aria: this.aria,
      turn,
      key,
      live: !input && !replayed.sealed,
      ...(input ? { input, speechKey: speechKey(key as string) as string } : {}),
      listener,
      speech: o.speech,
      voice: (o.voiceOf?.(this.aria) ?? Promise.resolve(undefined)).catch(() => undefined),
      sessions: this.sessions([listener]),
      limits: { ...defaultSayLimits, ...o.sayLimits },
      budgets: [listener.budget, o.daily].filter((b): b is Budget => b !== undefined),
      watchers: () => o.registry?.watchers(listener.session ?? "", this.aria) ?? [],
      cursor: () => this.cursor(),
      log: (line) => this.log(line, [listener]),
      settled: () => {
        if (this.lives.get(listener) === say) this.lives.delete(listener);
      },
    });
    this.lives.set(listener, say);
    this.log(`say seen aria=${shortAria(this.aria)} turn=${turn}${replayed.sealed ? "" : " live"}`, [listener]);
    if (input) {
      say.prose(0, inputText as string);
      say.finish();
      return;
    }
    for (const id of ids) {
      const n = replayed.nodes.get(id) as Node;
      if (spoken(n)) say.prose(id, n.markdown ?? "");
      else say.other(id);
    }
    for (const ev of p.events) ev(say);
    if (replayed.sealed) say.finish();
  }

  private async replay(client: AriaClient, turn: number, headOnly = false): Promise<Replayed | undefined> {
    const nodes = new Map<number, Node>();
    let found = false;
    let inquiry: string | undefined;
    let segments: readonly InquirySegment[] | undefined;
    let sealed = true;
    let at: Anchor = { turn, node: 0 };
    for (;;) {
      const page = await client.read(this.aria, { at });
      for (const part of page.parts) {
        if (part.turn !== turn) continue;
        found = true;
        if (part.from === 0) {
          inquiry ??= part.inquiry;
          segments ??= part.inquiry_segments;
        }
        sealed = sealed && part.sealed;
        if (!headOnly) (part.nodes ?? []).forEach((n, i) => nodes.set(part.from + i, n));
      }
      if (headOnly || !page.next || page.next.turn !== turn) break;
      at = page.next;
    }
    return found ? { sealed, nodes, ...(inquiry !== undefined ? { inquiry } : {}), ...(segments ? { segments } : {}) } : undefined;
  }

  private tell(a: Active, frame: Record<string, unknown>): void {
    this.send(frame);
  }

  private tellStarted(a: Active, frame: Record<string, unknown>): void {
    for (const l of a.told.keys()) if (this.listeners.has(l)) l.json(frame);
  }

  private settle(a: Active): void {
    if (this.active === a) this.active = undefined;
  }

  private log(line: string, from?: Iterable<AudioListener>): void {
    this.hub.options.log?.(`${line} session=${sessionField(this.sessions(from))}`);
  }

  private sessions(from?: Iterable<AudioListener>): string[] {
    return sessionList([...(from ?? this.listeners)].map((l) => l.session));
  }

  private heard(a: Active): AudioListener[] {
    return this.live();
  }

  private live(): AudioListener[] {
    return [...this.listeners].filter((l) => !l.sayOnly && !this.capped.has(l));
  }

  private cursor(): number {
    return this.stream?.cursor ?? 0;
  }

  private send(frame: Record<string, unknown>): void {
    for (const l of this.live()) l.json(frame);
  }

  private toSays(turn: number, fn: (s: LiveSay) => void): void {
    for (const s of [...this.lives.values()]) if (s.live && s.turn === turn) fn(s);
    for (const p of this.pending.values()) if (!p.input && p.turn === turn) p.events.push(fn);
  }

  private onFrame(frame: AppliedFrame): void {
    if (frame.source === "push") {
      const next = frame.open?.turn;
      if (next !== undefined && this.active && next > this.active.turn) this.cancel("new-turn");
      if (next !== undefined) this.toEarlierSays(next, (s) => s.finish());
      for (const c of frame.nodes) {
        if (spoken(c.node)) this.hear(c.turn, c.id, c.node.markdown ?? "");
        else this.toSays(c.turn, (s) => s.other(c.id));
      }
      for (const t of frame.sealed) this.toSays(t, (s) => s.finish());
      return;
    }
    this.rejoin(frame);
  }

  private toEarlierSays(turn: number, fn: (s: LiveSay) => void): void {
    for (const s of [...this.lives.values()]) if (s.live && s.turn < turn) fn(s);
    for (const p of this.pending.values()) if (!p.input && p.turn < turn) p.events.push(fn);
  }

  private onTurnEnd(e: TurnEnd): void {
    const done = e.done;
    if (!e.replayed && done) this.toSays(e.turn, (s) => (interruptedReason.test(done.reason) ? s.cancel("interrupt") : s.finish()));
    const a = this.active;
    if (!a || a.turn !== e.turn || e.replayed || !e.done) return;
    if (interruptedReason.test(e.done.reason)) this.cancel("interrupt");
    else this.finish(a);
  }

  private hear(turn: number, id: number, text: string): void {
    this.toSays(turn, (s) => s.prose(id, text));
    let a = this.active;
    if (a && turn < a.turn) return;
    if (!a || a.turn !== turn) {
      if (turn <= this.finished) return;
      this.cancel("new-turn");
      if (this.live().length === 0) return;
      a = this.begin(turn);
    }
    if (a.ended) return;
    this.prose(a, id, text);
  }

  private rejoin(frame: AppliedFrame): void {
    const open = frame.open;
    const held = [...frame.closed, ...(open ? [open] : [])];
    for (const m of held)
      m.nodes.forEach((n, i) => {
        const id = m.from + i;
        this.toSays(m.turn, (s) => (spoken(n) ? s.prose(id, n.markdown ?? "") : s.other(id)));
      });
    for (const t of frame.sealed) this.toSays(t, (s) => s.finish());
    if (open) this.toEarlierSays(open.turn, (s) => s.finish());
    let a = this.active;
    if (open && open.turn !== a?.turn && open.turn > this.finished) {
      this.cancel("new-turn");
      if (this.live().length === 0) return;
      a = this.begin(open.turn);
      for (const m of held) {
        if (m.turn !== open.turn) continue;
        m.nodes.forEach((n, i) => {
          if (spoken(n)) (a as Active).texts.set(m.from + i, (n.markdown ?? "").length);
        });
      }
      a.partial = [...a.texts.values()].some((n) => n > 0);
      return;
    }
    if (!a || a.ended) return;
    for (const m of held) {
      if (m.turn !== a.turn) continue;
      m.nodes.forEach((n, i) => {
        if (spoken(n)) this.prose(a as Active, m.from + i, n.markdown ?? "");
      });
    }
    if (frame.sealed.includes(a.turn)) this.finish(a);
  }

  private begin(turn: number): Active {
    const voice = (this.hub.options.voiceOf?.(this.aria) ?? Promise.resolve(undefined)).catch(() => undefined);
    const a: Active = {
      turn,
      key: audioKey(this.hub.options.store, this.aria, turn),
      partial: false,
      texts: new Map(),
      written: [],
      voice,
      node: -1,
      buf: "",
      fedNode: 0,
      fedChars: 0,
      speech: undefined,
      span: undefined,
      seen: Date.now(),
      starting: false,
      ended: false,
      retried: false,
      started: false,
      told: new Map(),
      offset: 0,
      chunks: 0,
      carry: Buffer.alloc(0),
      dead: false,
    };
    this.active = a;
    this.log(`turn seen aria=${shortAria(this.aria)} turn=${turn}`);
    return a;
  }

  private prose(a: Active, node: number, text: string): void {
    if (node < a.node) return;
    if (node > a.node) {
      if (a.node >= 0) {
        this.feed(a, a.buf, a.node, a.texts.get(a.node) ?? 0);
        this.feed(a, "\n\n", a.node, a.texts.get(a.node) ?? 0);
        a.buf = "";
      }
      a.node = node;
    }
    const heard = a.texts.get(node) ?? 0;
    if (text.length > heard) {
      a.buf += text.slice(heard);
      a.texts.set(node, text.length);
    }
    const { ready, rest } = takeSentences(a.buf, false);
    if (ready !== "") {
      a.buf = rest;
      this.feed(a, ready, node, (a.texts.get(node) ?? 0) - rest.length);
    }
  }

  private finish(a: Active): void {
    if (a.buf !== "") this.feed(a, a.buf, a.node, a.texts.get(a.node) ?? 0);
    a.buf = "";
    a.ended = true;
    this.finished = Math.max(this.finished, a.turn);
    if (a.speech) a.speech.end();
    else if (!a.starting) this.settle(a);
  }

  private feed(a: Active, text: string, node: number, chars: number): void {
    if (text === "" || a.dead) return;
    if (!this.charge(a, text.length)) return;
    a.fedNode = node;
    a.fedChars = chars;
    a.written.push(text);
    if (a.speech) a.speech.write(text);
    else this.startSpeech(a);
  }

  private charge(a: Active, n: number): boolean {
    const daily = this.hub.options.daily;
    if (daily && !daily.take(n)) {
      this.budgetSpent(a);
      return false;
    }
    for (const l of this.heard(a)) {
      if (!l.budget || l.budget.take(n)) continue;
      this.capped.add(l);
      l.json({ type: "error", turn: a.turn, code: "budget", text: "the read-aloud character budget for this socket is spent" });
    }
    if (this.live().length === 0) {
      this.cancel("left", false);
      return false;
    }
    return true;
  }

  private budgetSpent(a: Active): void {
    this.settle(a);
    a.dead = true;
    a.speech?.cancel();
    a.span?.end();
    this.log(`say failed code=budget aria=${shortAria(this.aria)} turn=${a.turn}`, this.heard(a));
    this.tell(a, { type: "error", turn: a.turn, code: "budget", text: "the read-aloud character budget is spent" });
  }

  private startSpeech(a: Active): void {
    if (a.starting) return;
    a.starting = true;
    void a.voice.then((voice) => {
      if (a.dead) return;
      this.openSpeech(a, voice);
    });
  }

  private speechFailed(a: Active, text: string): void {
    this.hub.options.metrics?.count("figchat.gateway.errors", { "figchat.session": sessionField(this.sessions(this.heard(a))), kind: "speech" });
    this.settle(a);
    a.dead = true;
    a.span?.fail(redact(text).slice(0, 200));
    a.span?.end();
    this.log(`tts error aria=${shortAria(this.aria)} turn=${a.turn} chunks=${a.chunks} text=${redact(text)}`, this.heard(a));
    this.tell(a, { type: "error", turn: a.turn, code: "speech", text });
  }

  private openSpeech(a: Active, voice: string | undefined): void {
    let heard = false;
    const sessions = this.sessions(this.heard(a));
    a.span ??= (this.hub.options.tracer ?? noTracer).start("tts", this.hub.traceOf(this.aria), {
      "figaro.aria": this.aria,
      "tts.turn": a.turn,
      "figchat.session": sessionField(sessions),
    });
    this.log(`tts open aria=${shortAria(this.aria)} turn=${a.turn}${voice ? " voice=" + voice : ""}`, this.heard(a));
    let session: SpeechSession;
    try {
      session = this.openSession(a, voice, () => (heard = true), () => heard);
    } catch (e) {
      this.speechFailed(a, e instanceof Error ? e.message : String(e));
      return;
    }
    a.speech = session;
    for (const t of a.written) session.write(t);
    if (a.ended) session.end();
  }

  private openSession(a: Active, voice: string | undefined, hear: () => void, wasHeard: () => boolean): SpeechSession {
    return this.hub.options.speech(
      { ...(a.partial ? {} : { key: a.key }), ...(voice ? { voice } : {}), sessions: this.sessions(this.heard(a)), ...(this.hub.options.tracer?.recording && a.span ? { traceparent: a.span.traceparent } : {}) },
      {
        audio: (pcm) => {
          if (a.dead) return;
          hear();
          this.audio(a, pcm);
        },
        done: (audioId) => {
          if (a.dead) return;
          this.settle(a);
          a.span?.set("tts.bytes", a.offset);
          a.span?.end();
          this.log(`tts done aria=${shortAria(this.aria)} turn=${a.turn} chunks=${a.chunks} bytes=${a.offset}${audioId !== undefined ? " audio_id=" + audioId : ""}`, this.heard(a));
          this.tellStarted(a, { type: "audio.end", turn: a.turn, key: a.key, ...(a.partial ? { partial: true } : audioId !== undefined ? { audio_id: audioId } : {}) });
        },
        error: (text) => {
          if (a.dead) return;
          if (voice && !wasHeard() && !a.retried) {
            a.retried = true;
            this.log(`tts retry without voice aria=${shortAria(this.aria)} turn=${a.turn} text=${redact(text)}`, this.heard(a));
            this.openSpeech(a, undefined);
            return;
          }
          this.speechFailed(a, text);
        },
      },
    );
  }

  private audio(a: Active, chunk: Buffer): void {
    const pcm = Buffer.concat([a.carry, chunk]);
    const even = pcm.length - (pcm.length % 2);
    a.carry = pcm.subarray(even);
    if (even === 0) return;
    const out = pcm.subarray(0, even);
    if (!a.started) {
      a.started = true;
      this.hub.options.metrics?.ms("figchat.gateway.audio.first_byte_ms", Date.now() - a.seen, { "figchat.session": sessionField(this.sessions(this.heard(a))), "figaro.aria": this.aria });
    }
    const start = { type: "audio.start", turn: a.turn, key: a.key, ...(a.partial ? { partial: true } : {}), ...pcmFormat, node: a.fedNode, chars: a.fedChars, cursor: this.cursor() };
    const header = { type: "audio.chunk", turn: a.turn, node: a.fedNode, chars: a.fedChars, cursor: this.cursor(), bytes: out.length };
    for (const l of this.heard(a)) {
      let base = a.told.get(l);
      if (base === undefined) {
        a.told.set(l, (base = a.offset));
        l.json(start);
      }
      l.json({ ...header, offset: a.offset - base });
      l.binary(out);
    }
    a.offset += out.length;
    a.chunks += 1;
  }
}

export class AudioHub {
  private client: AriaClient | undefined;
  private readonly followers = new Map<string, Follower>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly reaping = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly traces = new Map<string, { context: SpanContext; at: number }>();

  constructor(readonly options: AudioHubOptions) {}

  noteTrace(aria: string, context: SpanContext): void {
    this.traces.delete(aria);
    this.traces.set(aria, { context, at: Date.now() });
    if (this.traces.size > 1000) this.traces.delete(this.traces.keys().next().value as string);
  }

  traceOf(aria: string): SpanContext | undefined {
    const t = this.traces.get(aria);
    if (!t) return undefined;
    if (Date.now() - t.at > traceJoinMs) {
      this.traces.delete(aria);
      return undefined;
    }
    return t.context;
  }

  async join(aria: string, listener: AudioListener): Promise<() => void> {
    clearTimeout(this.reaping.get(aria));
    this.reaping.delete(aria);
    let f = this.followers.get(aria);
    if (!f) {
      f = new Follower(aria, this);
      this.followers.set(aria, f);
      const client = (this.client ??= this.options.connect());
      const attached = f.attach(client).catch((e: unknown) => {
        this.followers.delete(aria);
        this.release();
        throw e;
      });
      this.pending.set(aria, attached);
    }
    f.listeners.add(listener);
    const follower = f;
    try {
      await this.pending.get(aria);
    } catch (e) {
      follower.listeners.delete(listener);
      throw e;
    }
    return () => {
      follower.cancelSay(listener, "left", false);
      follower.forget(listener);
      if (follower.listeners.size > 0 || this.followers.get(aria) !== follower) return;
      const reap = (): void => {
        this.reaping.delete(aria);
        if (follower.listeners.size > 0 || this.followers.get(aria) !== follower) return;
        this.followers.delete(aria);
        this.pending.delete(aria);
        if (this.client) follower.detach(this.client);
        this.release();
      };
      const grace = this.options.leaveGraceMs ?? 15_000;
      if (grace <= 0) return reap();
      const t = setTimeout(reap, grace);
      t.unref?.();
      this.reaping.set(aria, t);
    };
  }

  cancel(aria: string, why: CancelReason, listener?: AudioListener): void {
    const f = this.followers.get(aria);
    if (!listener?.sayOnly) f?.cancel(why);
    if (listener) f?.cancelSay(listener, why);
  }

  cancelSelected(aria: string, listener: AudioListener, turn: unknown, selection: Record<string, unknown>): void {
    this.followers.get(aria)?.cancelSelected(listener, turn, selection);
  }

  async say(aria: string, listener: AudioListener, turn: unknown, selection: Record<string, unknown> = {}): Promise<void> {
    const f = this.followers.get(aria);
    if (!f || !this.client) return;
    await f.say(this.client, listener, turn, selection);
  }

  close(): void {
    for (const t of this.reaping.values()) clearTimeout(t);
    this.reaping.clear();
    for (const f of this.followers.values()) if (this.client) f.detach(this.client);
    this.followers.clear();
    this.client?.close();
    this.client = undefined;
  }

  private release(): void {
    if (this.followers.size > 0) return;
    this.client?.close();
    this.client = undefined;
  }
}
