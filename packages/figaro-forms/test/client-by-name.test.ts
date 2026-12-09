import { describe, expect, it } from "vitest";
import { FormsClient, parseRef } from "../src/client.js";
import { readFileSync } from "node:fs";
import { FakeDaemon, settle, type FollowAnswer } from "./fake-daemon.js";

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function setup() {
  const daemon = new FakeDaemon();
  daemon.capabilities = [...daemon.capabilities, "follow.channels", "unfollow"];
  daemon.add("@c0de0001", { title: "orders" });
  daemon.add("@c0de0002", { title: "answers" });
  daemon.name("@orders", "@c0de0001");
  const client = new FormsClient({ dial: daemon.dial, client: "n1", retryMinMs: 1, retryMaxMs: 5, releaseGraceMs: 5, callTimeoutMs: 200 });
  return { daemon, client };
}

const sent = (daemon: FakeDaemon, method: string) => daemon.conns.flatMap((c) => c.received.filter((x) => x.method === method).map((x) => x.params));

describe("a form bound by name", () => {
  it("gets the deltas the daemon sends under the canonical id it resolved", async () => {
    const { daemon, client } = setup();
    const f = client.retain("@orders");
    await f.ready();
    expect(f.get("title")).toBe("orders");
    daemon.write("@c0de0001", { object: { Set: { after: 1 } } });
    await settle();
    expect(f.get("after")).toBe(1);
    client.close();
  });

  it("reads and writes the form it resolved, by its canonical id", async () => {
    const { daemon, client } = setup();
    const f = client.retain("@orders");
    await f.ready();
    await f.set("title", "renamed");
    await settle();
    expect(daemon.forms.get("@c0de0001")!.value.title).toBe("renamed");
    expect(sent(daemon, "figaro.form").map((p) => p.figaro_id)).toEqual(["@c0de0001"]);
    expect(sent(daemon, "figaro.set").map((p) => p.figaro_id)).toEqual(["@c0de0001"]);
    client.close();
  });

  it("follows one form once for two names, and unfollows it by id when both are released", async () => {
    const { daemon, client } = setup();
    daemon.name("@queue", "@c0de0001");
    const a = client.retain("@orders");
    const b = client.retain("@queue");
    await a.ready();
    await b.ready();
    daemon.write("@c0de0001", { object: { Set: { both: true } } });
    await settle();
    expect([a.get("both"), b.get("both")]).toEqual([true, true]);
    client.release("@orders");
    await wait(30);
    expect(sent(daemon, "figaro.unfollow")).toEqual([]);
    client.release("@queue");
    await wait(30);
    expect(sent(daemon, "figaro.unfollow")).toEqual([{ figaro_id: "@c0de0001" }]);
    client.close();
  });

  it("shows a write through one name in the other name's replica once the echo arrives", async () => {
    const { daemon, client } = setup();
    daemon.name("@queue", "@c0de0001");
    const a = client.retain("@orders");
    const b = client.retain("@queue");
    await a.ready();
    await b.ready();
    await a.set("title", "through orders");
    await settle();
    expect(b.get("title")).toBe("through orders");
    expect(b.status.phase).toBe("ready");
    client.close();
  });

  it("keeps the other name live and following when one name is released", async () => {
    const { daemon, client } = setup();
    daemon.name("@queue", "@c0de0001");
    const a = client.retain("@orders");
    const b = client.retain("@queue");
    await a.ready();
    await b.ready();
    client.release("@orders");
    await wait(30);
    expect(sent(daemon, "figaro.unfollow")).toEqual([]);
    expect(daemon.conns[0]!.follows.has("@c0de0001")).toBe(true);
    daemon.write("@c0de0001", { object: { Set: { later: 2 } } });
    await settle();
    expect(b.get("later")).toBe(2);
    expect(b.status.phase).toBe("ready");
    client.close();
  });

  it("keeps following the form while its id is held after the name is released", async () => {
    const { daemon, client } = setup();
    const byName = client.retain("@orders");
    const byId = client.retain("@c0de0001");
    await byName.ready();
    await byId.ready();
    client.release("@orders");
    await wait(30);
    expect(sent(daemon, "figaro.unfollow")).toEqual([]);
    daemon.write("@c0de0001", { object: { Set: { still: 1 } } });
    await settle();
    expect(byId.get("still")).toBe(1);
    client.close();
  });

  it("fails a name nobody holds with the daemon's error", async () => {
    const { client } = setup();
    const f = client.retain("@nobody");
    await settle(40);
    expect(f.status.phase).toBe("failed");
    expect(f.status.error).toContain("no such form @nobody");
    client.close();
  });

  it("fails a name two forms hold with the daemon's words for it", async () => {
    const { daemon, client } = setup();
    daemon.name("@twice", "@c0de0001", "@c0de0002");
    const f = client.retain("@twice");
    await settle(40);
    expect(f.status.phase).toBe("failed");
    expect(f.status.error).toContain("held by 2 forms");
    client.close();
  });

  it("marks the binding gone when the form it resolved is closed", async () => {
    const { daemon, client } = setup();
    const f = client.retain("@orders");
    await f.ready();
    daemon.kill("@c0de0001");
    await settle();
    expect(f.status.phase).toBe("gone");
    client.close();
  });

  it("resolves again on reconnect and keeps the binding while the name still names the same form", async () => {
    const { daemon, client } = setup();
    const f = client.retain("@orders");
    await f.ready();
    daemon.drop();
    await settle(40);
    expect(sent(daemon, "figaro.follow").map((p) => p.figaro_id)).toEqual(["@orders", "@orders"]);
    daemon.write("@c0de0001", { object: { Set: { back: 1 } } });
    await settle();
    expect(f.get("back")).toBe(1);
    expect(f.status.phase).toBe("ready");
    client.close();
  });

  it("marks the old binding gone when the name moves to another form, and a new retain gets the new form", async () => {
    const { daemon, client } = setup();
    const f = client.retain("@orders");
    await f.ready();
    daemon.name("@orders", "@c0de0002");
    daemon.drop();
    await settle(40);
    expect(f.status.phase).toBe("gone");
    expect(f.get("title")).toBe("orders");
    daemon.write("@c0de0001", { object: { Set: { stale: 1 } } });
    await settle();
    expect(f.get("stale")).toBeUndefined();
    expect(sent(daemon, "figaro.unfollow")).toEqual([{ figaro_id: "@c0de0002" }]);
    client.release("@orders");
    await wait(30);
    const g = client.retain("@orders");
    await g.ready();
    expect(g).not.toBe(f);
    expect(g.get("title")).toBe("answers");
    client.close();
  });

  it("keeps both names' writes when two names of one form write in turn", async () => {
    const { daemon, client } = setup();
    daemon.name("@queue", "@c0de0001");
    const a = client.retain("@orders");
    const b = client.retain("@queue");
    await a.ready();
    await b.ready();
    await a.set("x", 1);
    await b.set("y", 2);
    await settle();
    expect(daemon.forms.get("@c0de0001")!.value).toMatchObject({ x: 1, y: 2 });
    expect([a.get("y"), b.get("x"), b.get("y")]).toEqual([2, 1, 2]);
    expect([a.status.pending, b.status.pending]).toEqual([0, 0]);
    client.close();
  });

  it("keeps both writes when a name and the form's id write at once", async () => {
    const { daemon, client } = setup();
    const byName = client.retain("@orders");
    const byId = client.retain("@c0de0001");
    await byName.ready();
    await byId.ready();
    await Promise.all([byName.set("x", 1), byId.set("y", 2)]);
    await settle();
    expect(daemon.forms.get("@c0de0001")!.value).toMatchObject({ x: 1, y: 2 });
    client.close();
  });

  it("keeps two names of two forms apart", async () => {
    const { daemon, client } = setup();
    daemon.name("@answers", "@c0de0002");
    const orders = client.retain("@orders");
    const answers = client.retain("@answers");
    await orders.ready();
    await answers.ready();
    daemon.write("@c0de0002", { object: { Set: { only: "answers" } } });
    await settle();
    expect([orders.get("only"), answers.get("only")]).toEqual([undefined, "answers"]);
    client.close();
  });

  it("routes an intrinsic of a name to the intrinsic only", async () => {
    const { daemon, client } = setup();
    const state = client.retain("@orders");
    const runtime = client.retain("@orders/runtime");
    await state.ready();
    await runtime.ready();
    daemon.pushRaw("@c0de0001", { schema: 2, aria_id: "@c0de0001", intrinsic: "runtime", version: 2, incarnation: 1, patch: { object: { Set: { busy: true } } } });
    await settle();
    expect([state.get("busy"), runtime.get("busy")]).toEqual([undefined, true]);
    client.close();
  });

  it("follows again when the form was unfollowed while a second name was still resolving to it", async () => {
    const { daemon, client } = setup();
    daemon.name("@queue", "@c0de0001");
    const a = client.retain("@orders");
    await a.ready();
    daemon.holdReplies = true;
    const b = client.retain("@queue");
    await settle();
    client.release("@orders");
    await wait(30);
    daemon.release();
    await b.ready();
    await settle();
    expect(daemon.conns[0]!.follows.has("@c0de0001")).toBe(true);
    daemon.write("@c0de0001", { object: { Set: { after: 1 } } });
    await settle();
    expect(b.get("after")).toBe(1);
    client.close();
  });

  it("fails a form whose follow reply does not say which form it followed", async () => {
    const { daemon, client } = setup();
    daemon.followAnswers.push({ result: { ok: true } });
    const f = client.retain("@orders");
    await settle(40);
    expect(f.status.phase).toBe("failed");
    expect(f.status.error).toContain("did not say which form");
    client.close();
  });

  it("unfollows a form released before its follow was answered", async () => {
    const { daemon, client } = setup();
    daemon.add("@c0de0003", { title: "kept" });
    const kept = client.retain("@c0de0003");
    await kept.ready();
    daemon.holdReplies = true;
    client.retain("@orders");
    client.retain("@c0de0002");
    await settle();
    client.release("@orders");
    client.release("@c0de0002");
    await wait(30);
    daemon.release();
    await settle(40);
    expect([...daemon.conns[0]!.follows]).toEqual(["@c0de0003"]);
    client.close();
  });

  it("refuses an edit made offline once the name has moved, instead of leaving it pending", async () => {
    const { daemon, client } = setup();
    const f = client.retain("@orders");
    await f.ready();
    daemon.refuseDial = "down";
    daemon.drop();
    await settle();
    const edit = f.set("title", "offline");
    daemon.name("@orders", "@c0de0002");
    daemon.refuseDial = undefined;
    await settle(40);
    await expect(edit).resolves.toMatchObject({ ok: false });
    expect(f.status.phase).toBe("gone");
    expect(daemon.forms.get("@c0de0001")!.value.title).toBe("orders");
    expect(daemon.forms.get("@c0de0002")!.value.title).toBe("answers");
    client.close();
  });

  it("gives a new binding to a retain while the moved binding is still held, and balances the old holder's release", async () => {
    const { daemon, client } = setup();
    const f = client.retain("@orders");
    await f.ready();
    daemon.name("@orders", "@c0de0002");
    daemon.drop();
    await settle(40);
    const g = client.retain("@orders");
    await g.ready();
    expect(g).not.toBe(f);
    expect(g.get("title")).toBe("answers");
    client.release("@orders");
    await wait(30);
    daemon.write("@c0de0002", { object: { Set: { held: 1 } } });
    await settle();
    expect(g.get("held")).toBe(1);
    expect(g.status.phase).toBe("ready");
    expect(sent(daemon, "figaro.unfollow")).toEqual([{ figaro_id: "@c0de0002" }]);
    expect(daemon.conns.at(-1)!.follows.has("@c0de0002")).toBe(true);
    client.close();
  });

  it("follows again, with its channels, when a moved name unfollows the form a second name is resolving to on reconnect", async () => {
    const { daemon, client } = setup();
    const f = client.retain("@orders");
    await f.ready();
    daemon.name("@orders", "@c0de0002");
    daemon.name("@queue", "@c0de0002");
    daemon.refuseDial = "down";
    daemon.drop();
    await settle();
    const q = client.retain("@queue");
    daemon.refuseDial = undefined;
    await settle(40);
    expect(f.status.phase).toBe("gone");
    await q.ready();
    const last = daemon.conns.at(-1)!;
    expect(last.received.filter((x) => x.method === "figaro.follow").map((x) => x.params)).toEqual([
      { figaro_id: "@orders", channels: ["forms"] },
      { figaro_id: "@queue", channels: ["forms"] },
      { figaro_id: "@c0de0002", channels: ["forms"] },
    ]);
    expect([...last.follows]).toEqual(["@c0de0002"]);
    daemon.write("@c0de0002", { object: { Set: { after: 1 } } });
    await settle();
    expect(q.get("after")).toBe(1);
    client.close();
  });

  it("does not follow a form again for its intrinsic once its id is followed", async () => {
    const { daemon, client } = setup();
    const state = client.retain("@c0de0001");
    await state.ready();
    const runtime = client.retain("@c0de0001/runtime");
    await runtime.ready();
    expect(sent(daemon, "figaro.follow")).toEqual([{ figaro_id: "@c0de0001", channels: ["forms"] }]);
    client.close();
  });
});

