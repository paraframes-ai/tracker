// Hosted relay (RFC 001 §4, §9).
//
// This replaces the y-websocket-based relay. It is strictly simpler: it holds no
// Yjs document, runs no CRDT logic, and cannot — every content frame is
// ciphertext. Its whole job is to authenticate a connection, route by room id,
// enforce quotas, fan out bytes, and keep the sealed updates it is asked to keep.
//
// Endpoints:
//   GET  /                       health text
//   POST /v1/auth/exchange       { githubToken } -> { token, username }
//   POST /v1/auth/dev            { username }    -> { token, username }   (dev only)
//   WS   /v1/rooms/:owner/:session
//
// Env:
//   PORT, HOST
//   TRACKER_JWT_PRIVATE_KEY   Ed25519 private key PEM (ephemeral if unset)
//   TRACKER_DEV_AUTH=1        enable /v1/auth/dev — never set in production
//   TRACKER_TOKEN_TTL_DAYS    default 30
//   TRACKER_DATA_DIR          where sessions are kept, still encrypted. Falls back
//                             to systemd's STATE_DIRECTORY; with neither, sessions
//                             end when everyone leaves or the relay restarts
//   TRACKER_ROOM_RETENTION_DAYS  forget a session unused this long, default 30

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';

import {
  CLOSE,
  FRAME,
  STORE_OP,
  decodeFrame,
  decodeSealed,
  decodeStore,
  encodeControl,
  encodeFrame,
  isEncrypted,
} from '../protocol.js';
import { LIMITS, RateLimiter, Rooms } from './rooms.js';
import { STORE_LIMITS, SessionStore } from './store.js';
import { loadOrCreateKeyPair, sign, verify } from './jwt.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const DEV_AUTH = process.env.TRACKER_DEV_AUTH === '1';
const TTL_DAYS = Number(process.env.TRACKER_TOKEN_TTL_DAYS || 30);

// A PEM is multi-line, which makes it awkward to carry in a systemd
// EnvironmentFile — so accept a path as well as the key material itself.
function signingKeyPem() {
  const file = process.env.TRACKER_JWT_PRIVATE_KEY_FILE;
  if (file) return fs.readFileSync(file, 'utf8');
  return process.env.TRACKER_JWT_PRIVATE_KEY;
}

// Same public client id the CLI compiles in (device flow has no secret).
const GITHUB_CLIENT_ID = process.env.TRACKER_GITHUB_CLIENT_ID || 'Ov23liRkXOV0SuKwsR5M';

// Which identity providers may mint tokens: 'github', 'forgejo', or 'both'.
//
// 'both' is deliberately not the default. Usernames are the session namespace,
// and two providers can each have a user called `ashwin` — so with both enabled,
// whichever provider is easier to sign up with becomes an impersonation route
// into the other's namespace. Pick one unless you have a reason not to.
const AUTH = (process.env.TRACKER_AUTH || 'github').toLowerCase();
const githubAuthEnabled = AUTH === 'github' || AUTH === 'both';
const forgejoAuthEnabled = AUTH === 'forgejo' || AUTH === 'both';
// Called server-side, so it can talk to Forgejo directly rather than back out
// through the public hostname.
const FORGEJO_API = (process.env.TRACKER_FORGEJO_API || 'http://127.0.0.1:3000').replace(/\/+$/, '');

// Resolve a Forgejo access token to an identity. The token is used once and
// never stored, exactly as with the GitHub path.
async function forgejoIdentity(accessToken) {
  // Personal access tokens use `token <t>`; OAuth2 access tokens use `Bearer <t>`.
  // Trying both lets one endpoint serve the pasted-token path and the browser
  // sign-in path without the client having to say which it has.
  let res = await fetch(`${FORGEJO_API}/api/v1/user`, {
    headers: { Authorization: `token ${accessToken}`, Accept: 'application/json' },
  });
  if (res.status === 401 || res.status === 403) {
    res = await fetch(`${FORGEJO_API}/api/v1/user`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    });
  }
  if (!res.ok) throw new Error(`forgejo rejected the token (${res.status})`);
  const user = await res.json();
  if (!user?.login || !user?.id) throw new Error('forgejo returned no login');
  return { sub: `fj:${user.id}`, username: String(user.login).toLowerCase() };
}

