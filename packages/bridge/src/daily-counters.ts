import { readFileSync, renameSync, writeFileSync } from "node:fs";

export interface DailyCountersOptions {
  readonly path?: string;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
}

interface Saved {
  day: string;
  counts: Record<string, number>;
}

const dayOf = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export class DailyCounters {
  private saved: Saved;
  private readonly now: () => Date;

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
    this.save();
    return true;
  }

  private roll(): void {
    const today = dayOf(this.now());
    if (today === this.saved.day) return;
    this.saved = { day: today, counts: {} };
    this.save();
  }

  private save(): void {
    if (this.o.path === undefined) return;
    try {
      const tmp = `${this.o.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.saved), { mode: 0o600 });
      renameSync(tmp, this.o.path);
    } catch (e) {
      this.o.log?.(`daily counters: could not save: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
