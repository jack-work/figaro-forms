import { readFileSync } from "node:fs";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { startGateway } from "../src/gateway.js";
import { startFakeSpeech } from "./fake-speech.js";
import { speechOverSocket } from "../src/speech.js";

interface Row {
  readonly name: string;
  readonly inquiry: string;
  readonly segments?: readonly { readonly text: string; readonly sender?: string; readonly name?: string }[];
  readonly reply: string;
  readonly sealed?: boolean;
  readonly plainSocket?: boolean;
  readonly deniedUser?: string;
  readonly readRefused?: string;
  readonly voice?: string;
  readonly maxChars?: number;
  readonly sessionChars?: number;
  readonly dailyChars?: number;
  readonly cached?: { readonly key: string; readonly id: string };
  readonly holdSpeech?: boolean;
  readonly steps: readonly Record<string, unknown>[];
  readonly expect: {
    readonly frames: readonly Record<string, unknown>[];
    readonly spoken: string;
    readonly speechKey?: string | null;
    readonly endLacks?: readonly string[];
    readonly replayKey?: string;
    readonly speechCalls?: number;
    readonly storedLookups?: number;
    readonly replays?: number;
  };
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/input-say.json", import.meta.url), "utf8")) as { aria: string; store: string; ready: Record<string, unknown>; rows: Row[] };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(what: string, test: () => boolean): Promise<void> {
  const end = Date.now() + 3000;
  while (!test()) {
    if (Date.now() >= end) throw new Error(`waiting for ${what}`);
    await tick(5);
  }
}

