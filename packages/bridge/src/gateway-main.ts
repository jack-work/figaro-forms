#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { webSocketDial } from "figaro-forms";
import { bearer } from "figaro-forms/auth";
import { redact } from "./proxy.js";
import { gatewayCredentials } from "./session.js";
import { otlpExporter } from "./trace.js";
import { otlpMetrics } from "./metrics.js";
import { Dictations } from "./dictation.js";
import { AttachStore, systemTools } from "./attach.js";
import { Faults, faultSocket, faultsRefusal } from "./faults.js";
import { ClientCredentials, upstreamTokenPath, redialAfterRejection } from "./token.js";
import { startGateway, type GatewayListen } from "./gateway.js";
import { speechOverSocket } from "./speech.js";
import { speechPageFlags, speechPageOf } from "./speech-page.js";
import { stt } from "./stt.js";
import { saidBy } from "./labelled.js";
import { handsfreeFlags, handsfreeOn } from "./gateway-flags.js";

const usage = `figaro-gateway: the daemon's JSON-RPC endpoint, passed through, and a speech side channel for the figaro web client.

Usage: figaro-gateway --upstream-url URL --speech-socket PATH --admin USER --store NAME
                       (--listen-socket PATH [--mode OCTAL] | --port N --peer ADDR...)
                       [--edge-secret-file PATH] [--origin URL]...
                       [--upstream-token-file PATH | --token-url URL --client-id ID --client-secret-file PATH [--audience URL]]
                       [--remote-user | --on-behalf-of]
                       [--otlp-endpoint URL] [--no-attach] [--no-deflate] [--fault-socket PATH]
                       [--handsfree-outfit NAME] [--handsfree-threshold P] [--handsfree-gap-ms N]
                       [--handsfree-stop TEXT] [--handsfree-decide-deadline-ms N]
                       [--handsfree-reply-stream pass|fill|retire] [--handsfree] [--no-handsfree]
                       [--speech] [--speech-day-chars N] [--speech-day-live-min N] [--speech-day-file-min N]

  --upstream-url URL     the figaro daemon's endpoint, e.g. wss://figaro.example.net/endpoint
                        (ws+unix://PATH:/endpoint for a daemon's web socket)
  --upstream-token-file P  bearer for the upstream (default $CREDENTIALS_DIRECTORY/upstream-token);
                        without a file the upstream is dialled with no credential
  --token-url URL       mint the upstream bearer with an OAuth client_credentials grant at URL
                        (e.g. https://login.example.net/token); fetched at start
                        (an unreachable or 5xx endpoint is retried for up to a minute),
                        refreshed at 80% of expires_in, and again after a 401 on dial
  --client-id ID        the client (e.g. figaro-gateway)
  --client-secret-file P  its secret (default $CREDENTIALS_DIRECTORY/client-secret); never logged
  --audience URL        the audience asked for (e.g. https://fig.example.net)
  --on-behalf-of        send X-Figaro-On-Behalf-Of: <Remote-User> on each upstream dial, so the
                        daemon seats the connection as that user (needs [[authz.delegation]]
                        on the daemon; without a match the upstream answers 403)
  --remote-user         send Remote-User: <user> on each upstream dial, for a daemon that takes the
                        caller's name from what stands in front of it;
                        the gateway's own calls name --admin, and each message carries the name of
                        its sender. Not with --on-behalf-of
  --speech-socket PATH  the speech service, e.g. /run/figchat/speech.sock
  --store NAME          the store id in audio keys, <store>/<aria>:<turn>/out
  --listen-socket PATH  serve on a unix socket (default /run/figaro-gateway/gateway.sock mode 0660;
                        the unit's Group= and UMask= decide who reaches it)
  --port N --peer ADDR  serve on loopback TCP instead; --peer is the edge's address
  --admin USER          the one Remote-User served
  --edge-secret-file P  shared secret, 32 bytes or more (default $CREDENTIALS_DIRECTORY/edge)
  --origin URL          also admit pages from URL (same-origin pages always pass)
  --fault-socket PATH   test mode: take fault ops (drop, delay, lapse, stall) as JSON lines on
                        PATH (0600); only with a loopback --port gateway and loopback peers
  --no-deflate          do not offer permessage-deflate on /rpc and /audio (default: offer it)
  --no-attach           refuse POST /attach and qua attachments (default: take them; needs
                        magick, pdfinfo, pdftotext and pdftoppm on PATH)
  --handsfree-outfit NAME  the outfit /stt/handsfree decides in (default handsfree-decide); the
                        gateway calls figaro.decide as its own principal, not on behalf of the
                        user, so the daemon must grant it decide:outfit:NAME
  --handsfree-threshold P  send once the decide model gives "complete" at least P (default 0.95)
  --handsfree-gap-ms N  pause between one decide answer and the next call (default 100)
  --handsfree-decide-deadline-ms N  passed to figaro.decide as deadline_ms: the daemon cuts a call
                        not answered in N ms and the words are asked again at once (default 700;
                        0 waits for every answer); one call at a time; 5 cuts in a row end the session
  --handsfree-stop TEXT the stop rule for a figaro whose form has no system.handsfree.stop
                        (default: the speaker ends with the words over and out)
  --handsfree-reply-stream MODE  what the speech stream gets between a client's speaking and
                        quiet: pass (default) only the client's frames, so a client that stops
                        sending for 10 s is ended as idle; fill, zeros in place of a silent client;
                        retire, no stream until quiet. fill and retire hold the idle timer and
                        end with quiet or the speaking window (an experiment)
  --handsfree          serve /stt/handsfree; without it /stt/handsfree answers 404
  --no-handsfree        answer /stt/handsfree with 404, even with --handsfree
  --say-max-chars N     characters one say may send to speech; past them it stops at a
                        sentence end and says the rest is on screen (default 3000; 0 off)
  --say-session-chars N characters one /audio socket may send to speech (default 50000; 0 off)
  --say-daily-chars N   characters the gateway may send to speech in a day, kept with the
                        hands-free daily counters (default 200000; 0 off)
  --say-run-idle-ms N   a live say ends its speech session after N ms without new prose,
                        and the next prose opens another (default 20000)
  --speech              serve /audio/speech/* and /stt/speech/*; without it they answer 404
  --speech-day-chars N  characters a day /audio/speech/tts may speak (default 300000; 0 shuts it)
  --speech-day-live-min N  minutes of live words a day on /stt/speech/stream (default 300; 0 shuts it)
  --speech-day-file-min N  minutes of recordings a day on /stt/speech/file (default 600; 0 shuts it)
  --otlp-endpoint URL   post spans to URL/v1/traces and figchat.gateway.* metrics to URL/v1/metrics
                        as OTLP/HTTP JSON (e.g. http://127.0.0.1:4318);
                        without it the gateway makes no spans and passes traceparent through

Routes behind the edge gate: /rpc (WebSocket, JSON-RPC, aria methods), /audio/<aria>
(WebSocket, audio frames), GET /audio/key/<key> (replay from the speech service), POST /stt?aria=<store>/<aria>
(a recording in, {text, duration_ms, audio_id} out), POST /stt/key/<key> (re-transcribe a stored clip),
/stt/stream and /stt/handsfree (WebSocket, live dictation; hands-free sends to the figaro on its own),
POST /attach (an image or pdf in, an id out for the next figaro.qua's attachments),
GET /picture/<aria>/<lt>/<n>[?call=<tool call>&size=<px>] (a picture a message of the figaro holds),
/audio/speech/tts and /stt/speech/stream (WebSocket), POST /stt/speech/file, GET /audio/speech/clip/<id>,
/audio/speech/voices and /audio/speech/limits (speech both ways without a figaro, with --speech).`;

