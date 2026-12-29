import { describe, expect, it } from "vitest";
import { FormsClient } from "../src/client.js";
import type { EditResult } from "../src/replica.js";
import type { Json, JsonObject } from "../src/json.js";
import type { Patch } from "../src/patch.js";
import { FakeDaemon, settle } from "./fake-daemon.js";

const seed: JsonObject = { note: "old", other: 1, list: [1, 2], deep: { a: 1, b: 2 } };
const put = (key: string, was: Json, now: Json): Patch => ({ object: { Update: { [key]: { scalar: { Before: was, After: now } } } } });

function open(daemon: FakeDaemon, client: string, debounceMs = 0) {
  const c = new FormsClient({ dial: daemon.dial, client, retryMinMs: 1, retryMaxMs: 5, replica: { conflicts: "refuse", confirmTimeoutMs: 50, debounceMs } });
  return { c, r: c.retain("@f1") };
}

async function rig(o: { debounceMs?: number } = {}) {
  const daemon = new FakeDaemon();
  daemon.add("@f1", seed);
  const { c, r } = open(daemon, "mine", o.debounceMs);
  await r.ready();
  const sets = () => daemon.conns.flatMap((x) => x.received).filter((x) => x.method === "figaro.set").map((x) => x.params);
  return { daemon, c, r, sets };
}

const conflict = (key: string, now?: Json): EditResult => ({ ok: false, refusal: { key, kind: "conflict", reason: "changed meanwhile", ...(now === undefined ? {} : { now }) } });

type Edit = (r: Awaited<ReturnType<typeof rig>>["r"]) => Promise<EditResult>;
const unseen: { name: string; mine: Edit; theirs: Patch[]; want: "ok" | EditResult; stands: JsonObject; sent: number }[] = [
  { name: "nobody else writes", mine: (r) => r.set("note", "mine"), theirs: [], want: "ok", stands: { ...seed, note: "mine" }, sent: 1 },
  { name: "the same field", mine: (r) => r.set("note", "mine"), theirs: [put("note", "old", "theirs")], want: conflict("note", "theirs"), stands: { ...seed, note: "theirs" }, sent: 1 },
  { name: "the same field, to the same value", mine: (r) => r.set("note", "mine"), theirs: [put("note", "old", "mine")], want: "ok", stands: { ...seed, note: "mine" }, sent: 2 },
  { name: "another field", mine: (r) => r.set("note", "mine"), theirs: [put("other", 1, 2)], want: "ok", stands: { ...seed, note: "mine", other: 2 }, sent: 2 },
  { name: "another field, three times", mine: (r) => r.set("note", "mine"), theirs: [put("other", 1, 2), put("other", 2, 3), put("other", 3, 4)], want: "ok", stands: { ...seed, note: "mine", other: 4 }, sent: 2 },
  { name: "a neighbour inside the same object", mine: (r) => r.set("deep.a", 9), theirs: [{ object: { Update: { deep: put("b", 2, 3) } } }], want: "ok", stands: { ...seed, deep: { a: 9, b: 3 } }, sent: 2 },
  { name: "a field inside the object I replace", mine: (r) => r.set("deep", { a: 7 }), theirs: [{ object: { Update: { deep: put("b", 2, 3) } } }], want: conflict("deep", { a: 1, b: 3 }), stands: { ...seed, deep: { a: 1, b: 3 } }, sent: 1 },
  { name: "the field is removed", mine: (r) => r.set("note", "mine"), theirs: [{ object: { Delete: { note: "old" } } }], want: conflict("note"), stands: { other: 1, list: [1, 2], deep: { a: 1, b: 2 } }, sent: 1 },
  { name: "I remove what they changed", mine: (r) => r.unset("note"), theirs: [put("note", "old", "theirs")], want: conflict("note", "theirs"), stands: { ...seed, note: "theirs" }, sent: 1 },
  { name: "both remove it", mine: (r) => r.unset("note"), theirs: [{ object: { Delete: { note: "old" } } }], want: "ok", stands: { other: 1, list: [1, 2], deep: { a: 1, b: 2 } }, sent: 2 },
  { name: "both add a field of one name", mine: (r) => r.set("fresh", 1), theirs: [{ object: { Set: { fresh: null } } }], want: conflict("fresh", null), stands: { ...seed, fresh: null }, sent: 1 },
  { name: "the list I change", mine: (r) => r.set("list", [1, 2, 3]), theirs: [put("list", [1, 2], [2])], want: conflict("list", [2]), stands: { ...seed, list: [2] }, sent: 1 },
  { name: "one of the fields of one patch", mine: (r) => r.edit({ object: { Update: { note: { scalar: { Before: "old", After: "mine" } }, other: { scalar: { Before: 1, After: 5 } } } } }), theirs: [put("other", 1, 2)], want: conflict("other", 2), stands: { ...seed, other: 2 }, sent: 1 },
];

