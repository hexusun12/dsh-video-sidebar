/**
 * Playback-memory verification harness (dev only, not shipped).
 *
 * Loads the REAL ../client.js with a tiny React stub and exposes its internals
 * via a patched trailing `return` (the only modification). Then mounts
 * `Player`, drives its real event handlers and asserts the replay fix:
 *   first open -> autoplays + records the file
 *   unmount while playing -> frame persisted
 *   remount (session switch back) -> NO play(), restored to the old frame
 *   ended clip -> 0:00, still no autoplay
 *
 * Usage: node test/player-memory.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CLIENT = fileURLToPath(new URL('../client.js', import.meta.url))
const PATH = 'E:\\abs\\sample.mp4'

/* ---------- fake DOM / localStorage ---------- */
const storage = new Map()
const localStorageStub = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => { storage.set(key, String(value)) },
  removeItem: (key) => { storage.delete(key) },
  clear: () => storage.clear(),
}
const listeners = new Map()
globalThis.window = {
  localStorage: localStorageStub,
  location: { protocol: 'http:', search: '', href: 'http://127.0.0.1:51297/' },
  addEventListener: (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn) },
  removeEventListener: (type, fn) => { const set = listeners.get(type); if (set) set.delete(fn) },
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
}

/* ---------- tiny React ---------- */
let current = null // { hooks: [], index: 0, cleanups: [] }

function slot(initial) {
  const hooks = current.hooks
  const index = current.index++
  if (!(index in hooks)) hooks[index] = initial
  return hooks[index]
}

const React = {
  createElement(type, props, ...children) {
    const flat = []
    const push = (child) => {
      if (Array.isArray(child)) child.forEach(push)
      else if (child !== null && child !== undefined && typeof child !== 'boolean') flat.push(child)
    }
    children.forEach(push)
    return { type, props: props || {}, children: flat }
  },
  useState(initial) {
    const holder = slot({ value: initial })
    const set = (next) => { holder.value = typeof next === 'function' ? next(holder.value) : next }
    return [holder.value, set]
  },
  useRef(initial) {
    return slot({ current: initial })
  },
  useEffect(fn) {
    const holder = slot({ ran: false })
    if (!holder.ran) {
      holder.ran = true
      const cleanup = fn()
      if (typeof cleanup === 'function') current.cleanups.push(cleanup)
    }
  },
  useCallback(fn) {
    return slot(fn)
  },
}

/* ---------- load the real module ---------- */
const source = readFileSync(CLIENT, 'utf8')
const RETURN = "return { inject: ['slots', 'locale', 'sidebarRightTabs'], apply }"
if (!source.includes(RETURN)) throw new Error('the trailing return line changed; update this harness')
const patched = source.replace(RETURN, "return { inject: ['slots', 'locale', 'sidebarRightTabs'], apply, __test: { Player: Player, readPosition: readPosition, rememberPosition: rememberPosition, resumeFrame: resumeFrame, readMemory: readMemory } }")

let captured = null
globalThis.window.__ModuleLoader__ = {
  load: (spec) => {
    captured = spec.factory((id) => {
      if (id === 'react') return React
      throw new Error('unexpected require: ' + id)
    })
  },
}
new Function(patched)()
if (!captured || !captured.__test) throw new Error('module did not expose __test')
const T = captured.__test
const Player = T.Player

/* ---------- render helpers ---------- */
function walk(node, visit) {
  if (!node || typeof node !== 'object' || !node.type) return
  visit(node)
  node.children.forEach((child) => walk(child, visit))
}

function mountPlayer(props, video) {
  const instance = { hooks: [], index: 0, cleanups: [] }
  const previous = current
  current = instance
  const tree = Player(props)
  current = previous
  walk(tree, (node) => {
    if (node.props && node.props.ref) {
      node.props.ref.current = node.type === 'video' ? video : { addEventListener() {}, removeEventListener() {} }
    }
  })
  let videoNode = null
  walk(tree, (node) => { if (node.type === 'video') videoNode = node })
  if (!videoNode) throw new Error('no <video> node rendered')
  return {
    instance,
    tree,
    video: videoNode,
    unmount() {
      // React detaches refs first, then runs passive cleanups.
      videoNode.props.ref.current = null
      for (const cleanup of instance.cleanups.reverse()) cleanup()
    },
    fire(name, element) { videoNode.props[name]({ currentTarget: element }) },
  }
}

function makeVideo(duration) {
  return {
    currentTime: 0,
    duration: duration === undefined ? 60 : duration,
    paused: true,
    playCalls: 0,
    pauseCalls: 0,
    play() { this.playCalls += 1; this.paused = false; return Promise.resolve() },
    pause() { this.pauseCalls += 1; this.paused = true },
    addEventListener() {},
    removeEventListener() {},
  }
}

const t = (key, fallback) => fallback || key
const props = (extra) => Object.assign({ filePath: PATH, src: 'http://127.0.0.1:51297/x?t=a', name: 'sample.mp4', size: 1000, mime: 'video/mp4', visible: true, t }, extra)
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

