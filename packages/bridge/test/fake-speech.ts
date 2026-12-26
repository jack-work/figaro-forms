import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";

export interface SpeechCall {
  readonly url: string;
  readonly frames: Record<string, unknown>[];
  readonly socket: WebSocket;
  readonly session: string | undefined;
  readonly traceparent?: string | undefined;
  closed: boolean;
}

export interface FakeSpeech {
  readonly path: string;
  readonly calls: SpeechCall[];
  pcmPerText: number;
  audioId: string;
  rejectVoice: boolean;
  failAfterFirstAudio: boolean;
  readonly heldEnds: (() => void)[];
  holdUrl: string | undefined;
  readonly replays: { url: string; range: string | undefined; session?: string | undefined }[];
  readonly clips: { url: string; contentType: string | undefined; body: Buffer; session?: string | undefined; traceparent?: string | undefined }[];
  readonly lookups: (string | undefined)[];
  streamAudioId: string;
  readonly attached: { audioId: string; key: string }[];
  sttStatus: number;
  readonly keyed: Record<string, string>;
  sttReply: unknown;
  readonly streams: SttStreamCall[];
  readonly stored: Record<string, { type: string; body: string }>;
  holdStt: boolean;
  sttLeft: number;
  streamReady: boolean;
  streamFailAfter: number | undefined;
  streamScript: Record<string, unknown>[][][] | undefined;
  streamClosesOnEnd: boolean;
  streamLateFinal: string | undefined;
  streamPhrases: string[] | undefined;
  phrasesHeard: number;
  streamIdleMs: number | undefined;
  streamBusyFrom: number | undefined;
  firstReadyAfterMs: number | undefined;
  dropStream(how: "error" | "done" | "close"): boolean;
  stop(): Promise<void>;
}

export interface SttStreamCall {
  readonly url: string;
  readonly audio: Buffer[];
  readonly frames: Record<string, unknown>[];
  readonly socket: WebSocket;
  readonly session: string | undefined;
  closed: boolean;
  closedBy?: "gateway" | "speech";
  closeCode?: number;
}

export const streamWords = ["hello", "figaro", "how", "are", "you"];

export const fakePcm = (bytes: number, fill = 1): Buffer => Buffer.alloc(bytes, fill);

