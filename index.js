/**
 * Video sidebar —— Host half.
 *
 * The Web GUI is a browser, so a local .mp4 cannot be dropped into a <video>
 * element by path: the browser needs an HTTP URL, and seeking needs HTTP Range
 * (206) responses — DSH ships no byte route that supports Range (`/api/file`
 * reads the whole file into memory and omits Accept-Ranges).
 *
 * This half registers two exact routes on the host's own server:
 *
 *   GET /dsh-video-sidebar/resolve?p=<absolute path>&direct=0|1
 *       Login-gated. Validates the file (absolute, video suffix, regular file,
 *       readable) and returns a playable URL plus size/name/mime metadata.
 *
 *   GET /dsh-video-sidebar/stream?p=<absolute path>&t=<hmac>[&d=1]
 *       Serves the file with `Accept-Ranges: bytes`, single-range 206 /
 *       416 responses and HEAD support. The HMAC token is minted by `resolve`,
 *       so the stream URL is not guessable by a random web page.
 *
 * The route registry itself performs no authentication (README of
 * `@deepseek-ai/dsh-host-webserver`), so both routes enforce their own gate:
 * the DSH connection service's `requestRejection` (host/origin/cookie fence)
 * when it is mounted, or at least loopback + host/origin fencing when it is
 * not. The stream route additionally accepts a signed token when `d=1`, which
 * is the desktop-shell case: the page lives on `dsh-app://`, its media requests
 * are cross-site, and a SameSite cookie is not sent — but Range seeking only
 * works over a direct `http://127.0.0.1:<port>` URL, so the renderer asks
 * `resolve` for one.
 *
 * No `@deepseek-ai/*` package is imported at runtime: this bundle talks to the
 * host only through the `webServer` service by name, exactly like other
 * third-party DSH plugins.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream'

export const name = 'dsh-video-sidebar'

/** `webServer` hosts the routes; `connection` is read through `ctx.get`. */
export const inject = ['webServer']

const PKG = 'dsh-video-sidebar'
const RESOLVE_ROUTE = '/dsh-video-sidebar/resolve'
const STREAM_ROUTE = '/dsh-video-sidebar/stream'

/** Every response carries this marker so the page can tell our route answered. */
const MARK = { 'X-DSH-Video-Sidebar': PKG }

/** Suffixes the browser player can normally decode. */
const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.3gp': 'video/3gpp',
}

/** Process-local signing key: stream URLs are minted at runtime and never persisted. */
const SECRET = crypto.randomBytes(32)

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

/** One file's signed stream token. */
function tokenFor(file) {
  return crypto.createHmac('sha256', SECRET).update(file).digest('hex').slice(0, 40)
}

/** Constant-time token comparison that tolerates a missing/garbage token. */
function tokenOk(file, token) {
  const want = Buffer.from(tokenFor(file))
  const got = Buffer.from(String(token ?? ''))
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}

/** DSH's own origin host, for the origin fence; empty while the server is not listening. */
function ownHost(ctx) {
  try { return new URL(ctx.webServer.getOrigin()).host } catch { return '' }
}

/** Host header must be loopback or our own authority (DNS-rebinding guard). */
function hostOk(req, own) {
  const host = String(req.headers.host ?? '')
  return LOOPBACK_HOST.test(host) || (own !== '' && host === own)
}

/** Host + Sec-Fetch-Site + Origin, the same fence DSH applies to its own routes. */
function fenceOk(req, own) {
  if (!hostOk(req, own)) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try { return new URL(origin).host === String(req.headers.host ?? '') } catch { return false }
}