const { values } = parseArgs({
  options: {
    "upstream-url": { type: "string" },
    "upstream-token-file": { type: "string" },
    "token-url": { type: "string" },
    "client-id": { type: "string" },
    "client-secret-file": { type: "string" },
    audience: { type: "string" },
    "on-behalf-of": { type: "boolean" },
    "remote-user": { type: "boolean" },
    "otlp-endpoint": { type: "string" },
    "no-attach": { type: "boolean" },
    "no-deflate": { type: "boolean" },
    "handsfree-outfit": { type: "string" },
    "handsfree-threshold": { type: "string" },
    "handsfree-gap-ms": { type: "string" },
    "handsfree-stop": { type: "string" },
    "handsfree-decide-deadline-ms": { type: "string" },
    ...handsfreeFlags,
    "say-max-chars": { type: "string" },
    "say-session-chars": { type: "string" },
    "say-daily-chars": { type: "string" },
    "say-run-idle-ms": { type: "string" },
    ...speechPageFlags,
    "fault-socket": { type: "string" },
    "speech-socket": { type: "string" },
    store: { type: "string" },
    "listen-socket": { type: "string" },
    mode: { type: "string" },
    port: { type: "string" },
    peer: { type: "string", multiple: true },
    admin: { type: "string" },
    "edge-secret-file": { type: "string" },
    origin: { type: "string", multiple: true },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  process.stdout.write(usage + "\n");
  process.exit(0);
}

const credential = (flag: string | undefined, name: string, required: boolean): string | undefined => {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  const path = flag ?? (dir ? join(dir, name) : undefined);
  if (!path) {
    if (required) throw new Error(`need --${name === "edge" ? "edge-secret-file" : "upstream-token-file"} or a LoadCredential named ${name}`);
    return undefined;
  }
  return readFileSync(path, "utf8").trim();
};

try {
  const url = values["upstream-url"];
  if (!url) throw new Error("--upstream-url is required");
  if (values["remote-user"] && values["token-url"]) throw new Error("--remote-user is for an upstream that asks for no token; leave --token-url out");
  if (values["remote-user"] && values["on-behalf-of"]) throw new Error("--remote-user and --on-behalf-of name the user in two ways; choose one");
  if (!values["speech-socket"]) throw new Error("--speech-socket is required");
  if (!values.store) throw new Error("--store is required");
  const upstreamTokenFile = upstreamTokenPath({
    flag: values["upstream-token-file"],
    credentialsDirectory: process.env.CREDENTIALS_DIRECTORY,
    tokenMode: Boolean(values["token-url"]),
    exists: existsSync,
  });
  const token = upstreamTokenFile ? readFileSync(upstreamTokenFile, "utf8").trim() : undefined;
  const secret = credential(values["edge-secret-file"], "edge", true) as string;
  let minter: ClientCredentials | undefined;
  if (values["token-url"]) {
    if (!values["client-id"]) throw new Error("--token-url needs --client-id");
    const secretPath = values["client-secret-file"] ?? (process.env.CREDENTIALS_DIRECTORY ? join(process.env.CREDENTIALS_DIRECTORY, "client-secret") : undefined);
    if (!secretPath) throw new Error("--token-url needs --client-secret-file or a LoadCredential named client-secret");
    minter = new ClientCredentials({
      tokenUrl: values["token-url"],
      clientId: values["client-id"],
      secret: () => readFileSync(secretPath, "utf8").trim(),
      ...(values.audience ? { audience: values.audience } : {}),
      log: (line) => process.stderr.write(`figaro-gateway: ${line}\n`),
    });
    await minter.start();
  }
  const listen: GatewayListen = values.port
    ? { port: Number(values.port), host: "127.0.0.1" }
    : { path: values["listen-socket"] ?? "/run/figaro-gateway/gateway.sock", mode: values.mode ? parseInt(values.mode, 8) : 0o660 };
  const say = (line: string): void => void process.stderr.write(`figaro-gateway: ${line}\n`);
  let faults: Faults | undefined;
  if (values["fault-socket"]) {
    const refusal = faultsRefusal(listen, values.port ? (values.peer ?? []) : undefined);
    if (refusal) throw new Error(refusal);
    faults = new Faults(say);
  }
  const threshold = values["handsfree-threshold"] === undefined ? undefined : Number(values["handsfree-threshold"]);
  if (threshold !== undefined && !(threshold > 0 && threshold <= 1)) throw new Error("--handsfree-threshold must be above 0 and at most 1");
  const gapMs = Number(values["handsfree-gap-ms"] ?? "100");
  if (!(Number.isInteger(gapMs) && gapMs >= 0 && gapMs <= 60_000)) throw new Error("--handsfree-gap-ms must be a whole number of ms from 0 to 60000");
  const msFlag = (name: string, fallback: number): number => {
    const v = Number(values[name as "handsfree-gap-ms"] ?? String(fallback));
    if (!(Number.isInteger(v) && v >= 0 && v <= 60_000)) throw new Error(`--${name} must be a whole number of ms from 0 to 60000`);
    return v;
  };
  const deadlineMs = values["handsfree-decide-deadline-ms"] === undefined ? undefined : msFlag("handsfree-decide-deadline-ms", 0);
  const replyStream = values["handsfree-reply-stream"] ?? "pass";
  if (replyStream !== "pass" && replyStream !== "fill" && replyStream !== "retire") throw new Error("--handsfree-reply-stream must be pass, fill or retire");
  const count = (name: "say-max-chars" | "say-session-chars" | "say-daily-chars", fallback: number): number => {
    const v = Number(values[name] ?? String(fallback));
    if (!(Number.isInteger(v) && v >= 0 && v <= 10_000_000)) throw new Error(`--${name} must be a whole number from 0 to 10000000`);
    return v;
  };
  const sayMaxChars = count("say-max-chars", 3000);
  const saySessionChars = count("say-session-chars", 50_000);
  const sayDailyChars = count("say-daily-chars", 200_000);
  const speechPage = speechPageOf(values);
  const runIdleMs = msFlag("say-run-idle-ms", 20_000);
  const credentials = gatewayCredentials(() => (minter ? bearer(() => (minter as ClientCredentials).token()) : token ? bearer(token) : undefined), {
    onBehalfOf: values["on-behalf-of"] === true,
    ...(values["remote-user"] ? { remoteUser: { own: values.admin ?? "" } } : {}),
  });
  const exporter = values["otlp-endpoint"] ? otlpExporter({ endpoint: values["otlp-endpoint"], service: "figaro-gateway", log: (line) => process.stderr.write(`figaro-gateway: ${line}\n`) }) : undefined;
  const attachments = values["no-attach"] ? undefined : new AttachStore({ tools: systemTools() });
  const dictations = new Dictations({ socket: values["speech-socket"], store: values.store, log: say });
  const meter = values["otlp-endpoint"] ? otlpMetrics({ endpoint: values["otlp-endpoint"], service: "figaro-gateway", log: say }) : undefined;
  const g = await startGateway({
    ...(meter ? { metrics: meter.metrics } : {}),
    ...(faults ? { faults } : {}),
    ...(minter ? { renew: (until: number) => (minter as ClientCredentials).lasting(until) } : values["remote-user"] ? { renew: async () => undefined } : {}),
    ...(attachments ? { attachments } : {}),
    ...(values["no-deflate"] ? { compress: false } : {}),
    ...(exporter ? { tracer: exporter.tracer } : {}),
    listen,
    edge: { secret, admin: values.admin ?? "", ...(values.port ? { peers: values.peer ?? [] } : {}) },
    upstream: (user, session) => {
      const credential = credentials.forUser(user, session);
      const dial = webSocketDial({
        url,
        ...(credential ? { credential } : {}),
        WebSocket: WebSocket as unknown as NonNullable<Parameters<typeof webSocketDial>[0]["WebSocket"]>,
      });
      if (values["remote-user"]) return saidBy(dial, user);
      return minter ? redialAfterRejection(dial, (g) => (minter as ClientCredentials).rejected(g), () => (minter as ClientCredentials).generation) : dial;
    },
    speech: speechOverSocket(values["speech-socket"]),
    speechSocket: values["speech-socket"],
    store: values.store,
    dictations,
    say: { maxChars: sayMaxChars > 0 ? sayMaxChars : Number.MAX_SAFE_INTEGER, sessionChars: saySessionChars, dailyChars: sayDailyChars, runIdleMs },
    ...stt({ socket: values["speech-socket"], store: values.store, dictations, log: (line) => process.stderr.write(`figaro-gateway: ${line}\n`), ...(faults ? { gate: () => (faults as Faults).speechGate() } : {}) }),
    ...(speechPage ? { speechPage } : {}),
    ...(values.origin ? { origins: values.origin } : {}),
    ...(!handsfreeOn(values)
      ? {}
      : {
          handsfree: {
            outfit: values["handsfree-outfit"] ?? "handsfree-decide",
            knobs: { ...(threshold !== undefined ? { threshold } : {}), gapMs, ...(deadlineMs !== undefined ? { deadlineMs } : {}) },
            ...(values["handsfree-stop"] ? { defaultStop: values["handsfree-stop"] } : {}),
            replyStream,
            decideUpstream: () => {
              const credential = credentials.ownOnly();
              const dial = webSocketDial({
                url,
                ...(credential ? { credential } : {}),
                WebSocket: WebSocket as unknown as NonNullable<Parameters<typeof webSocketDial>[0]["WebSocket"]>,
              });
              return minter ? redialAfterRejection(dial, (g) => (minter as ClientCredentials).rejected(g), () => (minter as ClientCredentials).generation) : dial;
            },
          },
        }),
  });
  process.stderr.write(`figaro-gateway: listening on ${g.address}, upstream ${redact(url)}\n`);
  if (faults) await faultSocket(values["fault-socket"] as string, faults, say);
  const stop = (): void => void g.close().then(() => Promise.all([exporter?.close(), meter?.close()])).then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} catch (e) {
  process.stderr.write(`figaro-gateway: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
