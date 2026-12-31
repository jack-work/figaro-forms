# figaro-gateway

The `figaro-gateway` binary (packages/bridge) fronts one person's figaro daemon for the
figaro web client and adds voice, and nothing else: speech out (it tees a followed
aria's spoken prose into figchat-speech, the speech service) and transcription in (`POST /stt`). The
conversation itself is figaro's UI IR, native and untouched: `/rpc` is a raw
passthrough of the upstream's JSON-RPC, so a page folds the same `figaro.aria` frames
the pager does with `figaro-forms/aria` (docs/aria.md). It sits behind the edge:
every request needs the edge secret in `X-Figaro-Edge` and the admin in
`Remote-User`.

## Routes

- `/rpc` (WebSocket): JSON-RPC to the upstream, one upstream connection per client.
  Allowed: `angelus.hello`, `angelus.outfits`, `figaro.follow`, `figaro.unfollow`,
  `figaro.form`, `figaro.read`, `figaro.qua`, `figaro.interrupt`, `figaro.queued`,
  `figaro.queue.delete`, `figaro.queue.update`, `figaro.fork`,
  `figaro.list`, `figaro.create`, `figaro.set`, `figaro.models.pick`.
  Everything else (form.create, kill) is refused. A `figaro.list` carrying `query`
  is answered by the gateway itself (see Search). The gateway forwards only the members it
  has checked: `jsonrpc`, `id`, `method` and `params`. Params must be an
  object (an array, null or a scalar is refused), and every method has its list of fields:
  `angelus.hello` only `version`, `figaro.follow` only `figaro_id` and `channels`,
  `figaro.unfollow` only `figaro_id`, `figaro.form` only `figaro_id`, `intrinsic`, `client` and
  `traceparent`, `figaro.read` only `figaro_id`, `at`, `backward`, `limit` and `floor`. `figaro.qua` may carry only
  `figaro_id`, `text`, `images`, `traceparent` (W3C only, else refused), `attachments` and
  `dictation` (an `audio_id`, else refused; the gateway keeps it), `id` (a string of 1 to 128 bytes: a daemon
  whose hello names `qua.id` takes a message with an id once, however often it is sent); a page's qua carrying
  `hands_free` is refused, since only the hands-free hand-off sets it. `figaro.fork` only `figaro_id`, `at_turn` and
  `at_lt`, `figaro.list` only `query`, `limit`, `before`, `global` and `ids_only`, `figaro.create` only `outfits` (no patch, no cwd), `angelus.outfits` only
  `spec`, `figaro.set` only `figaro_id`, `patch`, `client`, `seq` and `if_version`,
  `figaro.models.pick` only `figaro_id`, `provider` and `model`, `figaro.queued` only
  `figaro_id`, `figaro.queue.delete` only `figaro_id`, `epoch` and `ids`, and `figaro.queue.update`
  only `figaro_id`, `epoch`, `id` and `text`: any other
  field (`form` with its patch, context or outfits on a qua; a fork's
  `patch`, `outfits`, `seat`, `studies`, `abdicates`; a set's `outfits` and
  `assert`) is refused with an error naming
  it, never dropped silently. A `figaro.interrupt` also cancels pending audio for
  that aria. A message (however the browser fragments it) is limited to 1 MiB
  (`maxFrameBytes`): one over it is answered with a JSON-RPC error naming the limit
  and its size, for the request's id when its first 256 bytes show one, and the
  socket stays open; past 8 MiB (or 8 times the limit) the socket closes with 1009.
  Images go through `POST /attach`. An upstream connection that fails a send closes the
  page's socket with 1011 instead of taking the gateway down. A failure to
  reach the upstream closes the socket with a fixed reason; the detail goes to the
  gateway's log with the query and userinfo removed.
- `/audio/<aria>` or `/audio/<store>/<aria>` (WebSocket, aria is the 32-hex id; a
  store the gateway does not serve is answered with an `error` frame, code `store`,
  and the socket closes): follows the aria server-side
  with `figaro-forms/aria` (the native store: `onFrame` and `onTurnEnd`), one follow
  and one speech session per reply however many sockets listen. It speaks the
  output-role prose nodes (`node.type === "prose"`, `node.role === "output"`) of
  the frames it is told. Its frames are the gateway's own side channel, not UI IR.
- `GET /audio/key/<store>/<aria>:<turn>/<in|out>`: replay, passed to the speech socket
  with `Range`. `out` is a reply's speech; `in` is the message's own dictation. Only
  keys of the gateway's own store (404 otherwise); an unparsable target or escape
  answers 400. A streamed dictation (`/stt/stream`) is stored before its turn exists,
  so the gateway keys it: after the stream's `done` it remembers the clip for that
  session and aria (10 minutes). A `figaro.qua` from the same session that sends the
  dictated text names the clip with `dictation: <audio_id>`; when a turn opens whose
  inquiry (or one sender's segment of it) is that text, with any folded PDF text after
  it, the gateway keys the clip `<store>/<aria>:<turn>/in` (speech's
  `POST /audio/<id>/key`), logging `dictation keyed audio_id= key= session=`. A typed
  qua, or one sent as steering, keys nothing.
- `GET /picture/<aria>/<lt>/<n>?call=<tool call id>&size=<px>`: a picture a message holds.
  See below.
- `POST /stt?aria=<store>/<aria>`: dictation. See below.
- `POST /stt/key/<store>/<aria>:<turn>/in`: re-transcribe a stored clip. See below.
- `/stt/stream?aria=<store>/<aria>&lang=<bcp47>` (WebSocket): live dictation. See below.
- `/stt/handsfree?aria=<store>/<aria>&lang=<bcp47>` (WebSocket): hands-free dictation that
  sends to the figaro on its own when the words meet its stop rule. Off unless the gateway
  is started with `--handsfree` (and not `--no-handsfree`); off, it answers 404. See below.
- `/audio/speech/*` and `/stt/speech/*`: speech both ways without a figaro. See below.
- Anything else goes to `GatewayOptions.routes` (HTTP) or `GatewayOptions.sockets`
  (upgrades), else 404. `figaro-gateway` mounts `stt({socket, store})` on both.

## Search

`figaro.list` with `query` on `/rpc` finds arias by name, mantra and id. Params:
`query` (a string, trimmed, 1 to 64 characters), `limit` (1 to 50, default 20),
`before` (the `next_before` of the previous page) and `global` (also forms); any
other field, or a value out of range, is refused with an error naming it. The query
is split on spaces into distinct terms, and every term must hit, case-insensitively:
a substring of `handle`, `mantra`, `name` or one of `roles`, or a prefix of `id` or
`short` (a leading `@` is ignored on both sides). A term never spans two fields.
Reaped and anchor rows never match; retired and dormant ones do, with their state.
Rows are ordered as the daemon pages a list (`last_active` newest first, then
`id`), and `before` is the daemon's cursor `<last_active>:<id>`. Each row carries
only `id`, `short`, `handle`, `node`, `name`, `mantra`, `roles`, `state`, `kind`,
`last_active`, `created_at`, `retired_at`, `parent` and `message_count`, those
present.

The gateway asks the upstream for the whole listing (`figaro.list`, `{}` or
`{global: true}`) on the page's own connection, so the daemon's read rules for the
signed-in user apply, and passes `refused` and `refused_why` on. It holds that
listing, lowercased once, for 5 s per socket, then drops it: searching as one types
costs one listing. One search waits per socket: a newer search refuses the one still
waiting on its listing ("superseded"). The upstream's error is passed to the asker
as it came. The reply is a `ListResponse`: `{figaros, next_before?, refused?,
refused_why?}`. A `figaro.list` without `query` passes through untouched.

Request ids above 2^52 are the gateway's own: its search listings count down from
2^53 - 1, and a page request with such an id is refused, as one with a negative id
is (see the handover).

## POST /stt

Body is the browser's recording, with its own `Content-Type`: `audio/webm`
(`codecs=opus` allowed) or `audio/mp4`. At most 10 MB, and the first bytes must be
those of the type claimed (EBML for webm, `ftyp` for mp4). At most 4 clips are in
flight at once (`503` beyond). The gateway passes the clip to figchat-speech, with
the bare media type as its `Content-Type`, `POST /stt` on the speech socket and answers:

- `200 {"text", "duration_ms", "audio_id"}`. `audio_id` names the stored clip in
  figchat-speech (`POST /stt/<audio_id>` there re-transcribes it).
- `400 {"error"}`: `aria` is missing, malformed, or names another store; or the body is empty.
- `405` for anything but POST.
- `413 {"error"}`: over 10 MB. A declared `Content-Length` over the limit is refused
  unread; otherwise reading stops at the limit and the connection closes.
- `415 {"error"}`: any other type (`audio/ogg` included), refused before the body is read, or a body that is not the type it claims.
- `503 {"error"}`: too many clips in flight.
- `502 {"error"}`: speech is unreachable, answers non-200 (its error text is passed on),
  or answers without `text`, `duration_ms` and `audio_id`.

`aria` is checked and not forwarded: a clip usually precedes its turn, so it has no
audio key yet. The text belongs in the composer; sending it is an ordinary prompt.

## POST /stt/key/<key>

Re-runs speech-to-text on a clip figchat-speech already holds, named by its turn key
`<store>/<aria>:<turn>/in` (plain or URL-encoded). The gateway looks the key up
(`POST /audio/keys`) and asks for `POST /stt/<audio_id>`; no body. Answers in
`/stt`'s shape, `200 {"text", "duration_ms", "audio_id"}`, or:

- `400 {"error"}`: not a clip key (`/out` included), or another store's.
- `404 {"error"}`: no clip under that key.
- `405` for anything but POST.
- `409 {"error"}`: speech holds a reply under it, not a clip.
- `503 {"error"}`: too many clips in flight (shared with `/stt`).
- `502 {"error"}`: speech unreachable or answering anything else.

## /stt/stream

Live dictation: words reach the composer while the user speaks. The gateway checks
`aria` as `POST /stt` does (not forwarded) and `lang` (default `en-US`, pattern
`^[a-z]{2,3}(-[A-Z]{2})?$`), takes one of the clips-in-flight slots shared with
`POST /stt`, and opens figchat-speech's WS `/stt/stream?lang=` on the speech socket.
Speech's frames pass through verbatim; the gateway adds only its own errors.

Client to server: binary frames of PCM s16le, 16 kHz, mono (an AudioWorklet; not
MediaRecorder), each 2 to 6400 bytes and even. Text frames are JSON:
`{"type":"end"}` (no more audio: finish, store, answer `done`) or
`{"type":"cancel"}` (abort, nothing stored, close 1000 without `done`).

Server to client, text (JSON):

- `{type:"ready"}`: recognition is open. Audio sent before it is held, at most 2 s
  (64000 bytes); past that, `unreachable`.
- `{type:"partial", text, offset_ms}`: the current phrase so far; replaces the last
  partial with the same `offset_ms`.
- `{type:"final", text, offset_ms, duration_ms}`: a settled phrase; append it, drop
  the partial. Finals come in offset order; a partial never follows its final.
- `{type:"done", audio_id, duration_ms, text}`: after `end`; `text` is the finals
  joined by single spaces; `audio_id` names the stored clip (WAV), which
  `POST /stt/key` re-transcribes once keyed (`POST /audio/<id>/key` on speech).
  Then close 1000.
- `{type:"error", code, text}`, then close 1011 (1008 for `bad-request`). Codes:
  `bad-request` (aria, lang, or a frame of the wrong shape; query faults are refused
  before speech is dialed), `busy` (no slot), `idle` (no audio for 10 s),
  `too-long` (over 5 minutes or 9.6 MB), `speech` (recognition failed, or speech
  closed early), `unreachable` (speech socket down, or not ready within 2 s of audio).

A client that drops mid-stream cancels recognition upstream.

## /stt/handsfree

Hands-free: the client streams audio as on `/stt/stream`; the gateway transcribes it,
shows the words, and decides on its own when the message is complete, then sends it
to the aria as a prompt. The wire contract is the one `/stt/stream` uses for the query
(`aria`, `lang`, `session`) and the audio frames (PCM s16le, 16 kHz, mono, 2 to 6400
bytes, even), and at most twice real time (64000 bytes a second, with 2 s of slack;
faster is `bad-request`). At most 2 hands-free sockets at once (`busy` beyond). That
cap is the gateway's: figchat-speech serves every stream, clip and reply from one
pool of recognizer calls (4 by default), so hands-free shares it with dictation and
speech out.

The stop rule is the aria's form key `system.handsfree.stop`, read as the user when the
socket opens (a read that does not answer within 5 s fails the session with `stop`)
and again after every send; `system.*` never reaches the aria's context.
The value is taken only when the owner wrote it: the gateway reads the key's form log (and
the latest write under `system`) as the user, and a value whose last write carries an aria,
or that an aria's later write to `system.handsfree` may have changed, or whose history
cannot be read, is refused; the default applies and `ready.stop` says `source: "refused"`
with the refused text. Without a value the gateway's `--handsfree-stop` applies (default: the speaker ends with the
words over and out). The threshold and the gap are gateway flags.

