# The gateway, alone

`figaro-gateway` stands between a web page and one figaro daemon. This page is for somebody, or some
figaro, who wants to run it on a host of their own, with their own web server and their own login, on
any Linux. Nothing else is needed to use it: the page and the speech service are separate programs with
pages of their own ([The other parts](#the-other-parts)).

It does three things:

- passes a short list of figaro's JSON-RPC calls from a browser to the daemon, for **one** person;
- tells the daemon who is calling;
- if there is a speech service, voices a figaro's answers and takes dictation.

It is **not** a login, a web server, a TLS end or a proxy for several people. It trusts whatever stands in
front of it to say who is asking. One gateway serves one person and one daemon; run another for the next.

The full contract of each route is in [gateway.md](gateway.md). The frames of a conversation are in
[aria.md](aria.md).

## Build and run

Without Nix, Node 24:

```sh
git clone https://github.com/jack-work/figaro-forms && cd figaro-forms
npm ci && npm run build:all
node packages/bridge/dist/gateway-main.js --help
```

With Nix: `nix build github:jack-work/figaro-forms/v0.31.0#bridge` gives `result/bin/figaro-gateway`.

For uploads it calls `magick` (ImageMagick 7, with HEIF for iPhone pictures), `pdfinfo`, `pdftotext` and
`pdftoppm` (poppler) from its PATH. Without them start it with `--no-attach`.

## What it wants from figaro

figaro 0.106 or newer, and a socket where it takes the caller's name. In `~/.config/figaro/config.toml`:

```toml
[authz.peercred]
uids = { "1000" = "user:alice@fig.example.net" }       # the uid figaro runs as: alice at the terminal and
                                                       # alice on the page are one person, the owner
[authz.upstream]
issuer = "https://fig.example.net"                     # only the second half of the names; it is never asked

[endpoint.web]
path = "/run/fig/web.sock"                             # a unix socket, in a folder that exists
mode = "0660"
authn = "upstream"
```

There is no key, and nothing to renew. No `policy.toml` is needed: without one the owner may do everything and
anybody else nothing. Where a policy is named, bind both names to the owner's role, `principals = ["user:1000",
"user:alice@fig.example.net"]`, or the owner is locked out at the terminal.

**Whoever opens this socket is whom he says he is.** Only the gateway may reach it, by the rights of the folder. Never
forward it to a port, which is open to every user of the machine it ends on; forward it to a socket. Programs that run
as figaro's own user can open it too, the tools of its figaros among them.

What the page may do is the list of calls [below](#what-it-listens-on); ending a figaro is not on it. For somebody who
is not the owner leave `[authz.peercred]` out, name a policy with `user:1000` as owner, and bind
`user:alice@fig.example.net` to a role such as `["read:*", "listen:*", "send:*", "fork:*", "set:*", "mint:*",
"use:sandbox:local"]`. She cannot pick a model then.

### The older way, with a key

Up to figaro 0.107 the daemon can ask the gateway for a proof itself: `authn = "bearer"` there, `--on-behalf-of` and
`--upstream-token-file` or `--token-url` here ([gateway.md](gateway.md#minting-the-upstream-bearer)). The release after
0.107 no longer knows it. Whoever runs it changes both sides **before** he takes that release.

**The folder of `web.sock` has to exist, or the daemon does not start.** `/run` is empty after each boot: let `tmpfiles.d` make it, as in the example below. If gateway and daemon run as one user, `/run/user/UID/figaro/web.sock` needs no folder.

Restart the daemon after a change to any of this: it reads it only when it starts.

## What it wants from what stands in front

A web server that ends TLS, knows who is asking, and passes requests on. On **every** request it passes:

| header | value |
|---|---|
| `Remote-User` | the person's name, exactly the gateway's `--admin`. It comes from the login, never from the browser: **delete the browser's own `Remote-*` headers first** |
| `X-Figaro-Edge` | the secret of `--edge-secret-file`, 32 bytes or more. **Delete the browser's own** |
| `Host` | the name in the address bar. A page's `Origin` must have the same host, or stand in an `--origin` |

The gateway reads these and no other `Remote-*` or `X-Figaro-*`, so a server that cannot delete by a pattern (nginx) sets
the two on every path and is done.

No groups, no mail, no token and no cookie: strip `Cookie` and `Authorization`, the gateway has no use for them.

- Websockets on `/rpc`, `/audio/*` and `/stt/stream` pass through unbuffered (Caddy: `flush_interval -1`; nginx:
  `proxy_http_version 1.1`, the two upgrade headers, `proxy_buffering off`). The gateway pings every 20 s; keep idle
  limits above that.
- Bodies up to 25 MB; the gateway has its own limits below that (10 MiB an upload or a recording).
- The page asks for `rpc`, `audio/…`, `stt…`, `attach` and `picture/…` beside itself. If the page is at `/chat/`, take
  `/chat` off before passing on.

What the login must be able to say is one thing: this request comes from *alice*, or from nobody. Anything
that can do that will do: a proxy that asks oauth2-proxy (Kanidm, Keycloak, Entra, any OpenID provider),
Authelia's or Authentik's forward auth, client certificates, or a fixed name on a host only you reach. Not HTTP basic authentication: Safari sends no password with
a websocket.
From an OpenID provider take the claim `preferred_username`, not `sub`. Kanidm puts `alice@idm.example.net` there
unless the client has `prefer-short-username`.

## What it listens on

A unix socket (`--listen-socket`, mode 0660: whoever may open it and knows the secret is let in), or
`127.0.0.1` with `--port N --peer 127.0.0.1`.

| route | |
|---|---|
| `/rpc` websocket | JSON-RPC 2.0, one daemon connection for each client. Allowed: `angelus.hello`, `angelus.outfits`, `figaro.list`, `.create`, `.follow`, `.unfollow`, `.form`, `.read`, `.qua` (send), `.interrupt`, `.fork`, `.set`, `.queued`, `.queue.delete`, `.queue.update`, `.models.pick`. Another method, or a field the list does not know, is refused by name. 1 MiB a message |
| `POST /attach` | a picture or a PDF, 10 MiB, `X-Attach-Name`; gives an id for the next `figaro.qua` |
| `GET`, `HEAD` `/picture/<aria>/<lt>/<n>` | a picture a message holds; a small one with `?size=` needs `magick` |
| `/audio/<store>/<aria>` websocket | a figaro's answer as sound, while it is written |
| `GET /audio/key/<store>/<aria>:<turn>/<in\|out>` | kept sound |
| `POST /stt?aria=<store>/<aria>` | a recording in, `{text, duration_ms, audio_id}` out |
| `/stt/stream?aria=…&lang=…` websocket | live dictation |
| `/stt/handsfree` websocket | only with `--handsfree` |
| `/audio/speech/*`, `/stt/speech/*` | speech without a figaro, only with `--speech` |

`<store>` is `--store`: a name for this daemon in addresses and in the names of kept sound. The page has to use the same.
Refusals: 403 `not from the edge` (the secret), 403 `admin only` (the name), 403 `foreign origin`, 404 (not a route, or
switched off).

Without a speech service the conversation works whole; `/stt` and `/audio/key` answer 502 with the reason, and the
websockets of sound send one `error` frame and close.

## Every option

| option | default | |
|---|---|---|
| `--upstream-url` | needed | `ws+unix:///run/fig/web.sock:/endpoint`, or `ws://127.0.0.1:PORT/endpoint` for a forwarded one, or `wss://` |
| `--admin` | needed | the one name in `Remote-User` that is served |
| `--store` | needed | a-z, 0-9 and dash, up to 63 |
| `--speech-socket` | needed | the speech service's socket. **Without one name a path that does not exist**: everything but sound works |
| `--remote-user` | off | tell the daemon who is calling, and ask for no key. Leave it on |
| `--listen-socket`, `--mode` | `/run/figaro-gateway/gateway.sock`, 0660 | |
| `--port`, `--peer` | | loopback instead of a socket; `--peer` once for each address the web server comes from |
| `--edge-secret-file` | credential `edge` | |
| `--on-behalf-of`, `--upstream-token-file`, `--token-url`, `--client-id`, `--client-secret-file`, `--audience` | | the older way, with a key |
| `--origin` | the request's own host | further pages that may call, as `https://host`, once for each |
| `--no-attach`, `--no-deflate` | | no uploads; no compression |
| `--say-max-chars`, `--say-session-chars`, `--say-daily-chars` | 3000, 50000, 200000 | characters one answer, one open page and one day may send to speech; 0 is no limit |
| `--say-run-idle-ms` | 20000 | |
| `--speech`, `--speech-day-chars`, `--speech-day-live-min`, `--speech-day-file-min` | off, 300000, 300, 600 | speech without a figaro |
| `--handsfree`, `--no-handsfree`, `--handsfree-*` | off | needs an outfit for `figaro.decide` and the right to it; [gateway.md](gateway.md#stthandsfree) |
| `--otlp-endpoint` | none | traces and counts go nowhere without it |
| `--fault-socket` | none | for tests |

A *credential* is a file of that name in `$CREDENTIALS_DIRECTORY`, which systemd's `LoadCredential=` fills; anywhere else use
the flag. `$STATE_DIRECTORY` is where the counts of a day outlive a restart; without it they are kept in memory.

## An example without NixOS

The unit `/etc/systemd/system/figaro-gateway.service`. The daemon's socket lies in a folder of its own, `/run/fig`,
made by `/etc/tmpfiles.d/fig.conf` with the line `d /run/fig 2750 alice figaro-gateway -`, so that both may reach it.

```ini
[Unit]
Description=figaro gateway
After=network.target

[Service]
ExecStart=/usr/bin/node /opt/figaro-forms/packages/bridge/dist/gateway-main.js \
  --upstream-url ws+unix:///run/fig/web.sock:/endpoint --remote-user \
  --admin alice --store home --speech-socket /run/no-speech.sock \
  --listen-socket /run/figaro-gateway/gateway.sock --no-attach
LoadCredential=edge:/etc/fig/edge
User=figaro-gateway
Group=figaro-gateway
UMask=0007
RuntimeDirectory=figaro-gateway
StateDirectory=figaro-gateway
Restart=on-failure
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes

[Install]
WantedBy=multi-user.target
```

`openssl rand -hex 32 > /etc/fig/edge`; root's, 0600. The web server's user joins the group `figaro-gateway`
and gets the same secret. The gateway may start before the daemon: it dials for each page that comes.

Caddy, with oauth2-proxy on 4180 as the login (its flags: `--provider=oidc --set-xauthrequest --reverse-proxy
--trusted-proxy-ip=127.0.0.1/32 --code-challenge-method=S256`):

```
fig.example.net {
  route {
    request_header -Remote-*
    request_header -X-Auth-Request-*
    request_header -X-Figaro-*
    reverse_proxy /oauth2/* 127.0.0.1:4180
    forward_auth 127.0.0.1:4180 {
      uri /oauth2/auth
      copy_headers X-Auth-Request-Preferred-Username>Remote-User
      @signed_out status 401
      handle_response @signed_out {
        redir * /oauth2/start?rd={scheme}://{hostport}{uri} 302
      }
    }
    @gateway path /chat/rpc /chat/attach /chat/picture/* /chat/audio/* /chat/stt /chat/stt/*
    handle @gateway {
      request_header -Cookie
      uri strip_prefix /chat
      reverse_proxy unix//run/figaro-gateway/gateway.sock {
        header_up X-Figaro-Edge "{file./etc/caddy/edge}"
        flush_interval -1
      }
    }
    # the page's files at /chat/ and /chat/assets/, see zanni
  }
}
```

## See that it works

From the inside out; each step alone names the part that is wrong.

```sh
UP='-H Connection:Upgrade -H Upgrade:websocket -H Sec-WebSocket-Version:13 -H Sec-WebSocket-Key:AAAAAAAAAAAAAAAAAAAAAA=='
code() { curl -s -m 3 -o /dev/null -w '%{http_code}\n' "$@"; }
D="--unix-socket /run/fig/web.sock http://d/endpoint"  G="--unix-socket /run/figaro-gateway/gateway.sock http://g/"

code $UP $D                                                                             # 401: figaro is there and wants a name
code $UP $D -H 'Remote-User: alice'                                                     # 101: it knows alice
code $UP $D -H 'Remote-User: mallory'                                                   # 403: and nobody else
sudo -u nobody curl -s -m 3 $D; echo $?                                                 # 7: no other user gets to the socket
code $G                                                                                 # 403: the gateway wants the secret
code $G -H "X-Figaro-Edge: $(cat edge)" -H 'Remote-User: alice'                         # 404: it knows both (there is no page at /)
```

(`curl -H @file` keeps the secret out of the process list, if others use the machine.) Then a word to figaro through it all,
from the checkout:

```js
// hello.mjs, run in packages/bridge: node hello.mjs EDGE_FILE
import { readFileSync } from "node:fs";
import WebSocket from "ws";
const ws = new WebSocket("ws+unix:///run/figaro-gateway/gateway.sock:/rpc", {
  headers: { "X-Figaro-Edge": readFileSync(process.argv[2], "utf8").trim(), "Remote-User": "alice" },
});
ws.on("open", () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "figaro.list", params: { limit: 3 } })));
ws.on("message", (m) => { console.log(String(m)); ws.close(); });
ws.on("close", (code, why) => console.log("closed", code, String(why)));
ws.on("error", (e) => console.log(e.message));
```

| what happens | what it is |
|---|---|
| the daemon answers 401 to a name | it still has `authn = "bearer"`, or was not restarted |
| 403 to alice | `[authz.peercred]` and `[authz.upstream]` do not make the same name, or a policy does not bind it |
| `figaro` at the terminal says "holds no role here" | a policy that binds only `user:1000`; add the new name |
| the socket opens and closes with 1011 | the gateway did not reach the daemon; its log says why, never a secret |
| `admin only` | the web server's `Remote-User` is not `--admin` |
| websockets 403, all else fine | `Host` was changed on the way: it must equal the host of `Origin` |
| `none grants use here` on a fork | `use:sandbox:local` |
| works, stops after a minute or two of silence | something on the way closes idle websockets under 20 s |

## The other parts

| part | where | without it |
|---|---|---|
| figaro | [jack-work/figaro](https://github.com/jack-work/figaro) | nothing to talk to |
| the page | [jack-work/zanni](https://github.com/jack-work/zanni), `packages.figchat-shell`: static files that call the routes above | write your own with `figaro-forms/aria` |
| the speech service | `figchat-speech`: a program on a unix socket. The gateway calls `/tts`, `/stt`, `/stt/stream` and `/audio/key`; any program that answers those will do | no sound, no dictation |
