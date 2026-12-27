import { mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { DailyCounters } from "../src/daily-counters.js";
import { startGateway } from "../src/gateway.js";
import { speechOverSocket } from "../src/speech.js";
import { speechPageFlags, speechPageOf, type SpeechPageLimits } from "../src/speech-page.js";
import { stt } from "../src/stt.js";
import { FakeAria } from "../../figaro-forms/test/aria/fake-aria.js";
import { startFakeSpeech, type FakeSpeech } from "./fake-speech.js";

interface Route {
  readonly method: string;
  readonly path: string;
  readonly on: number;
}
interface Row {
  readonly name: string;
  readonly argv: string[];
  readonly limits?: SpeechPageLimits;
  readonly refused?: string;
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/speech-page-flags.json", import.meta.url), "utf8")) as { rows: Row[]; stored: FakeSpeech["stored"]; routes: Route[] };
const headers = { "x-figaro-edge": "s".repeat(40), "remote-user": "ada-example" };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function status(port: number, r: Route): Promise<number> {
  return new Promise((ok, fail) => {
    if (r.method === "upgrade") {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${r.path}`, { headers });
      ws.once("open", () => {
        ws.terminate();
        ok(101);
      });
      ws.once("unexpected-response", (req, res) => {
        req.destroy();
        ok(res.statusCode ?? 0);
      });
      ws.on("error", fail);
      return;
    }
    const req = request({ host: "127.0.0.1", port, method: r.method, path: r.path, headers }, (res) => {
      res.resume();
      ok(res.statusCode ?? 0);
    });
    req.once("error", fail);
    req.end();
  });
}

describe("speech without a figaro is asked for (fixtures/speech-page-flags.json)", () => {
  it.each(fixture.rows.map((r) => [r.name, r] as const))("%s", async (_name, row) => {
    const { values } = parseArgs({ args: row.argv, options: speechPageFlags });
    if (row.refused !== undefined) {
      expect(() => speechPageOf(values)).toThrow(row.refused);
      return;
    }
    const speechPage = speechPageOf(values);
    expect(speechPage).toEqual(row.limits);
    const speech = await startFakeSpeech();
    cleanups.push(() => speech.stop());
    Object.assign(speech.stored, fixture.stored);
    const gw = await startGateway({
      listen: { port: 0 },
      edge: { secret: headers["x-figaro-edge"], admin: headers["remote-user"], peers: ["127.0.0.1"] },
      upstream: () => new FakeAria().dial,
      speech: speechOverSocket(speech.path),
      speechSocket: speech.path,
      store: "sample",
      dailyCounters: new DailyCounters({ path: join(mkdtempSync(join(tmpdir(), "speech-flags-")), "counters.json") }),
      log: () => {},
      ...stt({ socket: speech.path, store: "sample" }),
      ...(speechPage ? { speechPage } : {}),
    });
    cleanups.push(() => gw.close());
    const addr = gw.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const got: Route[] = [];
    for (const r of fixture.routes) got.push({ ...r, on: await status(port, r) });
    expect(got).toEqual(fixture.routes.map((r) => ({ ...r, on: row.limits ? r.on : 404 })));
  });
});