The loop judges only SETTLED text: the consecutive final phrases of the message, once
the newest is final and the client has sent 500 ms of audio after its end (the session's
client-audio clock; silence the gateway feeds a retiring stream never counts). A final
forced by a rotation, or an open phrase promoted when its stream is cancelled, waits
until the stream now taking audio has reported, or 1.5 s of client audio. A partial is
never judged. The gateway calls `figaro.decide` with that text as `context` (its last
`contextChars` characters when that knob is set), the question built from the stop rule
(passed as quoted data, at most 300 characters), and `outfit` set to
`--handsfree-outfit`. Never more than one decide call in flight; the next starts
`--handsfree-gap-ms` after the last answer, and only on settled words that changed. A
call is passed `deadline_ms` = `--handsfree-decide-deadline-ms` (700): the daemon cuts a call
not answered by then, and the same settled text is asked again at once (5 cuts in a row
end the session with `decide`; needs figaro 0.103.7 or later). An answer at or over
`--handsfree-threshold` (0.95) sends exactly the judged phrases with `figaro.qua` as the user,
marked `hands_free: true` (a style hint for the figaro, never authority);
anything begun after them stays as the next message. Each session may make 1500 decide
calls and spend 1.5M estimated input tokens; a shared daily budget may refuse a call;
either ends the session with `budget`. A gateway also keeps daily caps, all reset at local midnight: 10000 decide calls,
10M estimated decide input tokens and 6 hours of client audio for hands-free; past any of
them a session ends with `budget`. The counts persist in `$STATE_DIRECTORY` when systemd
sets it (gateway-counters.json); without it they are kept in memory, a restart resets
them, and the gateway says so once in its log. Decide failures, or deadline misses, 5 in a
row end it with `decide`.