const reconnect = JSON.parse(readFileSync(new URL("./fixtures/reconnect-follow-errors.json", import.meta.url), "utf8")) as {
  rows: { case: string; answer: FollowAnswer; after: string; retained?: string; then?: string; final: string }[];
};

describe("a bound name whose follow fails at reconnect", () => {
  for (const row of reconnect.rows) {
    it(row.case, async () => {
      const { daemon, client } = setup();
      const f = client.retain("@orders");
      await f.ready();
      daemon.followAnswers.push(row.answer);
      daemon.drop();
      await ("hold" in row.answer ? wait(300) : settle(40));
      expect(f.status.phase).toBe(row.after);
      expect(client.peek("@orders") === f).toBe(row.after !== "gone");
      if (row.retained) {
        expect(client.retain("@orders")).toBe(f);
        await settle(40);
        expect(f.status.phase).toBe(row.retained);
        client.release("@orders");
      }
      if (row.then) daemon.name("@orders", row.then);
      daemon.drop();
      await settle(40);
      expect(f.status.phase).toBe(row.final);
      if (row.final === "ready") {
        daemon.write("@c0de0001", { object: { Set: { back: 1 } } });
        await settle();
        expect(f.get("back")).toBe(1);
      }
      client.close();
    });
  }
});

const refIds = JSON.parse(readFileSync(new URL("./fixtures/ref-client-ids.json", import.meta.url), "utf8")) as {
  client: string;
  rows: { case: string; ref: string; client: string }[];
};

describe("the client id each ref reads and writes under", () => {
  it("is different for every row", () => {
    expect(new Set(refIds.rows.map((r) => r.client)).size).toBe(refIds.rows.length);
  });

  for (const row of refIds.rows) {
    it(row.case, async () => {
      const daemon = new FakeDaemon();
      daemon.add("@c0de0001", { title: "orders" });
      const id = parseRef(row.ref).id;
      if (id !== "@c0de0001") daemon.name(id, "@c0de0001");
      const client = new FormsClient({ dial: daemon.dial, client: refIds.client, retryMinMs: 1, retryMaxMs: 5 });
      const f = client.retain(row.ref);
      await f.ready();
      expect(sent(daemon, "figaro.form").map((p) => p.client)).toEqual([row.client]);
      client.close();
    });
  }
});
