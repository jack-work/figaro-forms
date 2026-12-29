import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DailyCounters } from "../src/daily-counters.js";

type Want = { name: string; amount: number; limit: number };
type Step = { take: Want[]; want: boolean } | { used: string; want: number } | { advanceDays: number } | { restart: true } | { crash: true } | { logs: string[] } | { writes: number } | { timers: true };

interface Row {
  readonly name: string;
  readonly persist: boolean;
  readonly steps: Step[];
}

const rows = (JSON.parse(readFileSync(new URL("./fixtures/daily-counters.json", import.meta.url), "utf8")) as { rows: Row[] }).rows;

describe("daily counters (fixtures/daily-counters.json)", () => {
  it.each(rows.map((r) => [r.name, r] as const))("%s", (_name, row) => {
    let day = new Date(2031, 4, 14, 23, 0, 0);
    const logs: string[] = [];
    const path = row.persist ? join(mkdtempSync(join(tmpdir(), "hf-counters-")), "counters.json") : undefined;
    const timers: (() => void)[] = [];
    const make = (): DailyCounters => new DailyCounters({ ...(path ? { path } : {}), now: () => day, log: (l) => logs.push(l), schedule: (_ms, fn) => timers.push(fn) });
    let c = make();
    for (const step of row.steps) {
      if ("take" in step) expect(c.take(step.take)).toBe(step.want);
      else if ("used" in step) expect(c.used(step.used)).toBe(step.want);
      else if ("advanceDays" in step) day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + step.advanceDays, 0, 30, 0);
      else if ("restart" in step) {
        c.flush();
        c = make();
      } else if ("crash" in step) c = make();
      else if ("writes" in step) expect(c.writes).toBe(step.writes);
      else if ("timers" in step) for (const fn of timers.splice(0)) fn();
      else expect(logs).toEqual(step.logs);
    }
  });
});
