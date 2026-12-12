import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/search.json" with { type: "json" };
import { HeldListings, prepareListing, searchOf, searchRows, type Listing } from "../src/search.js";

describe("figaro.list with a query, as the gateway answers it", () => {
  const listing = prepareListing({ figaros: fixture.listing });
  for (const c of fixture.cases) {
    it(c.name, () => {
      const s = searchOf(c.params);
      if ("refused" in c && c.refused !== undefined) {
        expect(typeof s, "refused").toBe("string");
        expect(s).toContain(c.refused);
        return;
      }
      if (typeof s === "string") throw new Error(`refused: ${s}`);
      if ("terms" in c) expect(s.terms).toEqual(c.terms);
      const found = searchRows(listing, s);
      expect(found.figaros.map((r) => r.id)).toEqual(c.ids);
      expect(found.next_before).toBe("next_before" in c ? c.next_before : undefined);
      if ("first" in c) expect(found.figaros[0]).toEqual(c.first);
    });
  }
});

describe("a held listing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is reused for 5 s, then dropped and asked for again", async () => {
    vi.useFakeTimers();
    const asked: boolean[] = [];
    const held = new HeldListings(async (global) => {
      asked.push(global);
      return prepareListing({ figaros: [] });
    });
    await held.get(false);
    vi.advanceTimersByTime(4_900);
    await held.get(false);
    expect(asked).toEqual([false]);
    vi.advanceTimersByTime(200);
    expect(held.size).toBe(0);
    await held.get(false);
    expect(asked).toEqual([false, false]);
    held.clear();
    expect(held.size).toBe(0);
  });

  it("is dropped at once when the listing fails", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const held = new HeldListings((): Promise<Listing> => {
      calls++;
      return Promise.reject(new Error("refused"));
    });
    await expect(held.get(true)).rejects.toThrow("refused");
    expect(held.size).toBe(0);
    await expect(held.get(true)).rejects.toThrow("refused");
    expect(calls).toBe(2);
  });
});
