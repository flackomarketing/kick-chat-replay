#!/usr/bin/env node
'use strict';

/*
 * kick-chat-replay
 * Log and export live Kick.com chat to NDJSON/CSV from the command line.
 *
 * Kick chat is delivered over a public Pusher websocket. The websocket itself
 * is open (it is Pusher infrastructure, not kick.com), but resolving a channel
 * slug to its chatroom ID requires kick.com's API, which sits behind
 * Cloudflare bot protection and rejects most non-browser HTTP clients.
 * We try the lookup anyway (it works from some networks), and offer
 * --chatroom-id as a reliable bypass. See the README for details.
 */

const WebSocket = require('ws');
const pkg = require('../package.json');

// Kick's public Pusher app key + cluster. These are shipped to every browser
// that loads kick.com; they are not secrets. Verified working 2026-07.
const PUSHER_KEY = '32cbd69e4b950bf97679';
const PUSHER_URL =
  `wss://ws-us2.pusher.com/app/${PUSHER_KEY}?protocol=7&client=js&version=8.4.0-rc2&flash=false`;

const USAGE = `Usage: kick-chat-replay <channel> [options]
       kick-chat-replay --chatroom-id <id> [options]

Stream a live Kick.com channel's chat to stdout.

Output modes (default: NDJSON, one JSON object per message):
  --csv                 CSV output (timestamp,username,message)
  --stats               per-time-bucket message counts instead of messages
  --bucket <seconds>    stats bucket size in seconds (default: 10)

Options:
  --chatroom-id <id>    connect directly with a known chatroom ID,
                        skipping the kick.com API lookup (see README --
                        the lookup is often blocked by Cloudflare)
  --duration <seconds>  stop after N seconds (default: run until Ctrl-C)
  -q, --quiet           suppress status lines on stderr
  -h, --help            show this help
  -V, --version         show version

Examples:
  kick-chat-replay xqc                          # NDJSON stream
  kick-chat-replay xqc --csv > chat.csv         # CSV capture
  kick-chat-replay xqc --stats --bucket 30      # 30s activity buckets
  kick-chat-replay --chatroom-id 668 --csv      # bypass the API lookup
`;

// ---------------------------------------------------------------------------
// argv parsing (tiny, no deps)
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    channel: null,
    chatroomId: null,
    csv: false,
    stats: false,
    bucket: 10,
    duration: null,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '-h': case '--help':
        process.stdout.write(USAGE);
        process.exit(0);
        break;
      case '-V': case '--version':
        process.stdout.write(pkg.version + '\n');
        process.exit(0);
        break;
      case '--csv': opts.csv = true; break;
      case '--stats': opts.stats = true; break;
      case '-q': case '--quiet': opts.quiet = true; break;
      case '--chatroom-id':
        opts.chatroomId = parseInt(argv[++i], 10);
        if (!Number.isFinite(opts.chatroomId)) die('--chatroom-id needs a numeric ID');
        break;
      case '--bucket':
        opts.bucket = parseInt(argv[++i], 10);
        if (!Number.isFinite(opts.bucket) || opts.bucket < 1) die('--bucket needs a positive number of seconds');
        break;
      case '--duration':
        opts.duration = parseInt(argv[++i], 10);
        if (!Number.isFinite(opts.duration) || opts.duration < 1) die('--duration needs a positive number of seconds');
        break;
      default:
        if (a.startsWith('-')) die(`unknown option: ${a}\n\n${USAGE}`);
        if (opts.channel) die('only one channel at a time');
        opts.channel = a.toLowerCase();
    }
  }
  if (!opts.channel && !opts.chatroomId) die(USAGE);
  if (opts.csv && opts.stats) die('--csv and --stats are mutually exclusive');
  return opts;
}

