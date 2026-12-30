import type { IncomingMessage, ServerResponse } from "node:http";
import { ConnectionLost, RpcError, type Dial } from "figaro-forms";
import { AriaClient } from "figaro-forms/aria";
import { sniff } from "./attach.js";
import { openWithin } from "./open-within.js";
import { pictureSize, withinPixels, type PictureFormat } from "./picture-size.js";

export const maxPictureBytes = 10 * 1024 * 1024;
export const thumbnailMin = 16;
export const thumbnailMax = 1568;

export type Shrink = (data: Buffer, from: PictureFormat, edge: number) => Promise<Buffer>;

export interface PictureOptions {
  readonly dial: (user: string) => Dial;
  readonly shrink: Shrink;
  readonly log: (line: string) => void;
  readonly atOnce?: number;
  readonly waiting?: number;
  readonly idleMs?: number;
  readonly openMs?: number;
}

export interface PictureRoute {
  handle(req: IncomingMessage, res: ServerResponse): void;
  close(): void;
}

export const isPicturePath = (path: string): boolean => path === "/picture" || path.startsWith("/picture/");

interface Asked {
  readonly aria: string;
  readonly lt: number;
  readonly n: number;
  readonly call: string | undefined;
  readonly size: number | undefined;
}

class PictureRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const absent = (): PictureRefusal => new PictureRefusal(404, "no such picture");

function askedOf(url: string | undefined): Asked {
  const u = new URL(url ?? "/", "http://gateway");
  const m = /^\/picture\/([0-9a-f]{32})\/([1-9]\d{0,14})\/(0|[1-9]\d{0,3})$/.exec(u.pathname);
  if (!m) throw absent();
  const one = (name: string): string | undefined => {
    const all = u.searchParams.getAll(name);
    if (all.length > 1) throw new PictureRefusal(400, `${name} is given twice`);
    return all[0];
  };
  const call = one("call");
  if (call !== undefined && (call === "" || call.length > 256)) throw absent();
  const size = one("size");
  if (size !== undefined && (!/^[1-9]\d{0,4}$/.test(size) || Number(size) < thumbnailMin || Number(size) > thumbnailMax)) throw new PictureRefusal(400, `size is a whole number from ${thumbnailMin} to ${thumbnailMax}`);
  return { aria: m[1] as string, lt: Number(m[2]), n: Number(m[3]), call, size: size === undefined ? undefined : Number(size) };
}

interface Block {
  readonly type?: unknown;
  readonly data?: unknown;
  readonly tool_call_id?: unknown;
}

function pictureIn(reply: unknown, a: Asked): Buffer {
  const entries = (reply as { entries?: { lt?: unknown; payload?: { content?: unknown } }[] | null } | null)?.entries;
  const content = Array.isArray(entries) ? entries.find((e) => e.lt === a.lt)?.payload?.content : undefined;
  if (!Array.isArray(content)) throw absent();
  const of = (b: Block): string | undefined => (typeof b.tool_call_id === "string" && b.tool_call_id !== "" ? b.tool_call_id : undefined);
  const block = (content as Block[]).filter((b) => b.type === "image" && of(b) === a.call)[a.n];
  if (typeof block?.data !== "string" || block.data === "") throw absent();
  if (block.data.length > Math.ceil(maxPictureBytes / 3) * 4) throw new PictureRefusal(413, "the picture is too big to show");
  return Buffer.from(block.data, "base64");
}

function formatOf(data: Buffer): PictureFormat {
  const kind = sniff(data);
  if (kind === undefined || kind === "pdf" || kind === "heic") throw absent();
  return kind;
}

class Slots {
  private busy = 0;
  private readonly queue: (() => void)[] = [];

  constructor(
    private readonly atOnce: number,
    private readonly waiting: number,
  ) {}