const SERVER_STARTED_AT = Date.now();

// Minimum client version this relay will serve. Two of the worst debugging
// sessions in this project's short life were an old binary against a new relay,
// silently doing something else. Refusing with a specific message costs one
// comparison and saves an hour.
const MIN_CLIENT = process.env.TRACKER_MIN_CLIENT || '0.1.3';
const UPGRADE_URL = process.env.TRACKER_UPGRADE_URL || 'https://live.paraframes.org/dl/';

const parseVersion = (v) => String(v || '').split('.').map((n) => parseInt(n, 10) || 0);
function olderThan(version, minimum) {
  const a = parseVersion(version);
  const b = parseVersion(minimum);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) < (b[i] || 0)) return true;
    if ((a[i] || 0) > (b[i] || 0)) return false;
  }
  return false;
}

// Cloudflare's Browser Cache TTL rewrites our Cache-Control on static assets
// (4 hours by default), so a browser will happily serve a stale bundle after a
// deploy no matter what the origin asked for. Referencing each bundle by a
// content hash makes the URL itself change when the content does, which no
// intermediate cache can get wrong.
const bundleVersions = new Map();
function bundleVersion(name) {
  if (bundleVersions.has(name)) return bundleVersions.get(name);
  let v = 'dev';
  try {
    const buf = fs.readFileSync(new URL(`./${name}`, import.meta.url));
    v = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
  } catch {
    /* asset missing; its own route reports that */
  }
  bundleVersions.set(name, v);
  return v;
}

// HTML must never be cached, or the browser keeps an old page that references an
// old bundle hash and the versioning is pointless.
const htmlHeaders = (extra = {}) => ({
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store, must-revalidate',
  'Referrer-Policy': 'no-referrer',
  ...extra,
});

const withBundleVersions = (html) =>
  html
    .replace(/__GIT_BUNDLE_V__/g, bundleVersion('git.bundle.js'))
    .replace(/__VIEWER_BUNDLE_V__/g, bundleVersion('viewer.bundle.js'));

// Per-IP limits on the HTTP endpoints. Only WebSocket *frames* were limited
// before, which is fine on a private tailnet and not fine once this is reachable
// from the internet: /v1/auth/device/start is unauthenticated and makes an
// outbound request to GitHub on every call, so without this it is an easy way to
// burn the OAuth app's quota.
// Downloads get their own, tighter bucket: the binaries are ~60-95 MB each, so
// the read limit that is fine for JSON would allow a lot of egress.
const HTTP_LIMITS = { authPerMinute: 10, readPerMinute: 120, downloadPerMinute: 20 };
// Directory of release binaries to serve at /dl/, if any.
const DIST_DIR = process.env.TRACKER_DIST_DIR || null;
const httpHits = new Map(); // key -> { count, resetAt }

function clientIp(req) {
  // Behind a Cloudflare tunnel the peer address is always local, so prefer the
  // header Cloudflare sets. Trusted only because nothing else can reach us: the
  // relay binds 127.0.0.1 and the tunnel is the sole ingress.
  return (
    req.headers['cf-connecting-ip'] ||
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket.remoteAddress ||
    'unknown'
  );
}

function httpRateLimited(req, bucket, perMinute) {
  const key = `${bucket}:${clientIp(req)}`;
  const now = Date.now();
  const entry = httpHits.get(key);
  if (!entry || now > entry.resetAt) {
    httpHits.set(key, { count: 1, resetAt: now + 60_000 });
    if (httpHits.size > 10_000) {
      for (const [k, v] of httpHits) if (now > v.resetAt) httpHits.delete(k);
    }
    return false;
  }
  entry.count += 1;
  return entry.count > perMinute;
}
// Recent refusals, capped — enough to answer "why is this not syncing" without
// becoming an unbounded log in memory.
const refusals = [];

