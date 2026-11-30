// Host-half regression test: mount the real index.js on a fake context, serve the
// routes from a plain node http server, then exercise resolve / Range / auth paths.
//
//   node test/host-routes.mjs <path-to-a-video-file>
//
// No DSH runtime required: the fake ctx provides only `effect`, `get` and `webServer`.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const PLUGIN_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const PLUGIN = path.join(PLUGIN_DIR, 'index.js')
const VIDEO = path.resolve(process.argv[2] || '')
if (!process.argv[2] || !fs.existsSync(VIDEO)) {
  console.error('usage: node test/host-routes.mjs <path-to-a-video-file>')
  process.exit(2)
}

const routes = new Map()
let origin = ''

const ctx = {
  effect(fn) { fn() },
  get() { return undefined },
  webServer: {
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
    getOrigin() { return origin },
  },
}

const mod = await import(pathToFileURL(PLUGIN).href)
mod.apply(ctx)
console.log('inject:', mod.inject, 'routes:', [...routes.keys()])

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const handler = routes.get(url.pathname)
  if (!handler) {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('no route')
    return
  }
  Promise.resolve(handler(req, res)).catch((error) => {
    res.writeHead(500, { 'content-type': 'text/plain' })
    res.end('handler threw: ' + error)
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
origin = `http://127.0.0.1:${port}`
console.log('listening on', origin)

const request = (pathname, options = {}) => new Promise((resolve, reject) => {
  const req = http.request(origin + pathname, { method: options.method || 'GET', headers: options.headers || {} }, (res) => {
    const chunks = []
    res.on('data', (chunk) => chunks.push(chunk))
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
  })
  req.on('error', reject)
  req.end()
})

let failures = 0
const check = (label, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? ' — ' + detail : ''))
  if (!ok) failures++
}

// 1. resolve a real video
const resolved = await request('/dsh-video-sidebar/resolve?p=' + encodeURIComponent(VIDEO))
check('resolve status 200', resolved.status === 200, 'got ' + resolved.status)
let payload = {}
try { payload = JSON.parse(resolved.body.toString('utf8')) } catch { /* checked below */ }
check('resolve has marker header', resolved.headers['x-dsh-video-sidebar'] !== undefined)
check('resolve returns src', typeof payload.src === 'string' && payload.src.length > 0, JSON.stringify(payload).slice(0, 160))
check('resolve reports name', payload.name === path.basename(VIDEO), payload.name)
check('resolve reports size', payload.size === fs.statSync(VIDEO).size, String(payload.size))
check('resolve reports mime', payload.mime === 'video/mp4', payload.mime)
console.log('src =', payload.src)

// 2. full stream
const full = await request(payload.src)
check('stream full 200', full.status === 200, 'got ' + full.status)
check('stream full length', full.body.length === payload.size, full.body.length + ' vs ' + payload.size)
check('stream accept-ranges', full.headers['accept-ranges'] === 'bytes', String(full.headers['accept-ranges']))
check('stream mime', full.headers['content-type'] === 'video/mp4', String(full.headers['content-type']))
check('stream content equals file', full.body.equals(fs.readFileSync(VIDEO)))

// 3. range request
const ranged = await request(payload.src, { headers: { Range: 'bytes=100-199' } })
check('range status 206', ranged.status === 206, 'got ' + ranged.status)
check('range length 100', ranged.body.length === 100, String(ranged.body.length))
check('range content-range', ranged.headers['content-range'] === `bytes 100-199/${payload.size}`, String(ranged.headers['content-range']))
const fileBytes = fs.readFileSync(VIDEO)
check('range bytes match', ranged.body.equals(fileBytes.subarray(100, 200)))

// 4. suffix range
const suffix = await request(payload.src, { headers: { Range: 'bytes=-50' } })
check('suffix range 206 + 50 bytes', suffix.status === 206 && suffix.body.length === 50, suffix.status + '/' + suffix.body.length)
check('suffix bytes match', suffix.body.equals(fileBytes.subarray(fileBytes.length - 50)))

// 5. out-of-range start
const bad = await request(payload.src, { headers: { Range: 'bytes=' + (payload.size + 10) + '-' } })
check('unsatisfiable 416', bad.status === 416, 'got ' + bad.status)
check('416 content-range', bad.headers['content-range'] === `bytes */${payload.size}`, String(bad.headers['content-range']))

// 6. HEAD
const head = await request(payload.src, { method: 'HEAD' })
check('HEAD 200 with length', head.status === 200 && head.headers['content-length'] === String(payload.size), head.status + ' ' + head.headers['content-length'])
check('HEAD has empty body', head.body.length === 0, String(head.body.length))

// 7. bad token
const forged = await request('/dsh-video-sidebar/stream?p=' + encodeURIComponent(VIDEO) + '&t=deadbeef')
check('bad token 403', forged.status === 403, 'got ' + forged.status)

// 8. non-video suffix
const notVideo = await request('/dsh-video-sidebar/resolve?p=' + encodeURIComponent(path.join(PLUGIN_DIR, 'client.js')))
check('non-video resolve 403', notVideo.status === 403, 'got ' + notVideo.status)

// 8b. Theora/Ogg is no longer claimed: Chromium dropped Theora, so an existing
// .ogv file must be rejected up front instead of opening an undecodable tab.
const oggPath = path.join(os.tmpdir(), 'dsh-video-sidebar-probe-' + process.pid + '.ogv')
fs.copyFileSync(VIDEO, oggPath)
try {
  const ogg = await request('/dsh-video-sidebar/resolve?p=' + encodeURIComponent(oggPath))
  check('ogv resolve 403', ogg.status === 403, 'got ' + ogg.status)
} finally {
  fs.rmSync(oggPath, { force: true })
}

// 9. missing file
const missing = await request('/dsh-video-sidebar/resolve?p=' + encodeURIComponent(path.join(PLUGIN_DIR, 'no-such-file.mp4')))
check('missing resolve 404', missing.status === 404, 'got ' + missing.status)

// 10. relative path rejected
const relative = await request('/dsh-video-sidebar/resolve?p=' + encodeURIComponent('relative.mp4'))
check('relative path 400', relative.status === 400, 'got ' + relative.status)

// 11. cross-site fence (spoofed)
const cross = await request('/dsh-video-sidebar/resolve?p=' + encodeURIComponent(VIDEO), { headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example' } })
check('cross-site resolve 403', cross.status === 403, 'got ' + cross.status)

// 12. direct=1 yields an absolute loopback origin
const direct = await request('/dsh-video-sidebar/resolve?direct=1&p=' + encodeURIComponent(VIDEO))
const directPayload = JSON.parse(direct.body.toString('utf8'))
check('direct src absolute', typeof directPayload.src === 'string' && directPayload.src.startsWith('http://127.0.0.1:' + port), directPayload.src)
const directPlay = await request(directPayload.src.replace(origin, ''), { headers: { Range: 'bytes=0-9', Origin: 'dsh-app://app', 'Sec-Fetch-Site': 'cross-site' } })
check('direct range play 206', directPlay.status === 206, 'got ' + directPlay.status)
check('direct CORS header', directPlay.headers['access-control-allow-origin'] === '*', String(directPlay.headers['access-control-allow-origin']))

await new Promise((resolve) => server.close(resolve))
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)')
process.exit(failures === 0 ? 0 : 1)