describe("tapped input over authenticated /audio (fixtures)", () => {
  for (const row of fixture.rows) {
    it(row.name, async () => {
      const fake = new FakeAria();
      fake.addAria(fixture.aria);
      const speech = await startFakeSpeech();
      cleanups.push(() => speech.stop());
      if (row.holdSpeech) speech.holdUrl = "format=pcm";
      if (row.cached) speech.keyed[row.cached.key] = row.cached.id;
      fake.openTurn(fixture.aria, 41, row.inquiry, row.segments ? [...row.segments] : undefined);
      fake.update(fixture.aria, 41, [{ id: 0, set: { type: "prose", role: "output", markdown: row.reply } }]);
      if (row.sealed) fake.seal(fixture.aria, 41);
      if (row.voice) fake.addForm(fixture.aria, { system: { voice: row.voice } });
      const lines: string[] = [];
      const secret = "synthetic-gateway-edge".repeat(2);
      const gw = await startGateway({
        listen: { port: 0 },
        edge: { secret, admin: "reader", peers: ["127.0.0.1"] },
        upstream: () => fake.dial,
        speech: speechOverSocket(speech.path),
        speechSocket: speech.path,
        store: fixture.store,
        say: { ...(row.maxChars !== undefined ? { maxChars: row.maxChars } : {}), ...(row.sessionChars !== undefined ? { sessionChars: row.sessionChars } : {}), ...(row.dailyChars !== undefined ? { dailyChars: row.dailyChars } : {}) },
        log: (l) => lines.push(l),
      });
      cleanups.push(() => gw.close());
      const headers = { "x-figaro-edge": secret, "remote-user": row.deniedUser ?? "reader" };
      const got: Record<string, unknown>[] = [];
      const connect = (): WebSocket => {
        const socket = new WebSocket(gw.address.replace("http", "ws") + `/audio/${fixture.aria}?session=synthetic-session${row.plainSocket ? "" : "&follow=say"}`, { headers });
        cleanups.push(() => socket.terminate());
        socket.on("message", (d, binary) => {
          if (!binary) got.push(JSON.parse(d.toString()) as Record<string, unknown>);
        });
        return socket;
      };
      let ws = connect();
      if (row.deniedUser) {
        const status = await new Promise<number>((resolve, reject) => {
          ws.once("unexpected-response", (_req, response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          });
          ws.once("error", reject);
        });
        expect(status).toBe(403);
        expect(fake.reads).toEqual([]);
        expect(speech.calls).toEqual([]);
        return;
      }
      await until("ready", () => got.some((f) => f.type === "ready"));
      expect(got.find((f) => f.type === "ready")).toMatchObject(fixture.ready);
      if (row.readRefused) fake.refuseRead.set(fixture.aria, { code: -32020, message: row.readRefused });
      for (const step of row.steps) {
        if (step.send) ws.send(JSON.stringify(step.send));
        else if (step.wait) await until(String(step.wait), () => got.some((f) => f.type === step.wait));
        else if (step.pause) await tick(step.pause as number);
        else if (step.absent) expect(got.some((f) => f.type === step.absent)).toBe(false);
        else if (step.reconnect) {
          const ready = got.filter((f) => f.type === "ready").length;
          ws.close();
          ws = connect();
          await until("reconnected ready", () => got.filter((f) => f.type === "ready").length > ready);
          expect(got.filter((f) => f.type === "ready").slice(-1)[0]).toMatchObject(fixture.ready);
        } else if (step.holdReads) fake.holdReads = true;
        else if (step.releaseReads) fake.release();
        else if (step.reply) fake.update(fixture.aria, 41, [{ id: 0, set: { type: "prose", role: "output", markdown: step.reply as string } }]);
        else if (step.replayDenied) {
          const r = await fetch(gw.address + "/audio/key/" + encodeURIComponent(step.replayDenied as string), { headers: { ...headers, "remote-user": "other-synthetic-reader" } });
          expect(r.status).toBe(403);
          await r.arrayBuffer();
        } else if (step.replay) {
          const r = await fetch(gw.address + "/audio/key/" + encodeURIComponent(step.replay as string), { headers });
          expect(r.status).toBe(200);
          expect(await r.text()).toBe("MP3DATA");
        } else if (step.close) ws.close();
        await tick(10);
      }
      await tick(30);
      const frames = got.filter((f) => f.type !== "ready");
      expect(frames.length).toBe(row.expect.frames.length);
      frames.forEach((f, i) => {
        expect(f).toMatchObject(row.expect.frames[i] as Record<string, unknown>);
        const want = row.expect.frames[i] as Record<string, unknown>;
        for (const key of ["source", "from", "part"]) if (!(key in want)) expect(f).not.toHaveProperty(key);
      });
      for (const key of row.expect.endLacks ?? []) expect(frames.find((f) => f.type === "audio.end")).not.toHaveProperty(key);
      const texts = speech.calls.flatMap((c) => c.frames).map((f) => typeof f.text === "string" ? f.text : "").join("");
      expect(texts).toBe(row.expect.spoken);
      if (row.expect.speechKey !== undefined) expect(new URL(speech.calls[0]!.url, "http://speech").searchParams.get("key")).toBe(row.expect.speechKey);
      if (row.expect.replayKey) expect(speech.replays[0]?.url).toBe(`/audio/key/${row.expect.replayKey}`);
      if (row.expect.speechCalls !== undefined) expect(speech.calls.length).toBe(row.expect.speechCalls);
      if (row.expect.storedLookups !== undefined) expect(speech.lookups.length).toBe(row.expect.storedLookups);
      if (row.expect.replays !== undefined) expect(speech.replays.length).toBe(row.expect.replays);
      if (row.voice && speech.calls.length) expect(new URL(speech.calls[0]!.url, "http://speech").searchParams.get("voice")).toBe(row.voice);
      for (const text of [row.inquiry, row.reply, ...(row.segments?.map((s) => s.text) ?? [])]) if (text) expect(lines.join("\n")).not.toContain(text);
      for (const step of row.steps) {
        const sent = step.send as Record<string, unknown> | undefined;
        if (typeof sent?.text === "string") expect(lines.join("\n")).not.toContain(sent.text);
      }
      expect(lines.join("\n")).not.toContain(fixture.aria);
    });
  }
});
