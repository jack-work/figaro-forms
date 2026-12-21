import { describe, expect, it } from "vitest";
import { SayRegistry, type SayWatcher } from "../src/say-window.js";

const watcher = (log: string[], name: string): SayWatcher => ({
  started: (turn) => log.push(`${name} started ${turn}`),
  chunk: (turn, bytes, at) => log.push(`${name} chunk ${turn} ${bytes} ${at}`),
  ended: (turn, why) => log.push(`${name} ended ${turn} ${why}`),
});

describe("say registry", () => {
  it("reaches only the watchers of the same session and aria, and forgets one that unregisters", () => {
    const r = new SayRegistry();
    const log: string[] = [];
    const off = r.register("sess-a", "aria-1", watcher(log, "a1"));
    r.register("sess-b", "aria-1", watcher(log, "b1"));
    for (const w of r.watchers("sess-a", "aria-1")) w.started(3);
    expect(log).toEqual(["a1 started 3"]);
    off();
    expect(r.watchers("sess-a", "aria-1")).toEqual([]);
    expect(r.watchers("sess-b", "aria-1")).toHaveLength(1);
  });
});
