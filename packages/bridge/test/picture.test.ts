import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { FakeAria, tick } from "../../figaro-forms/test/aria/fake-aria.js";
import { systemShrink } from "../src/attach.js";
import { startGateway } from "../src/gateway.js";
import { gatewayMethods } from "../src/methods.js";
import type { Shrink } from "../src/picture.js";
import { pictureSize, withinPixels, type PictureFormat } from "../src/picture-size.js";
import { speechOverSocket } from "../src/speech.js";
import { startFakeSpeech } from "./fake-speech.js";

interface Row {
  readonly name: string;
  readonly method?: string;
  readonly path: string;
  readonly refused?: { code: number; message: string };
  readonly status: number;
  readonly type?: string;
  readonly body?: string;
  readonly asks?: number;
  readonly shrinks?: number;
}

const table = JSON.parse(readFileSync(new URL("./fixtures/picture.json", import.meta.url), "utf8")) as {
  message: { lt: number; content: { data?: string }[] };
  rows: Row[];
  sizes: { name: string; args: string[]; format: PictureFormat; width: number; height: number }[];
};

const aria = "0123456789abcdef0123456789abcdef";
const secret = "s".repeat(40);
const good = { "x-figaro-edge": secret, "remote-user": "gluck" };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function pngHead(width: number, height: number, rest = ""): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return Buffer.concat([b, Buffer.from(rest)]);
}

const bytes: Record<string, Buffer> = {
  png: pngHead(1000, 700),
  jpeg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg")]),
  gif: Buffer.from("GIF89a-gif"),
  webp: Buffer.from("RIFF0000WEBPVP8 body"),
  svg: Buffer.from("<svg onload='x()'/>"),
  heic: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic-body")]),
  vast: pngHead(60_000, 60_000),
  heavy: Buffer.concat([pngHead(10, 10), Buffer.alloc(10 * 1024 * 1024 + 1)]),
  broken: pngHead(1000, 1000, "broken"),
};

interface Rig {
  readonly fake: FakeAria;
  readonly port: number;
  readonly lines: string[];
  readonly shrinks: string[];
}

async function rig(shrink?: Shrink): Promise<Rig> {
  const fake = new FakeAria();
  fake.addAria(aria);
  fake.answers.set("figaro.ir", {
    entries: [{ lt: table.message.lt, payload: { role: "input", content: table.message.content.map((c) => (c.data === undefined ? c : { ...c, data: bytes[c.data]!.toString("base64") })) } }],
    total: 9,
  } as never);
  const speech = await startFakeSpeech();
  cleanups.push(() => speech.stop());
  const lines: string[] = [];
  const shrinks: string[] = [];
  const gw = await startGateway({
    listen: { port: 0 },
    edge: { secret, admin: "gluck", peers: ["127.0.0.1"] },
    upstream: () => fake.dial,
    speech: speechOverSocket(speech.path),
    speechSocket: speech.path,
    store: "gluck",
    log: (l) => lines.push(l),
    shrink:
      shrink ??
      (async (data, from, edge) => {
        shrinks.push(from);
        if (data.includes("broken")) throw new Error("magick failed");
        return Buffer.from(`shrunk ${from} ${edge}`);
      }),
  });
  cleanups.push(() => gw.close());
  const addr = gw.server.address();
  return { fake, port: typeof addr === "object" && addr ? addr.port : 0, lines, shrinks };
}

interface Answer {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly body: Buffer;
}