const keys = loadOrCreateKeyPair(signingKeyPem());
const ephemeralKey = !process.env.TRACKER_JWT_PRIVATE_KEY_FILE && !process.env.TRACKER_JWT_PRIVATE_KEY;

const log = (msg) => console.log(`[relay] ${msg}`);

// systemd may list several state directories, separated by colons.
const DATA_DIR = process.env.TRACKER_DATA_DIR || process.env.STATE_DIRECTORY?.split(':')[0] || null;
const RETENTION_DAYS = Number(process.env.TRACKER_ROOM_RETENTION_DAYS || 30);
// Asked to keep sessions and unable to: fail at startup, not by losing work later.
const store = DATA_DIR
  ? new SessionStore(DATA_DIR, { ...STORE_LIMITS, retentionMs: RETENTION_DAYS * 86_400_000 })
  : null;
const rooms = new Rooms(LIMITS, store);

function sweepStore() {
  try {
    const live = (owner, session) => rooms.rooms.has(Rooms.id(owner, session));
    for (const id of store.sweep(live)) log(`forgot ${id}, unused for ${RETENTION_DAYS} days`);
  } catch (err) {
    log(`could not clean up stored sessions: ${err.message}`);
  }
}
if (store) {
  sweepStore();
  setInterval(sweepStore, 60 * 60 * 1000).unref();
}

const readJson = (req) =>
  new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });

const sendJson = (res, status, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
};

// Resolve a GitHub token to a login. We request no scopes at login time, so this
// token can read nothing else; we use it once and never store it.
async function githubIdentity(githubToken) {
  const res = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'tracker-relay',
    },
  });
  if (!res.ok) throw new Error(`github rejected the token (${res.status})`);
  const user = await res.json();
  if (!user?.login || !user?.id) throw new Error('github returned no login');
  return { sub: `gh:${user.id}`, username: String(user.login).toLowerCase() };
}

