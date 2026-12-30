import { execFileSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type Daemon } from "../../../figaro-forms/test/daemon/daemon.js";
import { AttachStore, systemTools } from "../../src/attach.js";
import { startGateway, type Gateway } from "../../src/gateway.js";
import { speechOverSocket } from "../../src/speech.js";
import { startFakeSpeech, type FakeSpeech } from "../fake-speech.js";

const bin = process.env.FIGARO_BIN;
const secret = "s".repeat(40);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const magick = (args: string[], input?: Buffer): Buffer => execFileSync("magick", args, { maxBuffer: 64 << 20, ...(input ? { input } : {}) });
const seen = (b: Buffer): string => magick(["identify", "-format", "%m %w %h", "-"], b).toString();

interface Answer {
  readonly status: number;
  readonly type: string | undefined;
  readonly cache: string | undefined;
  readonly body: Buffer;
}

interface Node {
  readonly type?: string;
  readonly tool_call_id?: string;
  readonly id?: string;
  readonly lts?: number[];
}

interface Turn {
  readonly turn: number;
  readonly inquiry?: string;
  readonly sealed?: boolean;
  readonly lts?: number[];
  readonly nodes?: Node[];
}

describe.skipIf(!bin)("pictures of a real figaro daemon (FIGARO_BIN)", () => {
  let daemon: Daemon;
  let speech: FakeSpeech;
  const gateways: Record<string, Gateway> = {};
  let aria = "";
  let other = "";
  let turns: Turn[] = [];

  const port = (user: string): number => (gateways[user]!.server.address() as { port: number }).port;
  const headers = (user: string): Record<string, string> => ({ "x-figaro-edge": secret, "remote-user": user });

  const http = (user: string, path: string, method = "GET", body?: Buffer): Promise<Answer> =>
    new Promise((ok, fail) => {
      const req = request({ port: port(user), host: "127.0.0.1", method, path, agent: false, headers: { ...headers(user), ...(body ? { "x-attach-name": "scan.pdf" } : {}) } }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => ok({ status: res.statusCode ?? 0, type: res.headers["content-type"], cache: res.headers["cache-control"], body: Buffer.concat(parts) }));
      });
      req.on("error", fail);
      req.end(body);
    });

  const call = async (method: string, params: unknown): Promise<Record<string, unknown>> => {
    const ws = new WebSocket(`ws://127.0.0.1:${port("gluck")}/rpc`, { headers: headers("gluck") });
    await new Promise<void>((ok) => ws.once("open", () => ok()));
    const answer = new Promise<Record<string, unknown>>((ok) => ws.on("message", (d) => {
      const f = JSON.parse(d.toString()) as { id?: number };
      if (f.id === 2) ok(f as Record<string, unknown>);
    }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "angelus.hello", params: { version: 1 } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }));
    const f = await answer;
    ws.close();
    return f;
  };

  const settled = async (n: number): Promise<Turn[]> => {
    for (let i = 0; i < 200; i++) {
      const r = (await call("figaro.read", { figaro_id: aria })) as { result?: { parts?: Turn[]; turns?: Turn[] } };
      const all = r.result?.turns ?? r.result?.parts ?? [];
      if (all.length >= n && all.every((t) => t.sealed !== false)) return all;
      await sleep(100);
    }
    throw new Error(`turn ${n} did not finish`);
  };

  beforeAll(async () => {
    daemon = await startDaemon(bin as string);
    speech = await startFakeSpeech();
    for (const user of ["gluck", "speaker", "stranger"])
      gateways[user] = await startGateway({
        listen: { port: 0 },
        edge: { secret, admin: user, peers: ["127.0.0.1"] },
        upstream: (u) => daemon.dial(u),
        speech: speechOverSocket(speech.path),
        speechSocket: speech.path,
        store: "gluck",
        log: () => {},
        attachments: new AttachStore({ tools: systemTools() }),
      });
    const work = join(daemon.root, "work");
    writeFileSync(join(work, "his.png"), magick(["-size", "1200x800", "xc:red", "png:-"]));
    writeFileSync(join(work, "read-a.png"), magick(["-size", "900x300", "xc:blue", "png:-"]));
    writeFileSync(join(work, "read-b.jpg"), magick(["-size", "200x600", "xc:green", "jpeg:-"]));
    aria = daemon.newAria("seed");
    other = daemon.newAria("seed of another");
    await settled(1);
    daemon.figaro("send", "--id", aria, "-f", "--image", join(work, "his.png"), "--", "what is this");
    await settled(2);
    daemon.figaro("send", "--id", aria, "-f", "--", `[read ${join(work, "read-a.png")} ${join(work, "read-b.jpg")}]`);
    await settled(3);
    const scan = magick(["-size", "600x200", "xc:white", "xc:gray", "pdf:-"]);
    const held = JSON.parse((await http("gluck", "/attach", "POST", scan)).body.toString()) as { id: string; images: number };
    expect(held.images).toBe(2);
    expect(await call("figaro.qua", { figaro_id: aria, text: "read the scan", attachments: [held.id] })).toHaveProperty("result");
    turns = await settled(4);
  }, 90_000);

  afterAll(async () => {
    for (const g of Object.values(gateways)) await g.close();
    await speech?.stop();
    await daemon?.stop();
  }, 60_000);

  it("his own picture: the first lt of its turn, whole and as a thumbnail", async () => {
    const lt = turns[1]!.lts![0];
    const whole = await http("gluck", `/picture/${aria}/${lt}/0`);
    expect([whole.status, whole.type, whole.cache]).toEqual([200, "image/png", "private, max-age=31536000, immutable"]);
    expect(seen(whole.body)).toBe("PNG 1200 800");
    const small = await http("gluck", `/picture/${aria}/${lt}/0?size=480`);
    expect([small.status, small.type, seen(small.body)]).toEqual([200, "image/webp", "WEBP 480 320"]);
    expect((await http("gluck", `/picture/${aria}/${lt}/1`)).status).toBe(404);
  });

  it("the pictures two reads brought: the last lt of each tool node, by its call", async () => {
    const tools = turns[2]!.nodes!.filter((n) => (n.lts?.length ?? 0) > 1 || n.tool_call_id !== undefined);
    const lt = Math.max(...turns[2]!.nodes!.flatMap((n) => (n.type === "tool" || tools.includes(n) ? (n.lts ?? []) : [])));
    const a = await http("gluck", `/picture/${aria}/${lt}/0?call=read_0`);
    const b = await http("gluck", `/picture/${aria}/${lt}/0?call=read_1`);
    expect([a.status, seen(a.body)]).toEqual([200, "PNG 900 300"]);
    expect([b.status, seen(b.body)]).toEqual([200, "JPEG 200 600"]);
    expect((await http("gluck", `/picture/${aria}/${lt}/0`)).status).toBe(404);
    expect((await http("gluck", `/picture/${aria}/${lt}/0?call=read_2`)).status).toBe(404);
  });

  it("a scan: each page a picture of the same message", async () => {
    const lt = turns[3]!.lts![0];
    const pages = await Promise.all([0, 1, 2].map((n) => http("gluck", `/picture/${aria}/${lt}/${n}?size=480`)));
    expect(pages.map((p) => p.status)).toEqual([200, 200, 404]);
    expect(pages[0]!.body.equals(pages[1]!.body)).toBe(false);
  });

  it("a wrong lt and a wrong figaro have none, and asking for a figaro that is not there makes none", async () => {
    const lt = turns[1]!.lts![0]!;
    for (const path of [`${aria}/${lt + 1}/0`, `${aria}/999999/0`, `${other}/${lt}/0`, `${other}/1/0`, `${"0".repeat(32)}/${lt}/0`]) expect([path, (await http("gluck", `/picture/${path}`)).status]).toEqual([path, 404]);
    const files = readdirSync(join(daemon.root, "state"), { recursive: true }).map(String);
    expect(files.some((f) => f.includes(aria))).toBe(true);
    expect(files.filter((f) => f.includes("0".repeat(32)))).toEqual([]);
  });

  it("one who may not read gets the answer of a picture that is not there; a stranger gets none at all", async () => {
    const lt = turns[1]!.lts![0];
    const real = await http("speaker", `/picture/${aria}/${lt}/0`);
    const none = await http("speaker", `/picture/${"0".repeat(32)}/${lt}/0`);
    expect(real).toEqual(none);
    expect(real.status).toBe(404);
    const strange = await http("stranger", `/picture/${aria}/${lt}/0`);
    const nothing = await http("stranger", `/picture/${"0".repeat(32)}/${lt}/0`);
    expect(strange).toEqual(nothing);
    expect([404, 502]).toContain(strange.status);
  }, 60_000);

  it("leaves nothing of a picture on the disk", () => {
    expect(readdirSync(process.env.TMPDIR ?? "/tmp").filter((f) => f.startsWith("attach-magick-"))).toEqual([]);
  });
});