export async function startFakeSpeech(): Promise<FakeSpeech> {
  const path = join(mkdtempSync(join(tmpdir(), "ffs-")), "speech.sock");
  const calls: SpeechCall[] = [];
  const server = createServer();
  const ws = new WebSocketServer({ noServer: true });
  const fake: FakeSpeech = { path, calls, pcmPerText: 480, audioId: "a-1", rejectVoice: false, failAfterFirstAudio: false, heldEnds: [], holdUrl: undefined, replays: [], clips: [], lookups: [], streamAudioId: "clip-2", attached: [], sttStatus: 200, keyed: {}, sttReply: { text: "hello figaro", duration_ms: 1200, audio_id: "clip-1" }, streams: [], stored: {}, holdStt: false, sttLeft: 0, streamReady: true, streamFailAfter: undefined, streamScript: undefined, streamClosesOnEnd: true, streamLateFinal: undefined, streamPhrases: undefined, phrasesHeard: 0, streamIdleMs: undefined, streamBusyFrom: undefined, firstReadyAfterMs: undefined, dropStream: (how) => {
    const s = [...fake.streams].reverse().find((x) => !x.closed);
    if (!s) return false;
    s.closedBy = "speech";
    if (how === "error") s.socket.send(JSON.stringify({ type: "error", code: "speech", text: "recognition failed" }));
    if (how === "done") s.socket.send(JSON.stringify({ type: "done", audio_id: fake.streamAudioId, duration_ms: 0, text: "" }));
    s.socket.close(how === "done" ? 1000 : 1011);
    return true;
  }, stop: () => new Promise((ok) => { for (const c of [...calls, ...fake.streams]) c.socket.terminate(); server.close(() => ok()); server.closeAllConnections(); }) };
  server.on("request", (req, res) => {
    const session = typeof req.headers["x-figchat-session"] === "string" ? req.headers["x-figchat-session"] : undefined;
    const attach = req.method === "POST" ? /^\/audio\/([^/?]+)\/key\?key=(.+)$/.exec(req.url ?? "") : null;
    if (attach) {
      fake.attached.push({ audioId: decodeURIComponent(attach[1]!), key: decodeURIComponent(attach[2]!) });
      fake.keyed[decodeURIComponent(attach[2]!)] = decodeURIComponent(attach[1]!);
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      return;
    }
    if (req.method === "POST" && req.url === "/audio/keys") {
      fake.lookups.push(session);
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        const { keys } = JSON.parse(Buffer.concat(parts).toString()) as { keys: string[] };
        const out = Object.fromEntries(keys.filter((k) => fake.keyed[k] !== undefined).map((k) => [k, fake.keyed[k]]));
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
      });
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/stt")) {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        fake.clips.push({ url: req.url ?? "", contentType: req.headers["content-type"], body: Buffer.concat(parts), ...(session !== undefined ? { session } : {}), ...(typeof req.headers.traceparent === "string" ? { traceparent: req.headers.traceparent } : {}) });
        if (fake.holdStt) {
          res.once("close", () => fake.sttLeft++);
          return;
        }
        res.writeHead(fake.sttStatus, { "Content-Type": "application/json" }).end(JSON.stringify(fake.sttReply));
      });
      return;
    }
    fake.replays.push({ url: req.url ?? "", range: req.headers.range, ...(session !== undefined ? { session } : {}) });
    const kept = fake.stored[req.url ?? ""];
    if (kept) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      const body = m ? kept.body.slice(Number(m[1]), Number(m[2]) + 1) : kept.body;
      res.writeHead(m ? 206 : 200, { "Content-Type": kept.type, "Content-Length": body.length, "Accept-Ranges": "bytes", ...(m ? { "Content-Range": `bytes ${m[1]}-${m[2]}/${kept.body.length}` } : {}) });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    if (req.url?.startsWith("/audio/key/") && !req.url.includes("missing")) res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": 7 }).end("MP3DATA");
    else res.writeHead(404).end();
  });
  server.on("upgrade", (req, sock, head) => {
    const url = req.url ?? "";
    if (fake.rejectVoice && url.includes("voice=")) {
      sock.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    if (url.startsWith("/stt/stream")) {
      ws.handleUpgrade(req, sock, head, (socket) => answerStream(fake, url, socket, typeof req.headers["x-figchat-session"] === "string" ? req.headers["x-figchat-session"] : undefined));
      return;
    }
    ws.handleUpgrade(req, sock, head, (socket) => {
      const header = req.headers["x-figchat-session"];
      const call: SpeechCall = { url, frames: [], socket, session: typeof header === "string" ? header : undefined, traceparent: typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined, closed: false };
      calls.push(call);
      socket.on("close", () => (call.closed = true));
      socket.on("message", (data) => {
        const f = JSON.parse(data.toString()) as Record<string, unknown>;
        call.frames.push(f);
        if (typeof f.text === "string" && fake.pcmPerText > 0) socket.send(fakePcm(fake.pcmPerText));
        if (typeof f.text === "string" && fake.failAfterFirstAudio) {
          socket.send(JSON.stringify({ error: "speech failed" }));
          socket.close();
          return;
        }
        if (f.end !== true) return;
        const finish = (): void => {
          socket.send(JSON.stringify({ audio_id: fake.audioId }));
          socket.close();
        };
        if (fake.holdUrl && url.includes(fake.holdUrl)) fake.heldEnds.push(finish);
        else finish();
      });
    });
  });
  await new Promise<void>((ok) => server.listen(path, ok));
  return fake;
}

