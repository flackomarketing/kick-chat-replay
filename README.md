# kick-chat-replay

Log and export live [Kick.com](https://kick.com) chat to NDJSON or CSV from the command line.

Kick chat is delivered over a public Pusher websocket. This tool connects to a channel's chatroom, and writes every chat message to stdout as it arrives — one JSON object per line (NDJSON) by default, CSV with `--csv`, or per-time-bucket message counts with `--stats`. Captured logs can be grepped, piped into `jq`, loaded into a spreadsheet, or replayed against a recording later.

It logs three fields per message: `timestamp`, `username`, `message`. That's all it does.

## Install

Requires Node.js 18+.

```
git clone https://github.com/flackomarketing/kick-chat-replay.git
cd kick-chat-replay
npm install
node bin/kick-chat-replay.js --help
```

Or link it onto your PATH:

```
npm link
kick-chat-replay --help
```

## Usage

```
kick-chat-replay <channel> [options]
kick-chat-replay --chatroom-id <id> [options]

Output modes (default: NDJSON, one JSON object per message):
  --csv                 CSV output (timestamp,username,message)
  --stats               per-time-bucket message counts instead of messages
  --bucket <seconds>    stats bucket size in seconds (default: 10)

Options:
  --chatroom-id <id>    connect directly with a known chatroom ID,
                        skipping the kick.com API lookup
  --duration <seconds>  stop after N seconds (default: run until Ctrl-C)
  -q, --quiet           suppress status lines on stderr
  -h, --help            show this help
  -V, --version         show version
```

Status lines go to stderr, data goes to stdout, so redirection stays clean.

### NDJSON (default)

```
$ kick-chat-replay --chatroom-id 1220770 --duration 45 > chat.ndjson
[kick-chat-replay] connected to chatroom 1220770
```

Real output from a 45-second capture of a live channel (~40k viewers):

```json
{"timestamp":"2026-07-19T18:33:55+00:00","username":"iuykl2","message":"Delay your stream for 30 seconds"}
{"timestamp":"2026-07-19T18:33:56+00:00","username":"SammyM28","message":"[emote:1579050:emojiLaughing]"}
{"timestamp":"2026-07-19T18:33:56+00:00","username":"nebulahuh","message":"is Brandon there"}
{"timestamp":"2026-07-19T18:33:57+00:00","username":"MadManReacts","message":"no"}
```

That run captured 158 messages in 45 seconds. Emotes arrive as Kick's raw placeholder syntax (`[emote:<id>:<name>]`) and are passed through untouched.

### CSV

```
$ kick-chat-replay --chatroom-id 1220770 --csv --duration 20 > chat.csv
```

```csv
timestamp,username,message
2026-07-19T18:34:48+00:00,XQZCx,he just get shit banned because he bigger lol
2026-07-19T18:34:48+00:00,Cruz_ripple,w chat
2026-07-19T18:34:50+00:00,Sound_4,im lazy [emote:37226:KEKW]
```

Fields containing commas, quotes, or newlines are quoted per RFC 4180.

### Stats (message counts per time bucket)

Counts messages per N-second wall-clock bucket. Useful for spotting where chat got busy during a capture — e.g. to find the noisy stretches of a long recording.

```
$ kick-chat-replay --chatroom-id 1220770 --stats --bucket 10 --duration 60
```

Real output from a live run:

```
bucket_start	messages
2026-07-19T18:35:10Z	21	#####################
2026-07-19T18:35:20Z	22	######################
2026-07-19T18:35:30Z	15	###############
2026-07-19T18:35:40Z	26	##########################
2026-07-19T18:35:50Z	22	######################
2026-07-19T18:36:00Z	28	############################
```

Zero-count buckets are printed too, so quiet stretches stay visible. The first and last buckets may be partial. This mode is plain message counting — nothing else is measured.

### Piping

```
# usernames of the most active chatters in a capture
jq -r .username chat.ndjson | sort | uniq -c | sort -rn | head

# watch live, messages only
kick-chat-replay --chatroom-id 668 -q | jq -r '"\(.username): \(.message)"'
```

## The Cloudflare problem (read this if `<channel>` lookup fails)

Two different pieces of infrastructure are involved:

1. **The chat websocket** (`ws-us2.pusher.com`) — Pusher's infrastructure, **not blocked**. Connecting and reading chat works reliably with no credentials. The Pusher app key baked into this tool (`32cbd69e4b950bf97679`, cluster `us2`) is the same public key kick.com ships to every browser; it is not a secret.
2. **The channel API** (`kick.com/api/v2/channels/<slug>`) — needed only to turn a channel name into its numeric chatroom ID. This sits behind Cloudflare bot protection, which fingerprints the TLS handshake and blocks most non-browser HTTP clients **regardless of headers**. In our testing, `curl` and Node's `fetch` both got HTTP 403 even with full browser-like headers. The lookup may still succeed from some networks, so the tool always tries it first.

When the lookup is blocked, use `--chatroom-id`. To find a channel's chatroom ID, open `https://kick.com/<channel>` in a browser and run this in the devtools console:

```js
fetch('/api/v2/channels/<channel>').then(r => r.json()).then(d => console.log(d.chatroom.id))
```

Chatroom IDs are stable — look it up once per channel and reuse it.

## Limitations

- **Slug → chatroom-ID lookup is often blocked by Cloudflare** (see above). The websocket itself was never blocked in our testing.
- **Live chat only.** This reads the live websocket feed; Kick does not expose historical chat for VODs, so there is no way to fetch past messages. To have a chat log for a recording, capture it while the stream is live.
- **Chat messages only.** Subscription events, moderation events, pinned messages, and other chatroom events are ignored by design.
- **Timestamps come from Kick's events** (server-side `created_at`, second precision). Messages arriving within the same second share a timestamp.
- **Reconnects can drop messages.** On disconnect the tool reconnects automatically with backoff, but messages sent while disconnected are gone — Pusher has no replay.
- **No rate limits observed** on the websocket side; reading chat is passive. Be sensible: one connection per chatroom.
- Kick can change its Pusher key, event names, or API paths at any time. This worked as of July 2026; if it breaks, open an issue.

## Related

This CLI logs the raw chat that clipping tools score for viral moments. If that's what you're here for:

- **The open Kick clip-yield dataset** (CC BY 4.0) — 51 sessions, 613 clips, ffprobe-measured: https://clipme.com/research
- **Kick clip maker** (turns these chat spikes into captioned clips): https://clipme.com/kick-clip-maker
- **Twitch clipper**: https://clipme.com/twitch-clipper
- **Live clipping** (clips while you're still live): https://clipme.com/live-clipping-tool
- **Opus Clip alternative** (for streams): https://clipme.com/opus-clip-alternative
- **Start free**: https://clipme.com/request · **Pricing**: https://clipme.com/pricing

## License

[MIT](LICENSE)

---

Maintained by the team at [ClipMe](https://clipme.com).
