import { readFileSync, renameSync, writeFileSync } from "node:fs";

export interface DailyCountersOptions {
  readonly path?: string;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
  readonly saveEveryMs?: number;
  readonly schedule?: (ms: number, fn: () => void) => void;
}

export type Claim = "ok" | "over" | "unsaved";

interface Saved {
  day: string;
  counts: Record<string, number>;
}

const dayOf = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export class DailyCounters {
  private saved: Saved;
  private readonly now: () => Date;
  private dirty = false;
  private pending = false;
  writes = 0;

  constructor(private readonly o: DailyCountersOptions = {}) {
    this.now = o.now ?? (() => new Date());
    this.saved = { day: dayOf(this.now()), counts: {} };
    if (o.path === undefined) {
      o.log?.("daily counters: no state directory, so the daily caps are kept in memory and a restart resets them");
      return;
    }
    try {
      const read = JSON.parse(readFileSync(o.path, "utf8")) as Partial<Saved>;
      if (typeof read.day === "string" && read.counts && typeof read.counts === "object") this.saved = { day: read.day, counts: { ...read.counts } };
    } catch {
      this.saved = { day: dayOf(this.now()), counts: {} };
    }
  }

  used(name: string): number {
    this.roll();
    return this.saved.counts[name] ?? 0;
  }

  take(wants: readonly { readonly name: string; readonly amount: number; readonly limit: number }[]): boolean {
    this.roll();
    for (const w of wants) if ((this.saved.counts[w.name] ?? 0) + w.amount > w.limit) return false;
    for (const w of wants) this.saved.counts[w.name] = (this.saved.counts[w.name] ?? 0) + w.amount;
    this.later();
    return true;
  }

  claim(name: string, amount: number, limit: number): Claim {
    this.roll();
    const before = this.saved.counts[name] ?? 0;
    if (before + amount > limit) return "over";
    this.saved.counts[name] = before + amount;
    if (this.o.path !== undefined && this.save()) return "ok";
    this.saved.counts[name] = before;
    return "unsaved";
  }

  correct(name: string, by: number): void {
    if (by === 0) return;
    this.roll();
    this.saved.counts[name] = Math.max(0, (this.saved.counts[name] ?? 0) + by);
    if (!this.save()) this.later();
  }

  private roll(): void {
    const today = dayOf(this.now());
    if (today === this.saved.day) return;
    this.saved = { day: today, counts: {} };
    this.dirty = true;
    this.flush();
  }

  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.save();
  }

  private later(): void {
    this.dirty = true;
    if (this.pending || this.o.path === undefined) return;
    this.pending = true;
    const run = (): void => {
      this.pending = false;
      this.flush();
    };
    const ms = this.o.saveEveryMs ?? 5_000;
    if (this.o.schedule) this.o.schedule(ms, run);
    else setTimeout(run, ms).unref();
  }

  private save(): boolean {
    if (this.o.path === undefined) return false;
    try {
      const tmp = `${this.o.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.saved), { mode: 0o600 });
      this.writes++;
      renameSync(tmp, this.o.path);
      return true;
    } catch (e) {
      this.o.log?.(`daily counters: could not save: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
}