  async take(): Promise<() => void> {
    if (this.busy >= this.atOnce) {
      if (this.queue.length >= this.waiting) throw new PictureRefusal(503, "pictures busy");
      await new Promise<void>((ok) => this.queue.push(ok));
    } else this.busy++;
    return () => {
      const next = this.queue.shift();
      if (next) next();
      else this.busy--;
    };
  }
}

interface Reader {
  readonly client: AriaClient;
  using: number;
  idle?: ReturnType<typeof setTimeout>;
}

export function pictureRoute(o: PictureOptions): PictureRoute {
  const slots = new Slots(o.atOnce ?? 3, o.waiting ?? 64);
  const readers = new Map<string, Reader>();

  const drop = (user: string, r: Reader): void => {
    clearTimeout(r.idle);
    if (readers.get(user) === r) readers.delete(user);
    r.client.close();
  };

  const read = async (user: string, a: Asked): Promise<unknown> => {
    let r = readers.get(user);
    if (!r) readers.set(user, (r = { client: new AriaClient({ dial: o.dial(user) }), using: 0 }));
    clearTimeout(r.idle);
    r.using++;
    try {
      await openWithin(r.client, o.openMs ?? 5_000);
      return await r.client.connection.send("figaro.ir", { figaro_id: a.aria, from: a.lt, limit: 1 });
    } finally {
      const mine = r;
      if (--mine.using === 0) {
        if (mine.client.connection.state !== "open") drop(user, mine);
        else {
          mine.idle = setTimeout(() => drop(user, mine), o.idleMs ?? 15_000);
          mine.idle.unref();
        }
      }
    }
  };

  const readAgainIfLost = (user: string, a: Asked): Promise<unknown> =>
    read(user, a).catch((e: unknown) => {
      if (e instanceof ConnectionLost) return read(user, a);
      throw e;
    });

  const fit = async (data: Buffer, format: PictureFormat, edge: number): Promise<{ data: Buffer; format: PictureFormat }> => {
    const size = pictureSize(data, format);
    if (!size) throw new PictureRefusal(422, "the picture could not be read");
    if (!withinPixels(size)) throw new PictureRefusal(413, "the picture has too many pixels to shrink");
    if (Math.max(size.width, size.height) <= edge) return { data, format };
    try {
      return { data: await o.shrink(data, format, edge), format: "webp" };
    } catch (e) {
      o.log(`picture shrink failed: ${e instanceof Error ? e.message : "unknown"}`);
      throw new PictureRefusal(422, "the picture could not be read");
    }
  };

  const refuse = (res: ServerResponse, status: number, text: string): void => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(status === 503 ? { "Retry-After": "2" } : {}) }).end(text);
  };

  return {
    handle: (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { Allow: "GET, HEAD", Connection: "close" }).end();
        return;
      }
      void (async () => {
        let release: (() => void) | undefined;
        try {
          const a = askedOf(req.url);
          release = await slots.take();
          if (res.destroyed) return;
          const whole = pictureIn(await readAgainIfLost(String(req.headers["remote-user"]), a), a);
          const format = formatOf(whole);
          const out = a.size === undefined ? { data: whole, format } : await fit(whole, format, a.size);
          if (res.destroyed) return;
          res.writeHead(200, {
            "Content-Type": `image/${out.format}`,
            "Content-Length": out.data.length,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cache-Control": "private, max-age=31536000, immutable",
          });
          res.end(req.method === "HEAD" ? undefined : out.data);
        } catch (e) {
          if (e instanceof PictureRefusal) return refuse(res, e.status, e.message);
          if (e instanceof RpcError) {
            o.log(`picture: the upstream refused code=${e.code}`);
            return refuse(res, 404, absent().message);
          }
          o.log(`picture failed: ${e instanceof Error ? e.name : "unknown"}`);
          refuse(res, 502, "the picture could not be fetched");
        } finally {
          release?.();
        }
      })();
    },
    close: () => {
      for (const [user, r] of [...readers]) drop(user, r);
    },
  };
}