function die(msg) {
  process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// channel slug -> chatroom ID lookup
// ---------------------------------------------------------------------------

// Browser-like headers. This is not deception for its own sake: kick.com
// serves this exact endpoint to every visitor's browser; we simply look like
// one. Cloudflare may still reject us based on TLS fingerprint -- in that
// case we print instructions instead of failing silently.
const LOOKUP_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function lookupChatroomId(slug, log) {
  const urls = [
    `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`,
    `https://kick.com/api/v1/channels/${encodeURIComponent(slug)}`,
  ];
  let lastStatus = null;
  for (const url of urls) {
    let res;
    try {
      res = await fetch(url, { headers: LOOKUP_HEADERS });
    } catch (err) {
      die(`network error talking to kick.com: ${err.message}`);
    }
    if (res.status === 404) die(`channel not found: ${slug}`);
    if (res.ok) {
      const body = await res.json();
      if (!body.chatroom || !body.chatroom.id) die(`unexpected API response shape from ${url}`);
      if (body.livestream) {
        log(`channel "${slug}" is LIVE (${body.livestream.viewer_count} viewers)`);
      } else {
        log(`channel "${slug}" is currently offline -- connecting anyway (messages will appear if chat is active)`);
      }
      return body.chatroom.id;
    }
    lastStatus = res.status;
  }
  die(
    `kick.com API lookup failed (HTTP ${lastStatus}).\n` +
    `\n` +
    `This is almost certainly Cloudflare bot protection, which blocks most\n` +
    `non-browser HTTP clients regardless of headers. The chat websocket itself\n` +
    `is NOT blocked -- you just need the channel's chatroom ID.\n` +
    `\n` +
    `To get it: open https://kick.com/${slug} in a browser, then run this in\n` +
    `the devtools console:\n` +
    `\n` +
    `  fetch('/api/v2/channels/${slug}').then(r => r.json()).then(d => console.log(d.chatroom.id))\n` +
    `\n` +
    `Then re-run with:\n` +
    `\n` +
    `  kick-chat-replay --chatroom-id <that number>\n`
  );
}

// ---------------------------------------------------------------------------
// output writers
// ---------------------------------------------------------------------------

function csvEscape(s) {
  // Quote if the field contains a comma, quote, or newline (RFC 4180).
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function makeWriter(opts) {
  if (opts.stats) return makeStatsWriter(opts);
  if (opts.csv) {
    process.stdout.write('timestamp,username,message\n');
    return {
      message(m) {
        process.stdout.write(
          `${csvEscape(m.timestamp)},${csvEscape(m.username)},${csvEscape(m.message)}\n`
        );
      },
      flush() {},
    };
  }
  // default: NDJSON
  return {
    message(m) {
      process.stdout.write(JSON.stringify(m) + '\n');
    },
    flush() {},
  };
}

// Stats mode: count messages per wall-clock bucket of N seconds and print one
// table row per completed bucket (including zero-count buckets, so quiet
// stretches are visible). This is plain message counting -- nothing else.
function makeStatsWriter(opts) {
  const bucketMs = opts.bucket * 1000;
  const bucketOf = (t) => Math.floor(t / bucketMs) * bucketMs;
  let current = bucketOf(Date.now());
  let count = 0;
  const BAR_MAX = 60;

  process.stdout.write('bucket_start\tmessages\n');

  function row(start, n) {
    const iso = new Date(start).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const bar = '#'.repeat(Math.min(n, BAR_MAX)) + (n > BAR_MAX ? '+' : '');
    process.stdout.write(`${iso}\t${n}\t${bar}\n`);
  }

  // Emit every completed bucket up to (not including) the bucket containing `now`.
  function advanceTo(now) {
    const target = bucketOf(now);
    while (current < target) {
      row(current, count);
      count = 0;
      current += bucketMs;
    }
  }

  // A timer keeps buckets flowing even when chat goes silent.
  const timer = setInterval(() => advanceTo(Date.now()), 500);
  timer.unref();

  return {
    message() {
      advanceTo(Date.now());
      count++;
    },
    flush() {
      clearInterval(timer);
      row(current, count); // partial final bucket
    },
  };
}

// ---------------------------------------------------------------------------
// Pusher websocket client
// ---------------------------------------------------------------------------

function connect(chatroomId, writer, log) {
  let ws = null;
  let closedByUs = false;
  let retryDelay = 1000;
  let pingTimer = null;
  let lastTraffic = Date.now();

  function open() {
    ws = new WebSocket(PUSHER_URL);

    ws.on('open', () => {
      lastTraffic = Date.now();
      // Public chat channels need no auth signature -- empty auth is accepted.
      ws.send(JSON.stringify({
        event: 'pusher:subscribe',
        data: { auth: '', channel: `chatrooms.${chatroomId}.v2` },
      }));
    });

    ws.on('message', (raw) => {
      lastTraffic = Date.now();
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }

      switch (frame.event) {
        case 'pusher:connection_established':
          retryDelay = 1000; // successful connect resets backoff
          log(`connected to chatroom ${chatroomId}`);
          break;
        case 'pusher:ping':
          ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
          break;
        case 'pusher:error':
          log(`pusher error: ${JSON.stringify(frame.data)}`);
          break;
        case 'App\\Events\\ChatMessageEvent': {
          // frame.data is a JSON *string* per Pusher convention.
          let ev;
          try { ev = JSON.parse(frame.data); } catch { return; }
          writer.message({
            timestamp: ev.created_at || new Date().toISOString(),
            username: (ev.sender && ev.sender.username) || '',
            message: ev.content || '',
          });
          break;
        }
        // Other chatroom events (subscriptions, deletions, pins, ...) are
        // intentionally ignored: this tool logs chat messages, nothing else.
      }
    });

    ws.on('close', () => {
      if (closedByUs) return;
      log(`websocket closed -- reconnecting in ${retryDelay / 1000}s`);
      setTimeout(open, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30000);
    });

    ws.on('error', (err) => {
      log(`websocket error: ${err.message}`);
      // 'close' fires after 'error'; reconnect happens there.
    });
  }

  // Pusher's activity timeout is 120s. Ping at 60s idle; if nothing at all
  // for 150s the connection is presumed dead and torn down for a reconnect.
  pingTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const idle = Date.now() - lastTraffic;
    if (idle > 150000) {
      log('connection stale -- forcing reconnect');
      ws.terminate();
    } else if (idle > 60000) {
      ws.send(JSON.stringify({ event: 'pusher:ping', data: {} }));
    }
  }, 15000);
  pingTimer.unref();

  open();

  return function shutdown() {
    closedByUs = true;
    clearInterval(pingTimer);
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const log = opts.quiet ? () => {} : (m) => process.stderr.write(`[kick-chat-replay] ${m}\n`);

  // Piping into `head` etc. closes stdout; exit quietly instead of crashing.
  process.stdout.on('error', (err) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });

  const chatroomId = opts.chatroomId || (await lookupChatroomId(opts.channel, log));
  const writer = makeWriter(opts);
  const shutdown = connect(chatroomId, writer, log);

  let exiting = false;
  function finish(code) {
    if (exiting) return;
    exiting = true;
    shutdown();
    writer.flush();
    process.exit(code);
  }

  process.on('SIGINT', () => finish(0));
  process.on('SIGTERM', () => finish(0));
  if (opts.duration) setTimeout(() => finish(0), opts.duration * 1000);
}

main().catch((err) => die(err.stack || String(err)));