function answerStream(fake: FakeSpeech, url: string, socket: WebSocket, session: string | undefined): void {
  const call: SttStreamCall = { url, audio: [], frames: [], socket, session, closed: false };
  const script = fake.streamScript?.[fake.streams.length];
  const index = fake.streams.length;
  fake.streams.push(call);
  socket.on("close", (code) => {
    call.closed = true;
    call.closedBy ??= "gateway";
    call.closeCode = code;
  });
  const send = (f: Record<string, unknown>): void => socket.send(JSON.stringify(f));
  if (fake.streamBusyFrom !== undefined && index >= fake.streamBusyFrom) {
    call.closedBy = "speech";
    send({ type: "error", code: "busy", text: "speech busy" });
    socket.close(1011);
    return;
  }
  const ready = (): void => {
    if (!call.closed) socket.send(JSON.stringify({ type: "ready" }));
  };
  if (fake.streamReady && index === 0 && fake.firstReadyAfterMs !== undefined) setTimeout(ready, fake.firstReadyAfterMs);
  else if (fake.streamReady) ready();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const quiet = (): void => {
    clearTimeout(idle);
    if (fake.streamIdleMs === undefined) return;
    idle = setTimeout(() => {
      if (call.closed) return;
      call.closedBy = "speech";
      send({ type: "error", code: "idle", text: "no audio" });
      socket.close(1011);
    }, fake.streamIdleMs);
  };
  quiet();
  socket.on("close", () => clearTimeout(idle));
  let heard = 0;
  let run: { start: number; bytes: number; text: string | undefined } | undefined;
  const recognise = (b: Buffer): void => {
    const voiced = b.some((x) => x !== 0);
    if (voiced) {
      if (!run) {
        run = { start: heard, bytes: 0, text: fake.streamPhrases?.[fake.phrasesHeard++] };
        if (run.text !== undefined) send({ type: "partial", text: run.text, offset_ms: run.start / 32 });
      }
      run.bytes += b.length;
    } else if (run) {
      if (run.text !== undefined) send({ type: "final", text: run.text, offset_ms: run.start / 32, duration_ms: run.bytes / 32 });
      run = undefined;
    }
    heard += b.length;
  };
  socket.on("message", (data, binary) => {
    if (binary) {
      quiet();
      call.audio.push(data as Buffer);
      if (fake.streamPhrases) return recognise(data as Buffer);
      const n = call.audio.length;
      if (fake.streamFailAfter !== undefined && n >= fake.streamFailAfter) {
        send({ type: "error", code: "speech", text: "recognition failed" });
        socket.close(1011);
        return;
      }
      if (fake.streamScript) {
        for (const g of script?.[n - 1] ?? []) send(g);
        return;
      }
      send({ type: "partial", text: streamWords.slice(0, Math.min(n, streamWords.length)).join(" "), offset_ms: 0 });
      return;
    }
    const f = JSON.parse(data.toString()) as Record<string, unknown>;
    call.frames.push(f);
    if (f.type === "cancel") {
      if (fake.streamLateFinal !== undefined) send({ type: "final", text: fake.streamLateFinal, offset_ms: 0, duration_ms: 0 });
      socket.close(1000);
    }
    if (f.type === "end" && fake.streamScript) {
      send({ type: "done", audio_id: fake.streamAudioId, duration_ms: 0, text: "" });
      if (fake.streamClosesOnEnd) socket.close(1000);
      return;
    }
    if (f.type === "end") {
      const text = streamWords.slice(0, Math.min(call.audio.length, streamWords.length)).join(" ");
      const bytes = call.audio.reduce((a, b) => a + b.length, 0);
      send({ type: "final", text, offset_ms: 0, duration_ms: bytes / 32 });
      send({ type: "done", audio_id: fake.streamAudioId, duration_ms: bytes / 32, text });
      socket.close(1000);
    }
  });
}
