# The gateway, alone

`figaro-gateway` stands between a web page and one figaro daemon. This page is for somebody, or some
figaro, who wants to run it on a host of their own, with their own web server and their own login, on
any Linux. Nothing else is needed to use it: the page and the speech service are separate programs with
pages of their own ([The other parts](#the-other-parts)).

It does three things:

- passes a short list of figaro's JSON-RPC calls from a browser to the daemon, for **one** person;
- presents the daemon with a credential the browser never sees, and says on whose behalf it calls;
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

With Nix: `nix build github:jack-work/figaro-forms/v0.30.0#bridge` gives `result/bin/figaro-gateway`.

For uploads it calls `magick` (ImageMagick 7, with HEIF for iPhone pictures), `pdfinfo`, `pdftotext` and
`pdftoppm` (poppler) from its PATH. Without them start it with `--no-attach`.

## What it wants from figaro

figaro 0.106 (tried; older ones may do), a web endpoint, a credential, and the right to speak for one person. In
`~/.config/figaro/config.toml`:

```toml
[troupe]
name = "home"                                          # keep the name if there is one

[authz]
policy = "policy.toml"
owner_principals = ["user:alice@troupe:home"]          # on the web, alice counts as the owner

[[authz.delegation]]
principal = "service:figaro-gateway@troupe:home"       # this service
users = ["user:alice@troupe:home"]                     # may speak for this person, nobody else

[endpoint.web]
path = "/run/fig/web.sock"                             # a unix socket, in a folder that exists
mode = "0660"
authn = "bearer"
```

`policy.toml` beside it. Once a policy is named, everything has to be granted, the owner's own rights too:

```toml
[roles.owner]
permissions = ["*:*"]

[roles.web]
permissions = ["read:*", "listen:*", "send:*", "fork:*", "set:*", "mint:*", "use:sandbox:local"]

[[bind]]
role = "owner"
principals = ["user:1000"]                             # the uid the daemon runs as

[[bind]]
role = "web"
principals = ["service:figaro-gateway@troupe:home", "user:alice@troupe:home"]
```

`fork` needs `use:sandbox:local` as well. Take verbs out of `web` to make the page do less: without `set`
it cannot change a form, without `mint` it cannot make a new figaro. Whoever speaks for another can never end
a figaro, dress it or write under `system.`, whatever the policy says.

**The credential**, one of three:

| | how | for |
|---|---|---|
| figaro's own key | `figaro troupe apikey mint home service:figaro-gateway --static --ttl 365d -j > minted.json` (with `umask 077`). `jq -r .api_key` of it is the token; `jq -r .config` is a block `[[authz.api_keys]]`, only a hash, for the end of `config.toml`. At most 365 days, then a new one | every setup; needs no login server |
| tokens of an OpenID provider | `--token-url`, `--client-id`, `--client-secret-file`, `--audience`: a `client_credentials` grant with `client_secret_basic`, renewed at 80% of its life | a provider whose access token is a **signed JWT** |
| a token in a file | `--upstream-token-file` with any bearer the daemon takes. Read once at the start, never renewed | trying things |

For a provider's tokens the daemon also needs:

```toml
[[authz.issuers]]
issuer = "https://login.example.net"                   # equal to the token's `iss`, letter by letter
jwks = "https://login.example.net/jwks.json"
clients = { "figaro-gateway" = "service" }             # equal to the token's `client_id`
```

It checks the signature (RS256, ES256 or EdDSA), `iss`, `exp` and `client_id`; `aud` and the header's `typ`
only if `audience` or `types` are set there; `scope` never. The names are then
`service:figaro-gateway@login.example.net` and `user:alice@login.example.net` (the issuer without `https://`), in
the delegation, the owner principals and the policy alike.

**Kanidm:** its `client_credentials` token is encrypted for Kanidm itself (five parts, not three), so figaro answers
401 to it (tried with 1.12.4). Use figaro's own key for the gateway; Kanidm is still a fine login for the person.

**The folder of `web.sock` has to exist, or the daemon does not start.** `/run` is empty after each boot: let `tmpfiles.d` make it, as in the example below. If gateway and daemon run as one user, `/run/user/UID/figaro/web.sock` needs no folder.

Restart the daemon after a change to the endpoint, the troupe, the issuers or the keys: it reads them only when it starts.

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
| `--on-behalf-of` | off | call as the person, not as the service. The delegation above needs it; leave it on |
| `--listen-socket`, `--mode` | `/run/figaro-gateway/gateway.sock`, 0660 | |
| `--port`, `--peer` | | loopback instead of a socket; `--peer` once for each address the web server comes from |
| `--edge-secret-file` | credential `edge` | |
| `--upstream-token-file` | credential `upstream-token` | |
| `--token-url`, `--client-id`, `--client-secret-file`, `--audience` | the secret: credential `client-secret` | instead of the token file |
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
  --upstream-url ws+unix:///run/fig/web.sock:/endpoint --on-behalf-of \
  --admin alice --store home --speech-socket /run/no-speech.sock \
  --listen-socket /run/figaro-gateway/gateway.sock --no-attach
LoadCredential=upstream-token:/etc/fig/token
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

`openssl rand -hex 32 > /etc/fig/edge`; both files root's, 0600. The web server's user joins the group `figaro-gateway`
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

code $UP $D                                                                             # 401: figaro is there and asks for a key
code $UP $D -H "Authorization: Bearer $(cat token)"                                     # 101: it takes this one
code $UP $D -H "Authorization: Bearer $(cat token)" -H 'X-Figaro-On-Behalf-Of: alice'   # 101: and lets it speak for alice
code $G                                                                                 # 403: the gateway wants the secret
code $G -H "X-Figaro-Edge: $(cat edge)" -H 'Remote-User: alice'                         # 404: it knows both (there is no page at /)
```

(`curl -H @file` keeps the key out of the process list, if others use the machine.) Then a word to figaro through it all,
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
| the daemon answers 401 to the key | the block `[[authz.api_keys]]` is missing or of an older key, the daemon was not restarted, or the key has ended. With a provider's token: `iss`, `client_id`, or it is no signed JWT |
| 403 `on-behalf-of refused` | the delegation: the service or the person is spelled differently there |
| the socket opens and closes with 1011 | the gateway did not reach the daemon; its log says why, never a secret |
| `admin only` | the web server's `Remote-User` is not `--admin` |
| websockets 403, all else fine | `Host` was changed on the way: it must equal the host of `Origin` |
| `none grants use here` on a fork | `use:sandbox:local` |
| it does not start, `token endpoint answered …` | only with `--token-url`: the client, its secret or its grant |
| works, stops after a minute or two of silence | something on the way closes idle websockets under 20 s |

## The other parts

| part | where | without it |
|---|---|---|
| figaro | [jack-work/figaro](https://github.com/jack-work/figaro) | nothing to talk to |
| the page | [jack-work/zanni](https://github.com/jack-work/zanni), `packages.figchat-shell`: static files that call the routes above | write your own with `figaro-forms/aria` |
| the speech service | `figchat-speech`: a program on a unix socket. The gateway calls `/tts`, `/stt`, `/stt/stream` and `/audio/key`; any program that answers those will do | no sound, no dictation |
