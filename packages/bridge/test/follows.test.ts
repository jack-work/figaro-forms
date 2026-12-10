import { describe, expect, it } from "vitest";
import { FollowBook } from "../src/follows.js";
import fixture from "./fixtures/follow-book.json" with { type: "json" };

interface Step {
  method: string;
  params: Record<string, unknown>;
  reply: unknown;
}
interface Row {
  name: string;
  steps: Step[];
  expect: { held: Record<string, unknown>; changes: [string, string][] };
}

describe("the gateway's book of follows", () => {
  for (const row of fixture.rows as unknown as Row[]) {
    it(row.name, () => {
      const book = new FollowBook();
      const changes: [string, string][] = [];
      for (const s of row.steps) {
        const c = book.remember(s.method, JSON.stringify(s.params), s.reply ?? undefined);
        if (c) changes.push([c.method, c.aria]);
      }
      expect(changes).toEqual(row.expect.changes);
      expect(Object.fromEntries([...book.held].map(([k, v]) => [k, JSON.parse(v)]))).toEqual(row.expect.held);
    });
  }
});