const server = http.createServer(async (req, res) => {
  // Anything that mints tokens or reaches GitHub is rate limited per IP.
  const isAuthPath = req.url?.startsWith('/v1/auth/');
  if (isAuthPath && httpRateLimited(req, 'auth', HTTP_LIMITS.authPerMinute)) {
    log(`rate limited ${clientIp(req)} on ${req.url}`);
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
    return res.end(JSON.stringify({ error: 'too many requests' }));
  }
  const isDownload = req.url?.startsWith('/dl') || req.url === '/install.sh';
  if (isDownload && httpRateLimited(req, 'dl', HTTP_LIMITS.downloadPerMinute)) {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
    return res.end(JSON.stringify({ error: 'too many requests' }));
  }
  if (!isAuthPath && !isDownload && httpRateLimited(req, 'read', HTTP_LIMITS.readPerMinute)) {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
    return res.end(JSON.stringify({ error: 'too many requests' }));
  }

  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('tracker relay ok\n');
    return;
  }

  // Lets the dashboard render the right login UI instead of guessing.
  if (req.method === 'GET' && req.url === '/v1/config') {
    return sendJson(res, 200, {
      auth: AUTH,
      github: githubAuthEnabled,
      forgejo: forgejoAuthEnabled,
      forgejoUrl: process.env.TRACKER_FORGEJO_URL || null,
    });
  }

  // Exchange a Forgejo access token for a service token.
  if (req.method === 'POST' && req.url === '/v1/auth/forgejo') {
    if (!forgejoAuthEnabled) return sendJson(res, 404, { error: 'forgejo auth not enabled' });
    try {
      const { forgejoToken } = await readJson(req);
      if (!forgejoToken) return sendJson(res, 400, { error: 'forgejoToken required' });
      const ident = await forgejoIdentity(forgejoToken);
      const token = sign({ ...ident, privateKey: keys.privateKey, ttlSeconds: TTL_DAYS * 86400 });
      log(`issued token for ${ident.username} (forgejo)`);
      return sendJson(res, 200, { token, username: ident.username, expiresInDays: TTL_DAYS });
    } catch (err) {
      return sendJson(res, 401, { error: err.message });
    }
  }

  if (req.method === 'POST' && req.url === '/v1/auth/exchange') {
    if (!githubAuthEnabled) return sendJson(res, 404, { error: 'github auth not enabled' });
    try {
      const { githubToken } = await readJson(req);
      if (!githubToken) return sendJson(res, 400, { error: 'githubToken required' });
      const ident = await githubIdentity(githubToken);
      const token = sign({ ...ident, privateKey: keys.privateKey, ttlSeconds: TTL_DAYS * 86400 });
      log(`issued token for ${ident.username}`);
      return sendJson(res, 200, { token, username: ident.username, expiresInDays: TTL_DAYS });
    } catch (err) {
      return sendJson(res, 401, { error: err.message });
    }
  }

  // Dev-only shortcut so the transport and crypto can be tested without
  // registering a GitHub OAuth app. Refuses unless explicitly enabled.
  if (req.method === 'POST' && req.url === '/v1/auth/dev') {
    if (!DEV_AUTH) return sendJson(res, 404, { error: 'not found' });
    try {
      const { username } = await readJson(req);
      if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(username || '')) {
        return sendJson(res, 400, { error: 'invalid username' });
      }
      const token = sign({
        sub: `dev:${username}`,
        username,
        privateKey: keys.privateKey,
        ttlSeconds: TTL_DAYS * 86400,
      });
      return sendJson(res, 200, { token, username, expiresInDays: TTL_DAYS });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // --- dashboard -----------------------------------------------------------

  // /live is the same page: it is the path the Forgejo navbar links to, so the
  // two services read as one site on one hostname.
  if (
    req.method === 'GET' &&
    ['/dashboard', '/dashboard/', '/live', '/live/'].includes(req.url)
  ) {
    let html;
    try {
      html = fs.readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8');
    } catch {
      return sendJson(res, 500, { error: 'dashboard asset missing' });
    }
    res.writeHead(
      200,
      htmlHeaders({
        // The dashboard is same-origin and self-contained; no external anything.
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
      }),
    );
    return res.end(html);
  }


  // The installer, at the root so `curl -fsSL <host>/install.sh | sh` works —
  // which is the idiom people reach for, and doing it with a binary URL pipes a
  // Mach-O into the shell and leaves no file behind.
  if (req.method === 'GET' && req.url === '/install.sh' && DIST_DIR) {
    try {
      const sh = fs.readFileSync(path.join(DIST_DIR, 'install.sh'));
      res.writeHead(200, {
        'Content-Type': 'text/x-shellscript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(sh);
    } catch {
      return sendJson(res, 404, { error: 'installer not published' });
    }
  }

  // Release binaries. Only bare filenames are accepted — no subdirectories and
  // no separators of any kind — so path traversal is impossible by construction
  // rather than by sanitising a path afterwards.
  if (req.method === 'GET' && isDownload && DIST_DIR) {
    const rest = req.url.slice(3).replace(/^\//, '').split('?')[0];
    if (rest === '') {
      let names = [];
      try {
        names = fs.readdirSync(DIST_DIR).filter((n) => /^[A-Za-z0-9._-]+$/.test(n)).sort();
      } catch {
        return sendJson(res, 500, { error: 'dist dir unreadable' });
      }
      const body = names.map((n) => `<li><a href="/dl/${n}">${n}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta charset=utf-8><title>tracker downloads</title><ul>${body}</ul>`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(rest)) return sendJson(res, 400, { error: 'bad filename' });
    const full = path.join(DIST_DIR, rest);
    let stat;
    try {
      stat = fs.statSync(full);
      if (!stat.isFile()) throw new Error('not a file');
    } catch {
      return sendJson(res, 404, { error: 'not found' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${rest}"`,
      'Cache-Control': 'no-cache',
    });
    // Streamed, not buffered: these are ~60-95 MB and this box runs several
    // services on modest memory.
    return fs.createReadStream(full).pipe(res);
  }

  // Our own git UI, over Forgejo's REST API. Same origin as Forgejo, so the API
  // is reachable directly with no CORS and no proxy.
  // /app and /app/callback both serve the same shell; the OAuth redirect lands on
  // the callback path and the script finishes the exchange there.
  if (req.method === 'GET' && /^\/app(\/callback)?(\?|#|$)/.test(req.url || '')) {
    let html;
    try {
      html = fs.readFileSync(new URL('./git.html', import.meta.url), 'utf8');
    } catch {
      return sendJson(res, 500, { error: 'git ui asset missing' });
    }
    res.writeHead(
      200,
      htmlHeaders({
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'",
      }),
    );
    return res.end(withBundleVersions(html));
  }

  if (req.method === 'GET' && req.url.startsWith('/git.bundle.js')) {
    let js;
    try {
      js = fs.readFileSync(new URL('./git.bundle.js', import.meta.url));
    } catch {
      return sendJson(res, 500, { error: 'git bundle missing — run npm run build:git' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
    return res.end(js);
  }

  if (req.method === 'GET' && req.url.startsWith('/viewer.bundle.js')) {
    let js;
    try {
      js = fs.readFileSync(new URL('./viewer.bundle.js', import.meta.url));
    } catch {
      return sendJson(res, 500, { error: 'viewer bundle missing — run npm run build:viewer' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
    return res.end(js);
  }

  // /s/<owner>/<session> — the viewer shell. The room key travels in the URL
  // fragment, which browsers never send, so the relay cannot see it even here.
  if (req.method === 'GET' && /^\/s\/[^/]+\/[^/?#]+/.test(req.url || '')) {
    let html;
    try {
      html = fs.readFileSync(new URL('./viewer.html', import.meta.url), 'utf8');
    } catch {
      return sendJson(res, 500, { error: 'viewer asset missing' });
    }
    res.writeHead(
      200,
      htmlHeaders({
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'",
      }),
    );
    return res.end(withBundleVersions(html));
  }

  // GitHub's device endpoints send no CORS headers, so a browser cannot call
  // them directly. The relay proxies the two steps. No client secret is
  // involved — device flow does not use one.
  if (req.method === 'POST' && req.url === '/v1/auth/device/start') {
    if (!githubAuthEnabled) return sendJson(res, 404, { error: 'github auth not enabled' });
    try {
      const r = await fetch('https://github.com/login/device/code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, scope: '' }),
      });
      const j = await r.json();
      if (j.error) return sendJson(res, 400, { error: j.error_description || j.error });
      return sendJson(res, 200, {
        device_code: j.device_code,
        user_code: j.user_code,
        verification_uri: j.verification_uri,
        interval: j.interval || 5,
      });
    } catch (err) {
      return sendJson(res, 502, { error: err.message });
    }
  }

  if (req.method === 'POST' && req.url === '/v1/auth/device/poll') {
    if (!githubAuthEnabled) return sendJson(res, 404, { error: 'github auth not enabled' });
    try {
      const { device_code } = await readJson(req);
      if (!device_code) return sendJson(res, 400, { error: 'device_code required' });
      const r = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_id: GITHUB_CLIENT_ID,
          device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }),
      });
      const j = await r.json();
      if (j.access_token) {
        const ident = await githubIdentity(j.access_token);
        const token = sign({ ...ident, privateKey: keys.privateKey, ttlSeconds: TTL_DAYS * 86400 });
        log(`issued token for ${ident.username} (browser)`);
        return sendJson(res, 200, { token, username: ident.username });
      }
      if (j.error === 'authorization_pending' || j.error === 'slow_down') {
        return sendJson(res, 202, { pending: true, error: j.error });
      }
      return sendJson(res, 400, { error: j.error_description || j.error || 'device flow failed' });
    } catch (err) {
      return sendJson(res, 502, { error: err.message });
    }
  }

  // Live session metadata, scoped to what the caller is actually part of.
  if (req.method === 'GET' && req.url.startsWith('/v1/sessions')) {
    const auth = req.headers['authorization'] || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    let claims;
    try {
      claims = verify(bearer, keys.publicKey);
    } catch {
      return sendJson(res, 401, { error: 'unauthenticated' });
    }
    const username = String(claims.username).toLowerCase();
    return sendJson(res, 200, {
      you: username,
      now: Date.now(),
      startedAt: SERVER_STARTED_AT,
      limits: { peersPerRoom: LIMITS.peersPerRoom, maxFrameBytes: LIMITS.maxFrameBytes },
      refusals: refusals.slice(-25),
      sessions: rooms.snapshot(username),
    });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found\n');
});

// Browsers cannot set request headers on a WebSocket, so the browser client
// passes its token as a subprotocol (`bearer.<token>`), which they *can* set.
// Deliberately not a query parameter: that would put the token in access logs.
// The chosen protocol must be echoed back or the browser aborts the handshake.
const wss = new WebSocketServer({
  noServer: true,
  handleProtocols: (protocols) => {
    for (const p of protocols) if (p.startsWith('bearer.')) return p;
    return false;
  },
});

function bearerFrom(req) {
  const header = req.headers['authorization'] || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  const proto = req.headers['sec-websocket-protocol'] || '';
  for (const p of proto.split(',')) {
    const t = p.trim();
    if (t.startsWith('bearer.')) return t.slice(7);
  }
  return null;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;

function parseRoomPath(url) {
  const m = /^\/v1\/rooms\/([^/?]+)\/([^/?]+)/.exec(url);
  if (!m) return null;
  const owner = decodeURIComponent(m[1]).toLowerCase();
  const session = decodeURIComponent(m[2]).toLowerCase();
  if (!NAME_RE.test(owner) || !NAME_RE.test(session)) return null;
  return { owner, session };
}

server.on('upgrade', (req, socket, head) => {
  const reject = (code, msg) => {
    socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  const target = parseRoomPath(req.url || '');
  if (!target) return reject(400, 'Bad Request');

  // Clients identify themselves as ?client=tracker/<version>. Absent means a
  // browser (the viewer), which is versioned with the relay and always current.
  const clientParam = new URL(req.url, 'http://localhost').searchParams.get('client') || '';
  const clientVersion = clientParam.startsWith('tracker/') ? clientParam.slice(8) : null;
  if (clientVersion && olderThan(clientVersion, MIN_CLIENT)) {
    log(`refused old client ${clientVersion} (needs >= ${MIN_CLIENT})`);
    return reject(426, `Upgrade Required: tracker ${clientVersion} is too old, need ${MIN_CLIENT} - ${UPGRADE_URL}`);
  }

  const bearer = bearerFrom(req);
  if (!bearer) return reject(401, 'Unauthorized');

  let claims;
  try {
    claims = verify(bearer, keys.publicKey);
  } catch {
    return reject(401, 'Unauthorized');
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    onConnection(ws, claims, target, req, clientVersion);
  });
});

function onConnection(ws, claims, { owner, session }, req, clientVersion) {
  const username = String(claims.username).toLowerCase();
  const now = Date.now();
  const conn = {
    ws,
    username,
    limiter: new RateLimiter(),
    joinedAt: now,
    lastActiveAt: now,
    bytesIn: 0,
    bytesOut: 0,
    frames: 0,
  };

  const fail = (code, reason) => {
    // Log every refusal. Without this a peer can be rejected hundreds of times
    // while the relay log shows nothing but healthy-looking joins and leaves,
    // which is exactly how a quota misconfiguration hid as "it just doesn't
    // sync".
    log(`refused ${username} on ${owner}/${session}: ${code} ${reason}`);
    refusals.push({ at: Date.now(), username, room: `${owner}/${session}`, code, reason });
    if (refusals.length > 100) refusals.shift();
    try {
      ws.send(encodeControl({ type: 'error', code, reason }));
    } catch {
      /* closing anyway */
    }
    ws.close(code, reason);
  };

  if (rooms.connectionsFor(username) >= LIMITS.connectionsPerUser) {
    return fail(CLOSE.QUOTA, 'connectionsPerUser');
  }

  const isOwner = username === owner;
  // Absent leaves an existing allowlist alone, because the owner's browser viewer
  // connects without one. `*` lifts it.
  const allowParam = new URL(req.url, 'http://localhost').searchParams.get('allow');
  const allow =
    allowParam && allowParam !== '*' ? allowParam.toLowerCase().split(',').filter(Boolean) : null;
  let room;
  try {
    room = rooms.get(owner, session);
    if (room && isOwner && allowParam) rooms.setAllow(room, allow);
  } catch (err) {
    log(`cannot load ${owner}/${session}: ${err.message}`);
    return fail(CLOSE.STORAGE, 'session storage unavailable');
  }

  if (!room) {
    // Creating a room under a namespace requires being that namespace's owner.
    if (!isOwner) return fail(CLOSE.ROOM_NOT_FOUND, 'no such session');
    if (rooms.countRoomsOwnedBy(username) >= LIMITS.roomsPerUser) {
      return fail(CLOSE.QUOTA, 'roomsPerUser');
    }
    try {
      room = rooms.create({ owner, session, allow });
    } catch (err) {
      log(`cannot store ${owner}/${session}: ${err.message}`);
      return fail(CLOSE.STORAGE, 'session storage unavailable');
    }
    log(`room created ${owner}/${session}`);
    if (store && !room.stored) log(`not storing ${owner}/${session}: storedRoomsPerUser`);
  }

  // Usernames are authenticated, so an allowlist is enforceable here. Key
  // possession is not checkable by the relay — that is the point of §8.
  if (!isOwner && room.allow && !room.allow.has(username)) {
    return fail(CLOSE.FORBIDDEN, 'not in this session allowlist');
  }
  if (room.conns.size >= LIMITS.peersPerRoom) {
    return fail(CLOSE.QUOTA, 'peersPerRoom');
  }

  const peers = rooms.peerNames(room, conn);
  rooms.attach(room, conn);

  ws.send(
    encodeControl({
      type: 'hello',
      you: username,
      peers,
      others: room.conns.size - 1,
      room: `${owner}/${session}`,
      store: room.stored,
      // Why this session will not outlive its peers, when the relay normally
      // would keep it.
      storeRefused: store && !room.stored ? 'storedRoomsPerUser' : undefined,
    }),
  );
  broadcastControl(room, conn, { type: 'peer-joined', peer: username });
  log(`${username} joined ${owner}/${session} (${room.conns.size} peer(s))`);

  // The log this connection opened; null until then, or if it may not use one.
  let sealedLog = null;

  const onStoreFrame = (payload) => {
    let frame;
    try {
      frame = decodeStore(payload);
      if (frame.op !== STORE_OP.OPEN && decodeSealed(frame.body).sender !== username) {
        return fail(CLOSE.BAD_FRAME, 'sender does not match token');
      }
    } catch {
      return fail(CLOSE.BAD_FRAME, 'malformed store frame');
    }

    try {
      if (frame.op === STORE_OP.OPEN) {
        // Browsers only watch. One opened with a mistyped key must not start a log.
        sealedLog = rooms.openLog(room, frame.body, { create: isOwner && Boolean(clientVersion) });
        const entries = sealedLog?.read() ?? [];
        for (const entry of entries) {
          ws.send(encodeFrame(FRAME.STORE, entry), { binary: true });
          conn.bytesOut += entry.length;
        }
        ws.send(
          encodeControl({
            type: 'stored',
            entries: entries.length,
            seq: sealedLog?.lastSeq ?? 0,
            writable: Boolean(sealedLog),
            // The session has history, but not under this client's key.
            wrongKey: !sealedLog && room.stored && store.hasLogs(owner, session),
          }),
        );
        return;
      }

      if (!sealedLog) return;
      let refused = null;
      if (frame.op === STORE_OP.APPEND) refused = rooms.appendTo(room, sealedLog, frame.body);
      else if (frame.op === STORE_OP.SNAPSHOT) {
        refused = rooms.compactLog(room, sealedLog, frame.covered, frame.body);
      } else return fail(CLOSE.BAD_FRAME, 'unknown store operation');
      if (refused) return notStored(refused);
      if (sealedLog.wantsCompaction()) ws.send(encodeControl({ type: 'compact' }));
    } catch (err) {
      log(`storage error on ${owner}/${session}: ${err.message}`);
      notStored('storage unavailable');
    }
  };

  // Live sync does not depend on storage, so this is reported and not fatal.
  const notStored = (reason) => {
    log(`not stored for ${username} on ${owner}/${session}: ${reason}`);
    ws.send(encodeControl({ type: 'not-stored', reason }));
  };

  ws.on('message', (data, isBinary) => {
    if (!isBinary) return fail(CLOSE.BAD_FRAME, 'binary frames only');

    const limitHit = conn.limiter.check(data.length);
    if (limitHit) return fail(CLOSE.QUOTA, limitHit);

    let frame;
    try {
      frame = decodeFrame(data);
    } catch {
      return fail(CLOSE.BAD_FRAME, 'undecodable frame');
    }

    if (frame.type === FRAME.PING) return;

    if (frame.type === FRAME.STORE) {
      conn.bytesIn += data.length;
      conn.lastActiveAt = Date.now();
      return onStoreFrame(frame.payload);
    }

    if (!isEncrypted(frame.type)) {
      // Peers do not send control frames; only the relay does.
      return fail(CLOSE.BAD_FRAME, 'unexpected frame type');
    }

    // The only part of a content frame the relay reads: the sender prefix, so a
    // peer cannot claim to be someone else. The ciphertext is never touched.
    let sender;
    try {
      ({ sender } = decodeSealed(frame.payload));
    } catch {
      return fail(CLOSE.BAD_FRAME, 'malformed sealed frame');
    }
    if (sender !== username) return fail(CLOSE.BAD_FRAME, 'sender does not match token');

    conn.bytesIn += data.length;
    conn.frames += 1;
    conn.lastActiveAt = Date.now();

    for (const peer of room.conns) {
      if (peer === conn) continue;
      if (peer.ws.readyState === peer.ws.OPEN) {
        peer.ws.send(data, { binary: true });
        peer.bytesOut += data.length;
      }
    }
  });

  let left = false;
  const cleanup = () => {
    if (left) return; // 'error' is followed by 'close'
    left = true;
    rooms.detach(room, conn);
    broadcastControl(room, conn, { type: 'peer-left', peer: username });
    log(`${username} left ${owner}/${session} (${room.conns.size} peer(s))`);
  };
  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

function broadcastControl(room, except, msg) {
  // `others` counts connections. Names cannot: one account on two machines is one
  // name, which disappears when either of them leaves.
  const frame = encodeControl({ ...msg, others: room.conns.size - 1 });
  for (const peer of room.conns) {
    if (peer === except) continue;
    if (peer.ws.readyState === peer.ws.OPEN) peer.ws.send(frame, { binary: true });
  }
}

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  if (DIST_DIR) log(`serving downloads from ${DIST_DIR} at /dl/`);
  log(`minimum client: ${MIN_CLIENT}`);
  log(
    DATA_DIR
      ? `keeping encrypted sessions in ${DATA_DIR} for ${RETENTION_DAYS} days after last use`
      : 'SESSIONS ARE NOT KEPT — set TRACKER_DATA_DIR so they survive everyone leaving and restarts',
  );
  log(`identity providers: ${AUTH}${forgejoAuthEnabled ? ` (forgejo api ${FORGEJO_API})` : ''}`);
  log(`token auth: Ed25519 JWT${ephemeralKey ? ' (ephemeral key — tokens die with this process)' : ''}`);
  if (DEV_AUTH) log('DEV AUTH ENABLED — /v1/auth/dev mints tokens for any username');
});

const shutdown = () => {
  log('shutting down');
  for (const room of rooms.rooms.values()) {
    for (const conn of room.conns) conn.ws.close(CLOSE.SERVER_SHUTDOWN, 'relay restarting');
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