function get(port: number, path: string, method = "GET", headers: Record<string, string> = good): Promise<Answer> {
  return new Promise((ok, fail) => {
    const req = request({ port, host: "127.0.0.1", method, path: `/picture/${path}`, agent: false, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on("error", fail);
    req.end();
  });
}

const asks = (f: FakeAria): Record<string, unknown>[] => f.calls.filter((c) => c.method === "figaro.ir").map((c) => c.params);

describe("GET /picture", () => {
  for (const r of table.rows)
    it(r.name, async () => {
      const g = await rig();
      if (r.refused) g.fake.refuseMethod.set("figaro.ir", r.refused);
      const a = await get(g.port, r.path.replace("ARIA", aria), r.method);
      expect(a.status).toBe(r.status);
      if (r.status === 200) {
        expect(a.headers).toMatchObject({ "content-type": r.type, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "private, max-age=31536000, immutable" });
        const want = bytes[r.body as string] ?? Buffer.from(r.body as string);
        expect(a.body.equals(want)).toBe(true);
        if (r.method !== "HEAD") expect(a.headers["content-length"]).toBe(String(want.length));
      } else expect(String(a.headers["cache-control"] ?? "")).not.toContain("immutable");
      expect(asks(g.fake)).toHaveLength(r.asks ?? (r.status === 400 || r.status === 405 || r.path.endsWith("call=") ? 0 : 1));
      if (r.shrinks !== undefined) expect(g.shrinks).toHaveLength(r.shrinks);
    });

  it("what is refused and what is not there answer the same, byte for byte", async () => {
    const g = await rig();
    const strip = (a: Answer): unknown => ({ ...a, headers: { ...a.headers, date: "" }, body: a.body.toString() });
    const missing = strip(await get(g.port, `${aria}/7/5`));
    g.fake.refuseMethod.set("figaro.ir", { code: -32020, message: "denied: read on aria" });
    expect(strip(await get(g.port, `${aria}/7/0`))).toEqual(missing);
  });

  it("asks one entry of one figaro, and says the route alone in the log", async () => {
    const g = await rig();
    await get(g.port, `${aria}/7/0?call=call_1&size=480`);
    await get(g.port, `${aria}/7/0`);
    expect(asks(g.fake)).toEqual(Array(2).fill({ figaro_id: aria, from: 7, limit: 1 }));
    expect(g.lines.filter((l) => /^http GET \/picture (422|200) \d+ ms session=-$/.test(l))).toHaveLength(2);
    expect(g.lines.join("\n")).not.toMatch(/call_1|size=|\/7\/0|image\//);
  });

  it("is behind the edge gate", async () => {
    const g = await rig();
    expect((await get(g.port, `${aria}/7/0`, "GET", {})).status).toBe(403);
    expect((await get(g.port, `${aria}/7/0`, "GET", { ...good, "remote-user": "mallory" })).status).toBe(403);
    expect(asks(g.fake)).toHaveLength(0);
  });

  it("figaro.ir stays closed to the page's own socket", () => {
    expect(gatewayMethods as readonly string[]).not.toContain("figaro.ir");
  });

  it("works three at once, lets 64 wait on one connection, and refuses the rest", async () => {
    let now = 0;
    let most = 0;
    let open = (): void => {};
    const opened = new Promise<void>((ok) => (open = ok));
    const g = await rig(async () => {
      most = Math.max(most, ++now);
      await opened;
      now--;
      return Buffer.from("small");
    });
    const all = Array.from({ length: 70 }, () => get(g.port, `${aria}/7/0?size=480`));
    const refused = await Promise.race(all);
    expect(refused.status).toBe(503);
    expect(refused.headers["retry-after"]).toBe("2");
    await tick(50);
    open();
    const done = (await Promise.all(all)).map((a) => a.status).sort();
    expect(done).toEqual([...Array(67).fill(200), ...Array(3).fill(503)]);
    expect(most).toBe(3);
    expect(g.fake.dials).toBe(1);
  });

  it("asks once more when the connection was cut under it", async () => {
    const g = await rig();
    await get(g.port, `${aria}/7/0`);
    for (const c of g.fake.conns) (c as unknown as { events: { closed(r: string): void } }).events.closed("connection age limit: reconnect");
    expect((await get(g.port, `${aria}/7/0`)).status).toBe(200);
  });
});

function has(tool: string): boolean {
  try {
    execFileSync(tool, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!has("magick"))("the picture's size, with the real magick", () => {
  const magick = (args: string[], input?: Buffer): Buffer => execFileSync("magick", args, { maxBuffer: 64 << 20, ...(input ? { input } : {}) });

  for (const r of table.sizes)
    it(`reads ${r.name} from the head of the file`, () => {
      expect(pictureSize(magick(r.args), r.format)).toEqual({ width: r.width, height: r.height });
    });

  it("a cut or lying head gives no size, never a throw", () => {
    for (const r of table.sizes) {
      const b = magick(r.args);
      for (let n = 12; n < Math.min(b.length, 400); n++) expect(() => pictureSize(b.subarray(0, n), r.format)).not.toThrow();
    }
  });

  it("the bound is 8192 a side and 32 million pixels", () => {
    expect([[8192, 3900], [8193, 1], [8000, 8000], [0, 5]].map(([width, height]) => withinPixels({ width: width!, height: height! }))).toEqual([true, false, false, false]);
  });

  it("shrinks each kind upright to the long edge, a moving gif to its first frame", async () => {
    for (const [args, from, want] of [
      [["-size", "1568x1176", "plasma:", "png:-"], "png", "480 360"],
      [["-size", "1568x1176", "plasma:", "-set", "comment", "secret-gps", "jpeg:-"], "jpeg", "480 360"],
      [["-size", "700x1400", "xc:red", "xc:blue", "gif:-"], "gif", "240 480"],
      [["-size", "1568x1176", "plasma:", "webp:-"], "webp", "480 360"],
    ] as const) {
      const out = await systemShrink()(magick([...args]), from, 480);
      expect(magick(["identify", "-format", "%m %w %h", "webp:-"], out).toString()).toBe(`WEBP ${want}`);
      expect(out.length).toBeLessThan(200_000);
      expect(out.includes("secret-gps")).toBe(false);
    }
  }, 60_000);
});