let failures = 0
function check(name, ok, detail) {
  if (ok) console.log('PASS ' + name + (detail ? ' 閳?' + detail : ''))
  else { failures += 1; console.log('FAIL ' + name + (detail ? ' 閳?' + detail : '')) }
}
function stored() {
  const raw = localStorageStub.getItem(window.__MEMORY_KEY || 'dsh-video-sidebar:playback-memory/v1')
  return raw ? JSON.parse(raw) : {}
}
const MEMORY_KEY = 'dsh-video-sidebar:playback-memory/v1'
window.__MEMORY_KEY = MEMORY_KEY
function storedAt() { const entry = stored()[PATH]; return entry ? entry.t : undefined }

const main = async () => {
  console.log('== 1. first ever open: autoplay + remember the file ==')
  localStorageStub.clear()
  const v1 = makeVideo(60)
  const m1 = mountPlayer(props(), v1)
  m1.fire('onLoadedMetadata', v1)
  await flush()
  check('first open autoplays', v1.playCalls === 1, 'playCalls=' + v1.playCalls)
  check('first open records the file', storedAt() !== undefined, 't=' + storedAt())

  console.log('== 2. playing: position persisted ==')
  v1.currentTime = 12.4
  m1.fire('onPlay', v1)
  m1.fire('onTimeUpdate', v1)
  check('play saves the current frame', Math.abs(storedAt() - 12.4) < 0.01, 't=' + storedAt())

  console.log('== 3. unmount (session switch away) ==')
  m1.unmount()
  check('unmount keeps the frame', Math.abs(storedAt() - 12.4) < 0.01, 't=' + storedAt())
  check('pagehide listener removed', (listeners.get('pagehide') || new Set()).size === 0, 'listeners=' + ((listeners.get('pagehide') || new Set()).size))

  console.log('== 4. remount (switch back): restored, NOT replayed ==')
  const v2 = makeVideo(60)
  const m2 = mountPlayer(props(), v2)
  const resumedAt = T.readPosition(PATH)
  m2.fire('onLoadedMetadata', v2)
  await flush()
  check('remount does NOT call play()', v2.playCalls === 0, 'playCalls=' + v2.playCalls)
  check('remount seeks to the old frame', Math.abs(v2.currentTime - 12.4) < 0.01, 'currentTime=' + v2.currentTime + ' resumeRef=' + resumedAt)
  check('remount stays paused', v2.paused === true, 'paused=' + v2.paused)
  check('memory intact after remount', Math.abs(storedAt() - 12.4) < 0.01, 't=' + storedAt())

  console.log('== 5. user presses play at the restored frame ==')
  let root = null
  const findRoot = (node) => { if (node.props && typeof node.props.onKeyDown === 'function') root = node }
  walk(m2.tree, findRoot)
  if (!root) throw new Error('root keyboard handler not found')
  root.props.onKeyDown({ key: ' ', preventDefault() {} })
  await flush()
  check('pressing space resumes from the restored frame', v2.playCalls === 1, 'playCalls=' + v2.playCalls + ' currentTime=' + v2.currentTime)
  check('resumed playback keeps the old frame', Math.abs(v2.currentTime - 12.4) < 0.01, 'currentTime=' + v2.currentTime)

  console.log('== 6. finished clip: reopens at 0:00, never auto-replays ==')
  v2.currentTime = 59.9
  m2.fire('onEnded', v2)
  m2.unmount()
  check('ended resets the frame to 0', storedAt() === 0, 't=' + storedAt())
  const v3 = makeVideo(60)
  const m3 = mountPlayer(props(), v3)
  m3.fire('onLoadedMetadata', v3)
  await flush()
  check('finished clip does NOT autoplay', v3.playCalls === 0, 'playCalls=' + v3.playCalls)
  check('finished clip starts at 0:00', v3.currentTime === 0, 'currentTime=' + v3.currentTime)
  m3.unmount()

  console.log('== 7. helpers ==')
  check('readPosition unknown file -> null', T.readPosition('E:\\nope.mp4') === null)
  check('readPosition not-read -> null for empty', T.readPosition('') === null)
  check('resumeFrame clamps near the end to 0', T.resumeFrame(59.5, 60) === 0, String(T.resumeFrame(59.5, 60)))
  check('resumeFrame keeps a mid frame', T.resumeFrame(12.4, 60) === 12.4, String(T.resumeFrame(12.4, 60)))
  check('resumeFrame handles unknown duration', T.resumeFrame(12.4, Number.NaN) === 12.4, String(T.resumeFrame(12.4, Number.NaN)))
  check('resumeFrame never negative', T.resumeFrame(-3, 60) === 0, String(T.resumeFrame(-3, 60)))

  console.log('== 8. pruning ==')
  localStorageStub.clear()
  for (let i = 0; i < 70; i += 1) T.rememberPosition('E:\\f' + i + '.mp4', i)
  const memory = T.readMemory()
  const count = Object.keys(memory).length
  check('memory is capped at 60 files', count === 60, 'count=' + count)
  check('newest entry survived', memory['E:\\f69.mp4'] !== undefined)

  console.log('')
  if (failures === 0) console.log('ALL PASS')
  else { console.log(failures + ' FAILURE(S)'); process.exitCode = 1 }
}

main().catch((error) => { console.error('HARNESS ERROR', error); process.exitCode = 1 })
