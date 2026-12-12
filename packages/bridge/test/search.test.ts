import { describe, expect, it } from "vitest";
import fixture from "./fixtures/search.json" with { type: "json" };
import { searchOf, searchRows } from "../src/search.js";

describe("figaro.list with a query, as the gateway answers it", () => {
  for (const c of fixture.cases) {
    it(c.name, () => {
      const s = searchOf(c.params);
      if ("refused" in c && c.refused !== undefined) {
        expect(typeof s, "refused").toBe("string");
        expect(s).toContain(c.refused);
        return;
      }
      if (typeof s === "string") throw new Error(`refused: ${s}`);
      const found = searchRows(fixture.listing, s);
      expect(found.figaros.map((r) => r.id)).toEqual(c.ids);
      expect(found.next_before).toBe("next_before" in c ? c.next_before : undefined);
      if ("first" in c) expect(found.figaros[0]).toEqual(c.first);
    });
  }
});