`figaro.decide` is not delegable, so the gateway calls it as its own principal on a
second upstream connection without `X-Figaro-On-Behalf-Of` (a call waits at most 5 s
for that connection to open, and counts as a failed decide if it does not). The daemon
admits a decide by `send` as well as by `decide:outfit:<name>`, so a gateway whose role
holds `send:*` may decide in any outfit it names. Such a caller may not choose the
provider or model; the outfit's `[system.decide]` does.

Speech streams last at most 5 minutes, so the gateway ends its stream after 4.5
minutes (or 8.64 MB) and opens the next one first. The old stream is fed silence and
kept until a final reaches the end of the audio it heard from the client (less
300 ms), or for 1.5 s at most, so words spoken just before the switch are still
recognised; its finals land before the new stream's words. The gateway then ends it
with `cancel`, never `end`, so figchat-speech stores no clip. A final that arrives
after that cancel is dropped, and a failure of the old stream does not end the session. A session holds
at most two speech streams: the next rotation waits until the retired one has closed.
The client sees one stream. Words recognized before `ready` are held, not lost: they
show in the first partial, and `done` or `error` returns them if the session ends
first.

Speaking window and mute. `{"type":"speaking","turn":T}` and `{"type":"quiet"}` bracket a
reply the client plays (it sends zeros in place of the microphone meanwhile). A say read
aloud on the same aria and session opens the window from the gateway's side too, except
that a chunk of the turn the client last quieted does not reopen it (a tap that stops a
reply keeps the words said after it); the client's next `speaking` for that turn does. A
`speaking` with `ms` (a stored reply's length) holds the window to `ms` + 2 s, capped at
10 minutes; a `speaking` with neither audio nor `ms` ends after 10 s, and a say that ends
with cancel, error or a lost listener ends it 2 s later. If
`quiet` never comes the window ends at the running playhead's end + 2 s. While it is open
no decide runs, and every phrase that starts inside it is dropped: a dropped final with
words is reported as `{type:"dropped", msg, words}` (a count, never the words).
`quiet` may carry `clipped_ms`, the voiced time the client zeroed in its tail; the
gateway logs the number (`handsfree: quiet clipped_ms=N`) and nothing else.
`{"type":"mute"}` settles and cancels the speech stream (never `end`), stops the idle
timer, ignores audio and makes no decide call until `{"type":"unmute"}`, which opens a
fresh stream; a session muted for 30 minutes ends with `idle`. `ready` carries
`speaking: true` and `mute: true` when the gateway takes these frames.

A client may stop its capture while a reply plays instead of sending zeros.
`--handsfree-reply-stream` says what the speech stream gets from the client's `speaking`
until its `quiet` or the end of the speaking window, whichever comes first (an experiment
to try things; leave the default otherwise). `pass` (default): only the client's frames, so a silent
client is ended as `idle` after 10 s and speech ends an unfed stream after its own 10 s.
`fill`: after 120 ms without a client frame, the gateway feeds zeros on the client's
clock into the same stream, so rotation, billing and the window go on as with zeros from
the client; it logs `handsfree: reply ended by <quiet|window|cap> after N ms, M ms filled`.
`retire`: the stream is settled and cancelled at `speaking` (as by `mute`, never `end`),
client frames meet no stream and are not billed, and a fresh stream opens at the end,
whose first audio is held up to 2 s until speech is ready. In `fill` and `retire` the
idle timer holds through the bracket, which a cap of 10 minutes and 2 s also ends. The window and its
drops are the same in every mode.

Client to server, text: `{"type":"end"}` (stop listening, send nothing more; a send
already in flight finishes and reports `sent`; then `done`, close 1000),
`{"type":"cancel"}` (close 1000, nothing more), `{"type":"clear"}` (drop the pending
words and keep listening; the next partial carries the next message number). A clear
during a hand-off drops the words heard so far, including the ones being sent; the
hand-off still completes and reports `sent`, and the cleared words never come back.

Server to client, text (JSON):

- `{type:"ready", stop:{text, source:"form"|"default"}, threshold, gap_ms}`.
- `{type:"partial", msg, text}`: the whole pending transcript of message `msg`
  (from 1; across partials it never goes down); each replaces the last for the same
  `msg`.
- `{type:"check", msg, p, ms, words, late}`: one decide answer (the probability of
  complete, the call's round trip, the settled words judged, and whether it came after
  the deadline). `ms` and `late` are measured at the gateway, the decide connection's first
  dial and the transit back included, so `late` can read true for an answer a cutting
  daemon gave just under the deadline. A client may ignore it.
- `{type:"unsent", msg, words, reason}`: words of message `msg` were not sent: a yes held
  back by the speaking window or mute (`muted`), a yes on words that changed while it was
  asked (`late-changed`), a yes whose hand-off failed without reaching the aria
  (`send-failed`: the figaro refused it, or the user's upstream was down), the session
  ending with pending words after a no (`no`), or ending before those words were judged
  (`ended`). Each reason other than `ended` holds only while the pending settled words are
  the ones that answer was on. It comes only after `ready`, before `done` or `error`, never on
  `cancel` or when the client leaves, and never while a hand-off is in flight. Counts
  only, never the words.
- `{type:"sending", msg}`: a yes started the hand-off of message `msg`; `sent` or an
  error follows.
- `{type:"sent", msg, text}`: the aria took `text` as a prompt. No partial of `msg`
  follows it. After a clear during the hand-off, partials of a later message can
  precede it.
- `{type:"stop", text, source}`: the rule changed on the form since the last read.
- `{type:"done", msg, text, maybe_sent?}`: after `end`; `text` is the unsent remainder.
  `maybe_sent: true` when a hand-off in flight was lost with its outcome unknown: the
  words are kept, and they may also have reached the figaro. Close 1000. An `error` after
  such a hand-off carries `maybe_sent: true` the same way.
- `{type:"error", code, text, msg, kept}`, then close 1011 (1008 for `bad-request`);
  `kept` is the unsent remainder; the close reason is the code. A failure during a hand-off waits for it (at most
  15 s): if the aria took the words, `sent` comes first and `kept` never holds them;
  if not, `kept` does. Never both. Codes: `bad-request`, `busy`, `idle` (no audio frame
  for 10 s), `too-long` (2 hours, or one message over 40000 characters), `speech`,
  `unreachable`, `stop` (the form could not be read), `decide`, `budget`, `send` (the aria
  refused the prompt), `send-unknown` (the outcome is unknown: the words may have been
  sent; `maybe_sent: true`), and `bad-aria` (the `aria` query field is not
  `<store>/<32 hex>` of this gateway's store, or has anything after the id; close
  1008).

A socket is one session: a client that reconnects starts again at message 1.

Per decide: `handsfree: decide p=<2dp> settled=true words=<n> ms=<n> late=<bool>`, or for a
cut `decide p=none ... late=true cut=true (N in a row)`; per send `handsfree: sent msg=<n>
words=<n> via=decide`; per unsent message `handsfree: not sent msg=<n> words=<n>
reason=<no|late-changed|muted|send-failed|ended>`. Counts only.
Log lines: `handsfree: open aria= lang=` for every upgrade (the aria's first 8 hex, or
`invalid`), `handsfree: refused code= close= reason=` for every refusal before the
session starts, `handsfree: error code= close= after ...` for every failure,
`handsfree: ready aria= stop=form|default`, `handsfree: decide failed (N in a
row)`, `handsfree: speech stream N retired after`, and one closing line (`ended`,
`cancelled`, `client left`, or the error code), each with `session=`; no words.

## Speech without a figaro

Text to sound and sound to text for a page that has no aria, behind the same edge gate
and the same check of the page's origin. The gateway serves it only when started with
`--speech`; without it every route here answers 404.

- `/audio/speech/tts?voice=&format=pcm|mp3` (WebSocket): one part of a text. In:
  `{"text"}` any number of times, then `{"end":true}`, no other field. Out: binary sound
  while it is made (pcm is s16le, 24 kHz, mono), then `{"audio_id"}` and close 1000, or
  `{"error"}` and close. A part holds at most 5000 characters (`part-limit`); a longer
  text is several parts, at most two at once. Without a frame either way for 30 s the
  socket closes (`idle`).
- `GET /audio/speech/clip/<audio_id>`: a stored part or recording, with `Range`; `HEAD` too.
- `GET /audio/speech/voices`: `{"default", "voices"}`.
- `/stt/speech/stream?lang=` (WebSocket): live words, one at once. The frames are those of
  `/stt/stream`; an `error` frame also carries its code as `error`.
  A session may last 65 minutes. Speech's own sessions end after 5, so the gateway opens
  the next one at a settled word after 4 minutes, or at 4:45, and sends it the sound since
  that word again (after silence 10 s, never more than 2 minutes); offsets run on, and the
  words of the session left behind are dropped from there. Each session is stored as a
  clip: `done` carries them in order as `audio_ids`, the last as `audio_id`, and the whole
  text. Sound sent again counts for the day. After `end` the answer is `done`, or an error
  once speech has said nothing for 20 s. While two sessions meet, up to three of the
  speech service's calls are held for some seconds, so another caller may hear `busy`. If
  every next session is refused until the running one is 5 minutes old, the stream ends
  with `too-long`.
- `POST /stt/speech/file`: a recording (`audio/webm`, `audio/ogg` or `audio/mp4`, at most
  10 MiB, one at once), answered with `{"text", "duration_ms", "audio_id"}`.
- `GET /audio/speech/limits`: `{"tts": {part_chars, day_chars, day_used}, "stt":
  {session_ms, day_ms, day_used_ms}, "file": {bytes}}`.

Each way has its own count per local day: `--speech-day-chars` (default 300000),
`--speech-day-live-min` (300) and `--speech-day-file-min` (600); 0 shuts that way. The
count is written to `$STATE_DIRECTORY` before the text or the sound goes to the speech
service, so a restart keeps it, and what can not be counted is refused (`not-counted`):
the gateway needs a state directory for these routes. Live sound is counted 5 s ahead and
put right at the end; a recording is held at 2 bytes a millisecond until its real length
is known. Past the day the answer is `{"error":"day-limit","limit","used"}`, as HTTP 429
or as a frame and close 1013. `busy` is HTTP 503 or a frame and close 1013.

When the client goes away the call to the speech service ends with it. The log names
counts, times and ids, never the text or the words.

## /audio frames

`/audio/<aria>?follow=say` is the hands-free reader. On such a socket nothing is
spoken unasked: the live follow below never speaks to it, and the gateway
synthesizes nothing for it until it sends `say`. `ready` then carries
`follow:"say"`. Its `say` also takes a turn that is still running (below), its
`cancel` stops only its own say, and a hands-free socket of the same figchat
session and aria watches its says (started, each chunk relayed, ended) to place
its speaking window.

Server to client, text (JSON):

- `{type:"ready", aria, store, follow?}` once the follow is live (`follow:"say"` on a
  `?follow=say` socket). Finished turns are never
  spoken. A turn already running when the follow starts is spoken **from the join
  point on**: the text its open message holds at that moment counts as heard, and
  what arrives after it is spoken (a sentence cut in half by the join is spoken
  from its second half). The aria's speech outlives its last listener by 15 s: a
  page that reloads within that time joins the same reply, gets its own
  `audio.start` at the current position and hears nothing again, and the reply is
  still stored whole under its key. After that, a returning page starts a fresh
  follow, spoken from the join point as above. A turn that starts after the
  follow is spoken whole. After a
  reconnect the stream re-reads the running turn and the gateway speaks what it
  gained while offline, once; a turn that ended while offline is spoken from where
  it had got to.
- `{type:"audio.start", turn, key, partial?, format:"pcm", rate:24000, bits:16, channels:1, node, chars, cursor}`;
  `partial:true` when the follow joined the turn after it had begun.
- `{type:"audio.chunk", turn, node, chars, cursor, offset, bytes}` followed at once
  by one binary frame of `bytes` PCM (s16le, even length). The tags are native
  coordinates: `turn` is the turn id, `node` the ordinal of the prose node
  (`from + i` in the UI IR) and `chars` the number of UTF-16 units of that node's
  `markdown` the speech service had been fed when this audio arrived; `cursor` is
  the stream's cursor (the highest sealed turn, `Client.Cursor`) at that moment. The
  audio is at or after that point in the text, never before. `offset` is the byte
  position in this audio of the turn (it starts at 0 on every audio.start); place and
  deduplicate audio by `node` and `chars`, not by `offset`. A listener that joins
  while a reply plays gets its own `audio.start` before its first chunk; `audio.end`
  and `audio.cancel` after audio started go only to listeners that got a start.
- `{type:"audio.end", turn, key, partial?, audio_id?}` after the last chunk. `key` is
  always present: the A9 key `<store>/<aria>:<turn>/out`. A whole turn is stored
  under it and replayable at `/audio/key/<key>`, with `audio_id` when the speech
  service reports one. A `partial` turn (joined after it began) is not stored: its
  key answers 404 until something speaks the whole turn; ask with `say`.
- `{type:"audio.cancel", turn, key, why}`; `why` is `new-turn`, `interrupt` or
  `client`. No `audio.end` follows.
- `{type:"audio.end", turn, key?, cut:true, ...}` when a say passed its character
  cap: the gateway stopped at the last sentence end before it, spoke "The rest is
  on screen.", and sent nothing after the cut to speech.
- `{type:"error", turn?, code, text}`: `code` is `speech` (that turn's audio is over),
  `budget` (this socket's or the gateway's daily character budget is spent; nothing
  more is synthesized for it),
  or on attach `aria_gone`, `denied`, `unavailable`, or `store` for a store this
  gateway does not serve, after which the socket closes.

Client to server:

- `{type:"cancel"}` stops the aria's pending speech for everyone, and this socket's
  running say.
- `{type:"say", turn:N}` (N a positive integer) speaks a finished turn again, to
  this socket only. The gateway reads the turn from the upstream, speaks the same prose
  nodes the live path does (same voice, filtering and chunking) and stores it under
  the live key `<store>/<aria>:<N>/out`, so `/audio/key/<key>` replays it afterwards.
  The asker gets `audio.start` (with `say:true`), `audio.chunk` and binary PCM, then
  `audio.end`; other sockets on the aria hear nothing. If speech already holds
  audio under the key the gateway does not synthesize and answers
  `{type:"audio.stored", turn, key}`: fetch `/audio/key/<key>`. One say at a time
  per socket. A live turn starting does not cancel a say; `cancel` or closing the
  socket does (`{type:"audio.cancel", turn, key, why:"client", ...}` goes to the
  asker on `cancel`). Refusals are `{type:"error", turn, code, text}` with `turn`
  echoing the request: `bad-turn` (not a positive integer, or no such turn),
  `open` (still running: live audio covers it), `silent` (no output prose), `busy`
  (a say is already running on this socket), `speech` (synthesis failed), `upstream`
  (the turn could not be read).
- On a `?follow=say` socket, `say` on a running turn speaks what the turn holds and
  then follows it live, sentence by sentence, until it seals (`audio.end`), is
  interrupted (`audio.cancel why:"interrupt"`) or a newer turn opens (it ends).
  `audio.start` then carries `live:true` and no `key`: a live say is not stored
  under the turn's key. Each run of prose gets its own speech session: a non-prose
  node (a tool call) or `--say-run-idle-ms` without new prose ends the run, and the
  next prose opens the next one, so a long tool run never holds a speech session
  open. The client still sees one `audio.start`, contiguous offsets and one
  `audio.end`. A running turn that ends without prose answers `silent`.

Limits on every say and the live follow, counted as characters written to speech:
`--say-max-chars` per say (default 3000; past it the cut above),
`--say-session-chars` per `/audio` socket (default 50000) and `--say-daily-chars`
per gateway per day (default 200000), counted as `tts-chars` in the gateway's daily
counters (persisted under `$STATE_DIRECTORY` when systemd sets one). Past a budget
the say or turn ends with `error budget`. A say on a plain socket goes through the
same path and the same caps.

Prose is fed to speech from the first sentence (a terminator followed by space, a
newline, or 160 characters), not when a node closes. Thinking, tools, steering
(role `input`) and the question are never spoken. A turn's end comes from the
daemon's `turn.done`: `interrupted` cancels the audio (`why: "interrupt"`), any
other end finishes it. Markdown stripping is the speech service's.

## Reading a tapped input message

Both default-follow and `follow=say` authenticated `/audio/<aria>` sockets
advertise `input:true` in their `ready` frame. Absent means false. A client MUST
NOT enable input actions or send an input selector until it has seen `input:true`
on that connection. Queued input selectors wait for negotiation on reconnect,
never fall back to a reply say, and remain disabled on old/rolled-back gateways.
Reply actions are unchanged.

On that socket send `{type:"say",turn:T,source:"input",from:0,part:P}`.
There is no text field.
`part` is the original `inquiry_segments` ordinal; when that list is absent or
empty, `inquiry` is part 0. The gateway reads the turn head under the attended
aria's existing authorization, validates the selector, and speaks only that
input text, never the reply. Input is finite even if the reply is still running.
The native inquiry anchor is `from:0`; other values are refused, not interpreted
as output nodes. Missing/empty parts, unknown sources, extra fields (including
text), invalid ordinals and orphan selector fields produce `bad-selector`.

Every input start/chunk/end/stored/cancel/error frame carries
`{turn:T,source:"input",from:0,part:P}`. Format, PCM chunk framing, voice,
filtering and all character budgets are unchanged. Input node is 0, not an
output highlight. Reply requests and frame identities remain unchanged.

Input cache keys are `<store>/<aria>:<turn>/input-0-<part>/out`, distinct from
reply `/out` and STT `/in`. They are replayable through the existing
`/audio/key/<key>` route. The gateway translates them to domain-separated SHA256
speech aliases in the speech service's existing grammar; no speech upgrade is
needed. Validation/read happens before stored lookup. A repeated input request
can return `audio.stored` but never a reply or sibling part's cache.

Feed and player identity must include aria, turn, source, from and part (source
is output by default). On a dedicated socket `{type:"cancel"}` still works. On
a shared socket send `{type:"cancel",turn:T,source:"input",from:0,part:P}` to
cancel only that pending/running job. A stale cancellation cannot stop a later
part or reply. Closing the socket cancels its own job. Reply cancellation can
also specify its turn alone.

## Log

Each `/audio` connection writes to stderr (the journal), never a token or query
string: `audio: connect aria= user=` (and `store=` when the client named one, `follow=say` on
a say-only socket); `aria=` is the first 8 hex of the aria id, and no line carries
the full id or the turn key
(daemon text quoted in a line has every 32-hex id cut to its first 8),
`audio: dialing the upstream`, `audio: follow ready` or `audio: follow failed code=
text=` with the refusal verbatim, `turn seen`, `tts open`, `tts done` / `tts error`
/ `turn cancelled` with chunk and byte counts (a say logs `say seen`, `say aria= turn=
chunks= bytes=`, `say stored`, `say refused ... code=`, `say failed code=speech`; a
follow=say say logs `say seen ... live`, `tts open ... run=`, `say cut`, `say done
runs= chars= bytes=`, `say cancelled why=` and `say failed code=`), and `audio: closed code= reason=
json= binary=` with the frame counts sent.

Each `/rpc` socket logs one line per call it passes to the upstream, `upstream: call
method= aria= session=`, with no params; the upstream's pushes (`figaro.aria`,
`form.delta`, `turn.done`) are not logged. Each HTTP request behind the gate logs
`http <method> <path> <status> <ms> ms session=`.

## Metrics

With `--otlp-endpoint URL` the gateway also posts metrics to `URL/v1/metrics` every
10 s (OTLP/HTTP JSON, delta temporality): durations in ms as
histograms with bounds 5 to 30000, counts as monotonic sums, attributes only
`figchat.session`, `figaro.aria`, `kind`, `outcome`.

- `figchat.gateway.upstream.dial_ms` (kind page, audio, handover; outcome)
- `figchat.gateway.upstream.first_frame_ms`: page socket open to its first frame
- `figchat.gateway.turn.first_token_ms`: a page's qua to the first frame carrying
  output for that aria
- `figchat.gateway.handover_ms` (kind between_turns, deadline, lapse_notice)
- `figchat.gateway.audio.first_byte_ms`: turn seen to its first PCM
- `figchat.gateway.reconnects` (kind page, audio): a session's socket opened again
- `figchat.gateway.errors` (kind upstream_closed, refused, speech, handover)

## Faults (test mode)

`--fault-socket PATH` turns on test mode: the gateway takes fault ops as one JSON
object per line on PATH (mode 0600) and answers each with one line. It refuses to
start unless it listens on loopback `--port` with loopback peers only, so the
production shape (a unix socket behind the edge) cannot be put in test mode, and
it logs `faults armed on PATH: this gateway is in test mode`. Without the flag
nothing is wrapped.

- `{"op":"upstream.lapse","notice":true}`: end the live upstream legs now (with `endpoint.lapsed`
  first when `notice`), as the daemon does at bearer expiry; `leg`, `ms` (after).
- `{"op":"upstream.bearer","ms":3000}`: every new upstream leg lapses ms after it opens and
  the gateway is told so, so handovers come every ms; `"ms":null` ends it.
- `{"op":"upstream.drop"|"upstream.delay", ...}` and `{"op":"page.drop"|"page.delay", ...}`:
  frames from the upstream, or to the page, matching `method` (or audio `type`),
  `reply` ("page", "gateway" or an id), `leg` ("first"/"later"), `notify`; delay
  takes `ms`.
- `{"op":"upstream.stall","ms":M}`: the next upstream dials wait M ms.
- `{"op":"page.close","code":1011}`: close page sockets (1006 terminates).
- `{"op":"speech.stall","ms":M}`, `{"op":"speech.fail"}`: hold or fail the next
  speech calls (TTS, dictation, streaming dictation).
- `{"op":"clear"}`, `{"op":"state"}`.

Every op takes `session` (a figchat session id) or `audio` (true for the audio
follow) to scope it, and `count` to end it after that many hits (default: until
`clear`).

`npm run test:load` in packages/bridge runs a load test through `/rpc` against a
fake upstream (LOAD_FIGAROS, LOAD_TURNS, LOAD_DELTAS, LOAD_PAGES; LOAD_DEFLATE=0 for plain sockets).

## Upstream handover

The daemon closes a connection when the bearer it was admitted with expires
("the bearer expired: reconnect with a fresh token"). With a minted bearer
(`--token-url`) the gateway hides that from the page and from the audio follow:
each upstream leg knows its bearer's expiry, and before it the gateway opens a new leg
with a bearer that outlasts it, follows on it every aria and form the old leg
followed (and every aria a `figaro.qua` followed), then switches.

- When: from expiry minus a quarter of the bearer's life (2 s to 60 s) it waits for
  a quiet moment (no open turn, no request waiting, no frame for 500 ms) and moves
  between turns; at expiry minus 8 percent (1 s to 10 s) it moves anyway, mid-turn.
  A lapse notice it did not expect moves at once and is never passed on: `endpoint.lapsed`, or
  `door.lapsed`, which the 0.104 line sends a leg whose page said hello 1 (dropped with protocol 1).
- What it follows again: one entry per form, keyed by the `figaro_id` the daemon's follow reply names, so an
  unfollow by the id, by the name or by a prefix (the unfollow reply names the form too) clears it. The follow is
  replayed as the page asked it: a follow by name is replayed by name, so the new leg resolves the name again.
  If the name has moved to another form since, the new leg follows that form for both entries; the page has to
  unfollow the one it no longer wants, as figaro-forms does when a bound name moves.
- Nothing lost or doubled: from the moment it follows on the new leg until the
  switch, both legs deliver; the page gets the old leg's frames and the new leg's
  are held. It switches once the old leg has delivered the new leg's first frame
  (or 200 ms pass with none, 2 s at most), so nothing fanned out before the new
  follow is still in flight on the old leg. The new leg's frames, held and later,
  are then matched in order against what the old leg delivered (the daemon sends
  every follower the same bytes; every position a frame could anchor at is kept
  until later frames rule it out), and only the rest are passed on.
- A follow, unfollow or qua answered on one leg while another exists is repeated
  on the other, so a request in flight across the switch leaves both legs agreeing.
- Requests already sent on the old leg are answered from it; the old leg closes
  once they are and the overlap is matched (2 s at most when no frame comes). If
  it closes first, each unanswered request gets a JSON-RPC error, never silence.
  The gateway's own requests use negative integer ids (figaro's daemon takes
  integer ids only and drops a connection that sends any other), so a page request
  with a negative id is refused.
- Logged: `upstream handover done (between turns|deadline|lapse notice): N follows
  moved in M ms`, `upstream handover skipped`, `abandoned` or `failed` with why. If no
  bearer outlasting the current one can be had, or the new leg fails, the old
  leg's close reaches the page as before.

A static `--upstream-token-file` bearer cannot be renewed, so there is no handover.

## Compression and the session meter

`/rpc` and `/audio` offer permessage-deflate (level 6, context takeover, messages
under 128 bytes sent plain); audio PCM goes out uncompressed. A client that does not
offer it is served plain; `--no-deflate` stops offering it. Measured, a
turn stream deflates about 12x with context takeover (form.delta repeats itself),
a first paint 4 to 5x.

Each `/rpc` socket logs on close `upstream: session closed frames_out= bytes_out=
wire_out= frames_in= bytes_in= wire_in= deflate= session=` (bytes are JSON payload,
wire is what the socket carried) and, when tracing, ends an `upstream session` span with
the same numbers as `upstream.*` attributes.

## Origin on writes

Any request behind the gate other than GET or HEAD (`POST /attach`, `POST /stt`,
`POST /stt/key/...`) with an `Origin` that is not this host or a `--origin` is
answered `403` and logged `403 foreign origin`, before it is read. A request with
no `Origin` (a script on the host) passes, as upgrades do.

## POST /attach

Body is one file, any `Content-Type`; `X-Attach-Name` (URL-encoded, cut to 120
characters) names it for the reply and is required (`400` without it), so a
cross-site form cannot post one. At most 10 MiB; two uploads are worked at once
(`503` beyond). The type is read from the bytes:

- png, jpeg, gif, webp, heic: decoded by ImageMagick from the sniffed format only, under
  its own policy, written fresh for each run and refused if it cannot be (only those
  coders; no delegates, filters or @-paths; 16K pixels a
  side, 128 MP, 256 MiB, 15 s),
  turned upright, scaled to a long edge of 1568 px, stripped of metadata (EXIF,
  GPS), and kept as png (png in) or jpeg; over 5 MB after that is scaled again or
  refused.
- pdf: `pdftotext -layout`. A pdf with no text layer (a scan) has its first 4 pages
  drawn as jpeg images (`pdftoppm -scale-to 1568`, so a huge page stays small) instead;
  it never goes out as empty text.

Answers `200 {id, kind, name, bytes, images, pages?, text?}`, or `400` (empty),
`405`, `413` (over 10 MiB, declared or read), `415` (not one of those types), `422`
(unreadable), `429` (16 waiting, or 64 MiB held), `503`. An id is 128 random bits,
held 15 minutes, and spent by the first `figaro.qua` that names it.

`figaro.qua` may carry `attachments: [id, ...]` (1 to 8) with non-empty `text`. The
gateway replaces them before the upstream: images (and a scan's pages) join `images`,
at most 4 with any the page sent; each pdf's text is appended to `text` as a fenced
block headed by its name and page count. An unknown, spent, expired or repeated id,
or too many images, refuses the call naming why, and nothing is spent. The ids are
capabilities, not tied to the session id (which stays correlation only). The log
says `attach kind= bytes= images= pages= text= session=` and `attachments=N` on the
qua line, never a name or content. `--no-attach` turns it off.

## GET /picture

`GET /picture/<aria>/<lt>/<n>?call=<tool call id>&size=<px>` answers one picture that a
message of a figaro holds. `lt` is the message: the first of a turn's `lts` for a
picture sent with the inquiry (a scan's pages too), the last of a tool node's `lts` for
one a tool read. `n` counts from 0 the pictures of that message that belong to no tool
call, or with `call` those of that call.

The gateway asks `figaro.ir` for that one entry on the asker's own upstream identity, so
the daemon's read rules hold; `/rpc` still refuses `figaro.ir`. No part of the address is
ever a path. The type is read from the bytes, and only png, jpeg, gif and webp are sent,
with `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and a private
cache for good. The log and the spans name the route alone.

`size` (16 to 1568) shrinks to that long edge as webp, upright and stripped, a moving gif
to its first frame; one already that small goes as it is. The width and height are read
from the head of the file first: over 8192 a side or 32 million pixels it is never
decoded. ImageMagick runs under the policy of `POST /attach`.

`400` a bad `size`, `404` no such message or picture, or a refusal of the daemon (the two
answer the same), `405`, `413` over 10 MiB or too many pixels, `422` unreadable, `502` the
daemon cannot be reached, `503` three at work and 64 waiting.

## Traces

With `--otlp-endpoint URL` the gateway makes spans and posts them as OTLP/HTTP JSON
to `URL/v1/traces` every 5 s or 256 spans, one batch at a time (a full queue of
4096, the batch in flight included, drops spans; a post the collector has not
answered within 10 s, or a failed one, drops its batch and is logged at most once
a minute; shutdown waits at most 3 s for the last flush). Without it the
gateway makes none, and passes a page's valid `traceparent` through untouched.

- `upstream <method>`: each client call with an id, from forward to the upstream's answer,
  under the `traceparent` a `figaro.qua` carried. The qua goes on carrying the
  gateway span's `traceparent`, so figaro's turn hangs under it.
- `http <method> <route>`: each HTTP request behind the gate, under the request's
  `traceparent` header; a malformed one is dropped. Speech calls made for it
  (`/stt`, `/stt/<id>`, `/audio/keys`, the replay) carry this span's `traceparent`.
- `tts` (and `say`): a spoken turn from tts open to done, cancel or error, under the
  last traced `figaro.qua` on that aria in the past 120 s; the `/tts` dial carries
  its `traceparent`.
- `/stt/stream` passes a valid `traceparent` header of the upgrade on to speech.

Attributes are `rpc.method`, `figaro.aria`, `figchat.session`, `tts.turn`,
`tts.bytes`, `http.request.method` and `http.response.status_code`; never params,
text or credentials. Errors are the span status, redacted.

## Session ids

A figaro web page mints one id per load and sends it as `X-Figchat-Session` on
every request; a WebSocket upgrade, which a browser cannot give headers, may carry
it as `?session=` instead (the header wins, and a query is read only on an
upgrade). An id is `[A-Za-z0-9_-]{8,64}`; anything else, or none, is `-`.

The id is correlation only: never identity, never authorization. It decides
nothing; a request with a bad or missing id is served exactly as one with a good
id. It rides:

- every gateway log line about that request or socket (`session=`);
- the upstream dial of that `/rpc` socket, as `X-Figchat-Session` (figaro ignores it
  today); the shared audio follow dials without one;
- every speech call: `POST /stt`, `POST /stt/<id>`, `POST /audio/keys` and the
  `/audio/key/` replay carry the asker's id, and so does the `/stt/stream` dial (as a header, never in its query). A `/tts` session is shared by every
  socket listening to the aria, so its header, and each audio line about that
  turn, carry the listening sessions comma-joined, deduped, in the order they
  joined, at most 8 (a say carries only the asker's).

## Sample unit

```
[Unit]
Description=figaro gateway
After=network-online.target figchat-speech.service

[Service]
ExecStart=figaro-gateway \
  --upstream-url wss://figaro.example.net/endpoint \
  --speech-socket /run/figchat/speech.sock \
  --store home \
  --listen-socket /run/figaro-gateway/gateway.sock \
  --admin alice
LoadCredential=upstream-token:/run/secrets/figaro-gateway-upstream-token
LoadCredential=edge:/run/secrets/figaro-gateway-edge
DynamicUser=yes
Group=figchat
UMask=0007
RuntimeDirectory=figaro-gateway
RuntimeDirectoryPreserve=yes
Restart=on-failure
```

The upstream bearer is read from `$CREDENTIALS_DIRECTORY/upstream-token`, the edge secret from
`$CREDENTIALS_DIRECTORY/edge`.

## Naming the user to the daemon

With `--remote-user` each upstream dial carries `Remote-User: <the signed-in name>` and no credential, for a
daemon with `[endpoint.web] authn = "upstream"`. The gateway's own dials (audio, the hands-free decision) name
`--admin`. Each `figaro.qua` goes out with `x-caller: {"label": <name>}`, written by the gateway, never taken from
the page, so that the message shows who sent it. The daemon ends such a connection after an hour
(`[endpoint] edge_follow_max_age`) and says so just before; the gateway opens the next leg then, as in the
handover above, and the page's socket stays open. It excludes `--on-behalf-of` and `--token-url`.

## Minting the upstream bearer

A static bearer expires with its token. For an OAuth client (a
`client_credentials` grant) the gateway mints and refreshes its own:

```
figaro-gateway ... \
  --token-url https://login.example.net/token \
  --client-id figaro-gateway \
  --client-secret-file $CREDENTIALS_DIRECTORY/client-secret \
  --audience https://fig.example.net
```

It posts `grant_type=client_credentials` and the `audience`, with the client as
HTTP basic auth (`client_secret_basic`), at start (a failure there stops the
gateway) and again at 80% of `expires_in`. A failed refresh is logged (status
only, never the secret) and retried with backoff, 1 s doubling to 60 s, while the
old token is kept until it expires; a dial after that mints on demand. An upstream
that refuses the upgrade with 401 makes the gateway mint a new token and redial
once. The secret file is read at each mint, so a rotated credential is picked up.
`--token-url` and `--upstream-token-file` are alternatives; the static bearer stays.

## Acting for the signed-in user

With `--on-behalf-of`, each upstream dial (for `/rpc` clients and for the audio
follow) also sends `X-Figaro-On-Behalf-Of: <Remote-User>`. A daemon that lists the
gateway under `[[authz.delegation]]` then seats the connection as that user: the
user's seat and grants, the user as the sender of messages, with the service's verbs
as a ceiling. A daemon that does not list it answers 403. Without the flag the
gateway acts as its own service principal.
 The audio follow dials the upstream as the admin;
`/rpc` clients dial it as their own `Remote-User`, passed to the `upstream` option
(where an on-behalf-of rule would attach).