/** Small plain-text response carrying the marker header. */
function reply(res, code, text) {
  res.writeHead(code, { ...MARK, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(text)
}

/** The connection service's cookie/host admission, when this deployment mounts it. */
function connectionOf(ctx) {
  try {
    const connection = ctx.get('connection')
    return connection && typeof connection.requestRejection === 'function' ? connection : null
  } catch {
    return null
  }
}

/**
 * Login-gated admission for `/resolve`.
 * @returns true when the request may continue; otherwise the rejection was written.
 */
function signedIn(ctx, req, res) {
  const connection = connectionOf(ctx)
  if (connection !== null) {
    const rejected = connection.requestRejection(req)
    if (rejected) {
      reply(res, rejected, rejected === 401 ? 'unauthorized' : 'forbidden')
      return false
    }
    return true
  }
  if (!LOOPBACK.has(String(req.socket.remoteAddress ?? '')) || !fenceOk(req, ownHost(ctx))) {
    reply(res, 403, 'forbidden')
    return false
  }
  return true
}

/**
 * Validate an absolute video path: absolute, control-character free, a video
 * suffix both before and after `realpath`, a regular readable file.
 * @returns the real path and its stat, or null after writing the rejection.
 */
async function videoFile(raw, res) {
  if (typeof raw !== 'string' || raw === '' || !path.isAbsolute(raw) || /[\u0000-\u001f]/.test(raw)) {
    reply(res, 400, 'bad path')
    return null
  }
  let real
  let stat
  try {
    real = await fs.promises.realpath(raw)
    stat = await fs.promises.stat(real)
  } catch {
    reply(res, 404, 'not found')
    return null
  }
  if (stat.isFile() !== true || VIDEO_MIME[path.extname(real).toLowerCase()] === undefined) {
    reply(res, 403, 'forbidden')
    return null
  }
  try {
    await fs.promises.access(real, fs.constants.R_OK)
  } catch {
    reply(res, 403, 'forbidden')
    return null
  }
  return { real, stat }
}

/** One single byte range; malformed or multi-range requests fall back to the whole file. */
function parseRange(header, total) {
  if (!header || total === 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!match || (match[1] === '' && match[2] === '')) return null
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (suffix === 0) return 'unsatisfiable'
    return { start: Math.max(0, total - suffix), end: total - 1 }
  }
  const start = Number(match[1])
  const end = match[2] === '' ? total - 1 : Math.min(Number(match[2]), total - 1)
  if (start >= total) return 'unsatisfiable'
  if (end < start) return null
  return { start, end }
}

/** Stream the file, honouring Range; a read error or client abort closes both ends. */
function stream(req, res, { real, stat }, crossOrigin) {
  const total = stat.size
  const headers = {
    ...MARK,
    'Content-Type': VIDEO_MIME[path.extname(real).toLowerCase()] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-DSH-Video-Size': String(total),
  }
  // The desktop shell plays through a direct http origin; the media element is
  // cross-origin there and a canvas screenshot needs CORS to stay untainted.
  if (crossOrigin) {
    headers['Access-Control-Allow-Origin'] = '*'
    headers['Access-Control-Expose-Headers'] = 'Content-Range, Content-Length, X-DSH-Video-Size'
  }
  const range = parseRange(req.headers.range, total)
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${total}` })
    return res.end()
  }
  if (range) {
    res.writeHead(206, {
      ...headers,
      'Content-Length': range.end - range.start + 1,
      'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
    })
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': total })
  }
  if (req.method === 'HEAD' || total === 0) return res.end()
  pipeline(fs.createReadStream(real, range ?? {}), res, () => {})
}

/** Build the two handlers bound to one plugin context. */
function makeHandlers(ctx) {
  /** Login-gated URL minting: the renderer only ever knows the absolute path. */
  async function resolve(req, res) {
    if (signedIn(ctx, req, res) !== true) return
    const url = new URL(req.url, 'http://127.0.0.1')
    const file = await videoFile(url.searchParams.get('p'), res)
    if (file === null) {
      // Distinguish a missing route service from a bad file for the renderer.
      return
    }
    const token = tokenFor(file.real)
    const query = `p=${encodeURIComponent(file.real)}&t=${token}`
    let src = `${STREAM_ROUTE}?${query}`
    if (url.searchParams.get('direct') === '1') {
      let origin = ''
      try { origin = new URL(ctx.webServer.getOrigin()).origin } catch { /* not listening yet */ }
      // Only advertise a direct origin that the page can actually reach.
      if (/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) {
        src = `${origin}${STREAM_ROUTE}?${query}&d=1`
      }
    }
    res.writeHead(200, {
      ...MARK,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(JSON.stringify({
      src,
      size: file.stat.size,
      name: path.basename(file.real),
      mime: VIDEO_MIME[path.extname(file.real).toLowerCase()] ?? 'video/mp4',
    }))
  }

  /** The byte route: a signed token is required, plus the fence for non-direct URLs. */
  async function streamRoute(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1')
    const file = url.searchParams.get('p') ?? ''
    const direct = url.searchParams.get('d') === '1'
    const admitted = direct
      // Cross-site by construction on dsh-app://: the token alone authorizes,
      // but the Host header still has to name this machine.
      ? hostOk(req, ownHost(ctx)) && tokenOk(file, url.searchParams.get('t'))
      : fenceOk(req, ownHost(ctx)) && tokenOk(file, url.searchParams.get('t'))
    if (!admitted) return reply(res, 403, 'forbidden')
    const found = await videoFile(file, res)
    if (found !== null) stream(req, res, found, direct)
  }

  return { resolve, streamRoute }
}

/**
 * Register the routes for the plugin's lifetime.
 * @param ctx - the plugin context carrying `webServer`.
 */
export function apply(ctx) {
  const handlers = makeHandlers(ctx)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: RESOLVE_ROUTE,
    handler: handlers.resolve,
  }), 'dsh-video-sidebar: resolve route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STREAM_ROUTE,
    handler: handlers.streamRoute,
  }), 'dsh-video-sidebar: stream route')
}