describe("an edit that is not to overwrite what the writer has not seen", () => {
  it.each(unseen)("while somebody else writes: $name", async ({ mine, theirs, want, stands, sent }) => {
    const { daemon, c, r, sets } = await rig();
    const done = mine(r);
    for (const p of theirs) daemon.write("@f1", p);
    const got = await done;
    if (want === "ok") expect(got.ok).toBe(true);
    else expect(got).toEqual(want);
    await settle();
    expect(daemon.forms.get("@f1")?.value).toEqual(stands);
    expect(r.root).toEqual(stands);
    expect(r.status.pending).toBe(0);
    expect(sets()).toHaveLength(sent);
    for (const p of sets()) expect(p).toMatchObject({ if_version: expect.any(Number) as number });
    expect(sets().some((p) => "seq" in p || "client" in p)).toBe(false);
    c.close();
  });

  it("two replicas write one field at the same time: one stands, the other hears its value", async () => {
    const { daemon, c, r } = await rig();
    const other = open(daemon, "yours");
    await other.r.ready();
    const [a, b] = await Promise.all([r.set("note", "A"), other.r.set("note", "B")]);
    expect(a.ok).toBe(true);
    expect(b).toEqual(conflict("note", "A"));
    expect([r.get("note"), other.r.get("note")]).toEqual(["A", "A"]);
    c.close();
    other.c.close();
  });

  it("several edits of my own on one field follow each other", async () => {
    const { daemon, c, r } = await rig();
    const all = await Promise.all([r.set("note", "1"), r.set("note", "2"), r.set("other", 7), r.set("note", "3")]);
    expect(all.map((x) => x.ok)).toEqual([true, true, true, true]);
    expect(daemon.forms.get("@f1")?.value).toMatchObject({ note: "3", other: 7 });
    c.close();
  });

  it("an edit on top of one that lost is refused with it", async () => {
    const { daemon, c, r } = await rig();
    const all = Promise.all([r.set("note", "1"), r.set("note", "2"), r.set("other", 7)]);
    daemon.write("@f1", put("note", "old", "theirs"));
    expect((await all).map((x) => (x.ok ? "ok" : x.refusal.kind))).toEqual(["conflict", "conflict", "ok"]);
    expect(r.root).toMatchObject({ note: "theirs", other: 7 });
    c.close();
  });

  it("what he saw is the value at the moment of the edit, not of the debounce", async () => {
    const { daemon, c, r } = await rig({ debounceMs: 30 });
    const done = r.set("note", "mine");
    daemon.write("@f1", put("note", "old", "theirs"));
    expect(await done).toEqual(conflict("note", "theirs"));
    daemon.write("@f1", put("note", "theirs", "again"));
    await settle();
    expect((await r.set("note", "mine")).ok).toBe(true);
    c.close();
  });

  it("an answer lost with the connection: the edit is found done, not applied over a newer one", async () => {
    for (const later of [undefined, "theirs"]) {
      const { daemon, c, r } = await rig();
      daemon.holdReplies = true;
      const done = r.set("note", "mine");
      for (const x of daemon.conns) x.follows.clear();
      await settle();
      expect(daemon.forms.get("@f1")?.value).toMatchObject({ note: "mine" });
      if (later) daemon.write("@f1", put("note", "mine", later));
      daemon.drop();
      daemon.holdReplies = false;
      const got = await done;
      expect(got.ok ? "ok" : got).toEqual(later ? conflict("note", later) : "ok");
      expect(daemon.forms.get("@f1")?.value).toMatchObject({ note: later ?? "mine" });
      c.close();
    }
  });

  it("an answer ahead of its delta waits for the delta, and the next edit goes out under the new version", async () => {
    const { daemon, c, r, sets } = await rig();
    const push = daemon.conns[0]!.follows;
    push.clear();
    const first = r.set("note", "1");
    const second = r.set("other", 2);
    await settle(3);
    expect(sets()).toHaveLength(1);
    expect((await Promise.all([first, second])).map((x) => x.ok)).toEqual([true, true]);
    expect(sets().map((p) => p.if_version)).toEqual([1, 2]);
    c.close();
  });

  it("a refusal that is no conflict comes back as it is", async () => {
    const { daemon, c, r } = await rig();
    daemon.refuse = () => "note is owner-held";
    expect(await r.set("note", "mine")).toEqual({ ok: false, refusal: { key: "note", kind: "refused", reason: "note is owner-held" } });
    expect(r.get("note")).toBe("old");
    c.close();
  });

  it("a form that always moves on gives up after a few tries and says so", async () => {
    const { daemon, c, r, sets } = await rig();
    let n = 1;
    daemon.refuse = () => {
      daemon.write("@f1", put("other", n, ++n));
      return `form moved: at version ${daemon.forms.get("@f1")?.version}, not 1: re-read and retry`;
    };
    expect(await r.set("note", "mine")).toMatchObject({ ok: false, refusal: { key: "note", kind: "refused" } });
    expect(sets()).toHaveLength(9);
    expect(r.get("note")).toBe("old");
    c.close();
  });
});
