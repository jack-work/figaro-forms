import { readFileSync } from "node:fs";
import { request } from "node:http";
import { parseArgs } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { Dial } from "figaro-forms";
import { startGateway } from "../src/gateway.js";
import { handsfreeFlags, handsfreeOn } from "../src/gateway-flags.js";
import { speechOverSocket } from "../src/speech.js";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { startFakeSpeech } from "./fake-speech.js";

interface Row {
  readonly name: string;
  readonly argv: string[];
  readonly on: boolean;
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/handsfree-flags.json", import.meta.url), "utf8")) as { rows: Row[] };
const aria = "0123456789abcdef0123456789abcdef";
const secret = "s".repeat(40);
const headers = { "x-figaro-edge": secret, "remote-user": "gluck" };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const upgrade = (port: number): Promise<number> =>
  new Promise((ok) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/stt/handsfree?aria=gluck%2F${aria}&lang=en-US`, { headers });
    cleanups.push(() => ws.terminate());
    ws.once("open", () => ok(101));
    ws.once("unexpected-response", (_req, res) => ok(res.statusCode ?? 0));
    ws.once("error", () => ok(0));
  });

const get = (port: number): Promise<number> =>
  new Promise((ok) => {
    const req = request({ host: "127.0.0.1", port, path: `/stt/handsfree?aria=gluck%2F${aria}`, headers }, (res) => {
      res.resume();
      ok(res.statusCode ?? 0);
    });
    req.once("error", () => ok(0));
    req.end();
  });

describe("hands-free flags (fixtures/handsfree-flags.json)", () => {
  it.each(fixture.rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const { values } = parseArgs({ args: row.argv, options: handsfreeFlags, strict: true });
    expect(handsfreeOn(values)).toBe(row.on);
    const asUser = new FakeAria();
    const own = new FakeAria();
    asUser.addAria(aria);
    asUser.forms.set(aria, { value: { name: "invented" }, version: 1, incarnation: 1 });
    const speech = await startFakeSpeech();
    cleanups.push(() => speech.stop());
    const gw = await startGateway({
      listen: { port: 0 },
      edge: { secret, admin: "gluck", peers: ["127.0.0.1"] },
      upstream: (): Dial => asUser.dial,
      speech: speechOverSocket(speech.path),
      speechSocket: speech.path,
      store: "gluck",
      ...(handsfreeOn(values) ? { handsfree: { outfit: "handsfree-decide", decideUpstream: (): Dial => own.dial } as never } : {}),
    });
    cleanups.push(() => gw.close());
    const addr = gw.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    expect(await upgrade(port)).toBe(row.on ? 101 : 404);
    if (!row.on) expect(await get(port)).toBe(404);
    await tick(100);
    expect(speech.streams).toHaveLength(row.on ? 1 : 0);
    if (!row.on) expect([...asUser.calls, ...own.calls].map((c) => c.method).filter((m) => m.startsWith("figaro."))).toEqual([]);
  });
});
