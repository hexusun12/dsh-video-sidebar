/**
 * Video sidebar —— browser half.
 *
 * Registers its own right-Sidebar tab TYPE for video suffixes. Every clickable
 * file surface in DSH (a deliverable chip, an inline file reference in the
 * reply, a markdown file link, a tool-row link) funnels into
 * `ctx.sidebarRight.openResource(dsh-resource://file/...)`, which claims an
 * address by ranking tab types; this type's narrow, long pattern outranks the
 * generic `dsh-resource://file/**` claims (DSH's own `text` preview and the
 * editor tab of dsh-better-sidebar), so a click on a video opens this player
 * instead of a text editor.
 *
 * The tab body only knows the tab record's `dsh-resource://file/...` address.
 * It resolves the absolute path through the standard `useResource` hook, asks
 * the Host half for a playable URL, and drives a plain `<video>` element with
 * its own controls: play/pause, ±5 s, a seek slider, mute/volume, screenshot,
 * and fullscreen. The stream URL comes from `/dsh-video-sidebar/resolve`; the
 * byte route supports HTTP Range, so the slider seeks without downloading the
 * whole file.
 *
 * The same player works on a PAIRED REMOTE page (`/pair-app` opened on a phone
 * over the LAN or the desktop's tunnel). Two details make that work:
 *   - `/resolve` is called with the cookieless device credential the remote
 *     plugin's boot patch issued (`sessionStorage['dsh-remote-device']`),
 *     because such a page has no browser-auth cookie; and
 *   - the stream URL it returns is same-origin and relative, so the phone
 *     streams from its own origin instead of dialling the desktop's loopback.
 * Neither touches the desktop page, which keeps the plain cookie path.
 *
 * Playback is remembered per file in `localStorage`. A tab body is unmounted and
 * rebuilt when the user switches to another session, so a returning file re-opens
 * paused at the frame it was left at; only a never-opened file starts by itself.
 *
 * The module follows DSH's browser-plugin contract: no `@deepseek-ai/*`
 * package is imported, React comes from the loader's module table, and every
 * registration is an effect owned by the plugin context.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-video-sidebar',
  factory(require) {
    let React = null
    try {
      React = require('react')
    } catch {
      React = null
    }
    // Without React there is nothing to draw; stay quiet instead of breaking the host.
    if (React === null) return { inject: [], apply() {} }

    const h = React.createElement
    const PKG = '@local/dsh-video-sidebar'
    const NS = 'dsh-video-sidebar'
    /** Tab type identity: `kind` is the tab's discriminator, `id` keys its body registration. */
    const TAB_ID = PKG
    const TAB_KIND = 'video-sidebar'
    const RESOLVE_ROUTE = '/dsh-video-sidebar/resolve'
    /**
     * Suffixes this player claims. Chromium dropped Theora, so `.ogv` (Ogg/Theora)
     * is deliberately absent: claiming it would only open a tab that cannot decode.
     */
    const EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm', 'mkv', '3gp']
    /**
     * One long, narrow address glob. Claims are ranked by band, then by the
     * length of the matched pattern, so this beats the generic
     * `dsh-resource://file/**` claims of DSH's text preview and of the
     * dsh-better-sidebar editor (see the tab-registry README contract).
     */
    const VIDEO_PATTERN = 'dsh-resource://file/**/*.{' + EXTENSIONS.join(',') + '}'
    /**
     * Per-file playback memory, keyed by absolute path.
     *
     * A Sidebar tab body is unmounted when the user switches to another session,
     * so coming back rebuilds the `<video>` element from scratch. A fresh element
     * that simply plays on metadata would restart the clip from 0:00 every time.
     * The store therefore remembers two things per file: that it has been opened,
     * and the frame the user left off at. A remembered file re-opens paused at
     * that frame; only a never-opened file starts playing by itself.
     */
    const MEMORY_KEY = NS + ':playback-memory/v1'
    const MEMORY_KEEP = 60
    /** `@linxin666/dsh-remote-web-ui`: paired-device credential key + header. */
    const DEVICE_STORAGE_KEY = 'dsh-remote-device'
    const DEVICE_HEADER = 'x-dsh-remote-device'

    function readMemory() {
      try {
        const raw = window.localStorage.getItem(MEMORY_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }

    function writeMemory(memory) {
      try {
        window.localStorage.setItem(MEMORY_KEY, JSON.stringify(memory))
      } catch {
        /* private mode or a full quota: memory is a nicety, never break the player */
      }
    }

    /** The stored frame for `filePath`, or `null` when this file was never opened. */
    function readPosition(filePath) {
      if (filePath === '') return null
      const entry = readMemory()[filePath]
      if (!entry || typeof entry !== 'object') return null
      const at = Number(entry.t)
      return Number.isFinite(at) && at >= 0 ? at : null
    }

    /** Record the frame for `filePath` and drop the least recently touched files. */
    function rememberPosition(filePath, at) {
      if (filePath === '') return
      const value = Number(at)
      if (!Number.isFinite(value)) return
      const memory = readMemory()
      memory[filePath] = { t: Math.max(0, value), seen: Date.now() }
      const keys = Object.keys(memory)
      if (keys.length > MEMORY_KEEP) {
        keys.sort((a, b) => (Number(memory[a] && memory[a].seen) || 0) - (Number(memory[b] && memory[b].seen) || 0))
        for (const key of keys.slice(0, keys.length - MEMORY_KEEP)) delete memory[key]
      }
      writeMemory(memory)
    }

    /** Where a re-opened file should appear: its old frame, kept inside the clip. */
    function resumeFrame(at, duration) {
      if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, at)
      if (at >= duration - 1) return 0
      return Math.max(0, Math.min(at, duration - 1))
    }

    const ZH = {
      title: '视频预览',
      preparing: '正在准备播放…',
      loading: '正在加载视频…',
      noPath: '拿不到这个文件的路径',
      notFound: '文件找不到了，可能已被移走或删除',
      denied: '没有权限读取这个文件',
      noServer: '播放服务未就绪。刚安装或刚更新插件的话，请重启 DSH',
      failed: '播放失败',
      decode: '浏览器解不了这个视频的编码（常见于 H.265/HEVC、ProRes）。先用 ffmpeg 转成 H.264 的 mp4 再放：',
      network: '读取视频时网络/磁盘出错',
      aborted: '播放被中断',
      play: '播放',
      pause: '暂停',
      back: '后退 5 秒',
      forward: '快进 5 秒',
      seek: '播放进度',
      mute: '静音',
      unmute: '取消静音',
      volume: '音量',
      shot: '截图',
      fullscreen: '全屏',
      exitFullscreen: '退出全屏',
      download: '下载',
      retry: '重试',
      shotSaved: '截图已保存',
      shotBlocked: '截图失败：浏览器拒绝了画面读取',
      shotFailed: '截图失败',
      now: '当前',
    }

    const EN = {
      title: 'Video preview',
      preparing: 'Preparing playback…',
      loading: 'Loading video…',
      noPath: 'No path for this file',
      notFound: 'File not found — it may have been moved or deleted',
      denied: 'Not allowed to read this file',
      noServer: 'The player service is not ready. Restart DSH after installing or updating the plugin',
      failed: 'Playback failed',
      decode: 'This browser cannot decode the video (often H.265/HEVC or ProRes). Convert it to H.264 first:',
      network: 'Network or disk error while reading the video',
      aborted: 'Playback was aborted',
      play: 'Play',
      pause: 'Pause',
      back: 'Back 5 seconds',
      forward: 'Forward 5 seconds',
      seek: 'Playback position',
      mute: 'Mute',
      unmute: 'Unmute',
      volume: 'Volume',
      shot: 'Screenshot',
      fullscreen: 'Fullscreen',
      exitFullscreen: 'Exit fullscreen',
      download: 'Download',
      retry: 'Retry',
      shotSaved: 'Screenshot saved',
      shotBlocked: 'Screenshot failed: the browser refused to read the frame',
      shotFailed: 'Screenshot failed',
      now: 'Now',
    }

    const FONT = 'var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif)'
    const MONO = 'var(--dsw-font-markdown-code-font-family, ui-monospace, Menlo, Consolas, monospace)'

    /** One stylesheet; media chrome stays dark over the picture in both themes. */
    const CSS = `
.dvs-root{display:flex;flex-direction:column;width:100%;height:100%;min-height:0;background:transparent;font:12px/18px ${FONT}}
.dvs-root:focus{outline:none}
.dvs-stage{position:relative;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000;overflow:hidden}
.dvs-video{display:block;width:100%;height:100%;object-fit:contain;background:#000}
.dvs-center{display:flex;flex:1;min-height:0;align-items:center;justify-content:center;flex-direction:column;gap:10px;padding:24px;text-align:center;color:var(--dsw-alias-label-secondary,#8b8b8b)}
.dvs-center p{margin:0;max-width:520px}
.dvs-spinner{width:26px;height:26px;border-radius:50%;border:2px solid rgba(255,255,255,.28);border-top-color:rgba(255,255,255,.92);animation:dvs-spin .9s linear infinite}
@keyframes dvs-spin{to{transform:rotate(360deg)}}
.dvs-big{position:absolute;left:50%;top:50%;width:60px;height:60px;margin:-30px 0 0 -30px;border:none;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;background:rgba(0,0,0,.48);cursor:pointer;transition:transform .14s ease,background .14s ease;backdrop-filter:blur(8px)}
.dvs-big:hover{transform:scale(1.06);background:rgba(0,0,0,.62)}
.dvs-big:focus-visible{outline:2px solid #fff;outline-offset:3px}
.dvs-big svg{margin-left:3px}
.dvs-overlay{position:absolute;left:0;right:0;bottom:0;display:flex;flex-direction:column;gap:6px;padding:26px 10px 8px;color:#fff;background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.62)) ;opacity:1;transition:opacity .18s ease}
.dvs-root[data-idle="true"] .dvs-overlay{opacity:0}
.dvs-root[data-idle="true"]:hover .dvs-overlay,.dvs-root:focus-within .dvs-overlay{opacity:1}
.dvs-track{position:relative;display:flex;align-items:center;height:14px;cursor:pointer}
.dvs-rail{position:absolute;left:0;right:0;height:3px;border-radius:2px;background:rgba(255,255,255,.28)}
.dvs-buffer{position:absolute;left:0;height:3px;border-radius:2px;background:rgba(255,255,255,.42)}
.dvs-fill{position:absolute;left:0;height:3px;border-radius:2px;background:#fff}
.dvs-knob{position:absolute;width:10px;height:10px;margin-left:-5px;border-radius:50%;background:#fff;opacity:0;transition:opacity .12s ease;pointer-events:none}
.dvs-track:hover .dvs-knob,.dvs-track:focus-within .dvs-knob{opacity:1}
.dvs-range{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.dvs-row{display:flex;align-items:center;gap:2px}
.dvs-btn{flex:none;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);display:flex;align-items:center;justify-content:center;color:inherit;background:transparent;cursor:pointer;transition:background .12s ease}
.dvs-btn:hover{background:rgba(255,255,255,.16)}
.dvs-btn:focus-visible{outline:2px solid #fff;outline-offset:1px}
.dvs-btn:disabled{opacity:.4;cursor:default;background:transparent}
.dvs-time{flex:none;padding:0 6px;font-variant-numeric:tabular-nums;opacity:.9;white-space:nowrap}
.dvs-spacer{flex:1}
.dvs-vol{width:70px;accent-color:#fff;cursor:pointer}
.dvs-meta{display:flex;align-items:center;gap:8px;padding:7px 12px;border-top:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.28));background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-secondary,#8b8b8b)}
.dvs-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary,inherit)}
.dvs-dl{flex:none;display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.28));color:var(--dsw-alias-label-secondary,#8b8b8b);text-decoration:none}
.dvs-dl:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,inherit)}
.dvs-toast{position:absolute;left:50%;bottom:60px;transform:translateX(-50%);padding:5px 12px;border-radius:999px;background:rgba(0,0,0,.72);color:#fff;white-space:nowrap;pointer-events:none}
.dvs-error{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center;color:#ffb4b4;background:rgba(0,0,0,.86)}
.dvs-error b{color:#fff;font-weight:500;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dvs-error code{display:block;max-width:100%;padding:8px 10px;border-radius:var(--dsw-radius-sm,6px);background:rgba(255,255,255,.1);color:#fff;font:11px/17px ${MONO};user-select:all;word-break:break-all;text-align:left}
.dvs-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}
.dvs-action{padding:4px 12px;border-radius:999px;border:.5px solid rgba(255,255,255,.34);background:transparent;color:#fff;cursor:pointer;font:12px/18px ${FONT}}
.dvs-action:hover{background:rgba(255,255,255,.14)}
`

    /** Format seconds as `m:ss` / `h:mm:ss`; empty for an unknown duration. */
    function fmtTime(sec) {
      if (!isFinite(sec) || sec < 0) return ''
      const total = Math.floor(sec)
      const hh = Math.floor(total / 3600)
      const mm = Math.floor((total % 3600) / 60)
      const ss = String(total % 60).padStart(2, '0')
      return hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`
    }

    /** Format byte counts compactly. */
    function fmtSize(bytes) {
      if (!(bytes > 0)) return ''
      if (bytes >= 1 << 30) return (bytes / (1 << 30)).toFixed(2) + ' GB'
      if (bytes >= 1 << 20) return (bytes / (1 << 20)).toFixed(1) + ' MB'
      return Math.max(1, Math.round(bytes / 1024)) + ' KB'
    }

    /** Last path segment of a Windows or POSIX path. */
    function baseName(path) {
      const text = String(path || '')
      const at = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
      return at === -1 ? text : text.slice(at + 1)
    }

    /** A filesystem-safe `name-time.png` stem for a captured frame. */
    function shotName(name, at) {
      const stem = baseName(name).replace(/\.[^.]+$/, '') || 'video'
      const total = Math.max(0, Math.floor(at || 0))
      const hh = String(Math.floor(total / 3600)).padStart(2, '0')
      const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
      const ss = String(total % 60).padStart(2, '0')
      return `${stem}-${hh}-${mm}-${ss}.png`
    }

    /** Whether relative Host URLs need an absolute direct origin.
     *
     * The desktop shell's `dsh-app://app/` page is a custom protocol, but the
     * Electron main process forwards every `dsh-app://app/<path>` request to
     * the Host (with its private desktop cookie). A relative URL therefore
     * stays same-origin and authenticated; an absolute `http://127.0.0.1`
     * URL would be cross-site and rejected by the Host's Origin fence.
     */
    function pageNeedsDirect() {
      try {
        const protocol = new URL(location.href).protocol
        if (protocol === 'dsh-app:') return false
        return !/^https?:$/.test(protocol)
      } catch {
        return false
      }
    }

    /**
     * Credentials to send with `/resolve`, as headers.
     *
     * The page's own cookies are sent by `credentials: 'same-origin'` — that
     * is the desktop case. A PAIRED REMOTE page (`/pair-app` on a LAN address
     * or a tunnel) holds no browser-auth cookie at all: it was served off the
     * device pairing cookie, and `@linxin666/dsh-remote-web-ui`'s boot patch
     * attaches the cookieless device credential as a header on every gated
     * fetch. Read it from `sessionStorage` under the documented key (values
     * are used only for this same-origin call; nothing is logged).
     */
    function remoteDeviceHeaders() {
      const headers = {}
      try {
        const device = window.sessionStorage.getItem(DEVICE_STORAGE_KEY)
        if (typeof device === 'string' && device !== '') headers[DEVICE_HEADER] = device
      } catch {
        /* storage blocked: the cookie path still works on the desktop */
      }
      return headers
    }

    /**
     * Absolute path encoded in a `dsh-resource://file/...` address, when the
     * address already carries one. Relative session paths need the Host's
     * workspace root, so they are left to `useResource`.
     */
    function absolutePathFromAddress(address) {
      if (typeof address !== 'string' || address.indexOf('dsh-resource://file/') !== 0) return ''
      try {
        const end = address.search(/[?#]/)
        const parts = address.slice('dsh-resource://file/'.length, end === -1 ? undefined : end).split('/')
        const scope = parts.shift()
        if (scope === 'absolute') {
          const rest = parts.map(decodeURIComponent).join('/')
          if (/^[A-Za-z]:\//.test(rest) || rest.startsWith('//')) return rest
          return '/' + rest
        }
        if (scope === 'session') {
          parts.shift()
          const rest = parts.map(decodeURIComponent).join('/')
          return /^([A-Za-z]:[\\/]|\/)/.test(rest) ? rest : ''
        }
      } catch {
        return ''
      }
      return ''
    }

    /** One inline glyph from a 16×16 path. */
    function icon(d, size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false },
        h('path', { d, fill: 'currentColor' }))
    }

    const GLYPH = {
      play: 'M5.2 3.2c0-.62.68-1 1.2-.68l7.1 4.8a.8.8 0 0 1 0 1.36l-7.1 4.8c-.52.32-1.2-.06-1.2-.68V3.2Z',
      pause: 'M4.6 3.2h2.3v9.6H4.6zM9.1 3.2h2.3v9.6H9.1z',
      back: 'M7.1 3.4 2.9 8l4.2 4.6V3.4Zm1.4 1.9 2.5 2.7-2.5 2.7h3.4l2.4-2.7-2.4-2.7H8.5Z',
      forward: 'M8.9 3.4 13.1 8 8.9 12.6V3.4Zm-1.4 1.9L5 8l2.5 2.7H4.1L1.7 8l2.4-2.7h3.4Z',
      volume: 'M8 2.6 4.7 5.2H2.2v5.6h2.5L8 13.4V2.6Zm2.6 2.1a4.6 4.6 0 0 1 0 6.6l-.95-1a3.2 3.2 0 0 0 0-4.6l.95-1Zm1.7-1.7a7 7 0 0 1 0 10l-.95-1a5.6 5.6 0 0 0 0-8l.95-1Z',
      mute: 'M8 2.6 4.7 5.2H2.2v5.6h2.5L8 13.4V2.6Zm3 3.3 1.1 1.1L13.2 8l-1.1 1.1 1.1 1.1-1 1-1.1-1.1-1.1 1.1-1-1L10.1 9 9 8l1.1-1.1 1.1-1.1 1-1 1.1 1.1Z',
      shot: 'M2 4.2h2.5L5.7 2.6h4.6l1.2 1.6H14v9.2H2V4.2Zm6 2.3a2.9 2.9 0 1 0 0 5.8 2.9 2.9 0 0 0 0-5.8Z',
      fullscreen: 'M2 2h4.2v1.6H3.6v2.6H2V2Zm7.8 0H14v4.2h-1.6V3.6H9.8V2ZM2 9.8h1.6v2.6h2.6V14H2V9.8Zm10.4 0H14V14H9.8v-1.6h2.6V9.8Z',
      download: 'M7.25 2h1.5v6.2l2.2-2.2 1.06 1.06L8 11.17 3.99 7.06 5.05 6l2.2 2.2V2ZM3 12.5h10V14H3v-1.5Z',
    }

    /**
     * Resolve the tab's file path. The standard `useResource` hook turns the
     * address into the Host's file metadata (`absolutePath`); a plain absolute
     * address is a fallback for previews the resources provider does not serve.
     */
    function useHostFilePath(props, address) {
      const useResource = props.useResource
      const snapshot = typeof useResource === 'function' ? useResource(address) : null
      const status = snapshot && typeof snapshot.status === 'string' ? snapshot.status : 'none'
      const value = snapshot && snapshot.value ? snapshot.value : null
      const absolute = value && typeof value.absolutePath === 'string' ? value.absolutePath : ''
      if (absolute !== '') return { path: absolute, status: 'ready' }
      const encoded = absolutePathFromAddress(address)
      if (encoded !== '') return { path: encoded, status: 'ready' }
      return { path: '', status }
    }

    /** Ask the Host for a Range-capable URL; returns the source state and a retry. */
    function useSource(filePath) {
      const [attempt, setAttempt] = React.useState(0)
      const [source, setSource] = React.useState({ status: 'idle' })
      React.useEffect(() => {
        if (filePath === '') return undefined
        let alive = true
        setSource({ status: 'loading' })
        const url = RESOLVE_ROUTE + '?direct=' + (pageNeedsDirect() ? '1' : '0') + '&p=' + encodeURIComponent(filePath)
        fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: remoteDeviceHeaders() })
          .then((response) => {
            // This marker separates "our route answered" from the SPA fallback answering anything.
            if (response.headers.get('x-dsh-video-sidebar') === null) throw { reason: 'noServer' }
            if (response.ok !== true) {
              throw { reason: response.status === 404 ? 'notFound' : response.status === 401 || response.status === 403 ? 'denied' : 'failed' }
            }
            return response.json()
          })
          .then((data) => {
            if (!alive) return
            if (!data || typeof data.src !== 'string' || data.src === '') throw { reason: 'failed' }
            setSource({
              status: 'ready',
              src: data.src,
              size: Number(data.size) || 0,
              name: typeof data.name === 'string' && data.name !== '' ? data.name : baseName(filePath),
              mime: typeof data.mime === 'string' ? data.mime : 'video/mp4',
            })
          })
          .catch((error) => {
            if (!alive) return
            setSource({ status: 'error', reason: (error && error.reason) || 'noServer' })
          })
        return () => { alive = false }
      }, [filePath, attempt])
      const retry = React.useCallback(() => setAttempt((n) => n + 1), [])
      return [source, retry]
    }

    /** Centered status text for the empty/preparing states. */
    function StatusBlock({ children }) {
      return h('div', { className: 'dvs-center' }, children)
    }

    /** Spinner + label while the URL or the metadata is in flight. */
    function LoadingBlock({ label }) {
      return h(StatusBlock, null,
        h('div', { className: 'dvs-spinner', 'aria-hidden': true }),
        h('p', { role: 'status' }, label))
    }

    /** Error state with an optional ffmpeg hint, retry and open/download escape hatches. */
    function ErrorBlock({ title, message, command, onRetry, retryLabel, openHref, openLabel }) {
      return h('div', { className: 'dvs-error' },
        title ? h('b', { title }, title) : null,
        h('p', { role: 'alert' }, message),
        command ? h('code', null, command) : null,
        h('div', { className: 'dvs-actions' },
          onRetry ? h('button', { className: 'dvs-action', type: 'button', onClick: onRetry }, retryLabel) : null,
          openHref ? h('a', { className: 'dvs-action', href: openHref, target: '_blank', rel: 'noreferrer' }, openLabel) : null))
    }

    /** The playing video plus its controls. */
    function Player({ filePath, src, name, size, mime, visible, t }) {
      const rootRef = React.useRef(null)
      const videoRef = React.useRef(null)
      // Read the memory once per mount: `undefined` is the "not read yet" marker,
      // `null` means "never opened", a number is the frame to come back to.
      const resumeRef = React.useRef(undefined)
      if (resumeRef.current === undefined) resumeRef.current = readPosition(filePath)
      /** Latest position, so an unmount can persist it even mid-playback. */
      const positionRef = React.useRef(0)
      const savedAtRef = React.useRef(0)
      const [state, setState] = React.useState({
        playing: false, at: 0, duration: 0, buffered: 0,
        muted: false, volume: 1, waiting: true, idle: false, error: '',
      })
      const [toast, setToast] = React.useState('')
      const toastTimer = React.useRef(0)
      const idleTimer = React.useRef(0)
      const patch = (next) => setState((current) => Object.assign({}, current, next))

      /** Persist the current frame; throttled while playing, immediate on user intent. */
      const keepPosition = (force) => {
        const now = Date.now()
        if (force !== true && now - savedAtRef.current < 2000) return
        savedAtRef.current = now
        const element = videoRef.current
        const at = element && Number.isFinite(element.currentTime) ? element.currentTime : positionRef.current
        positionRef.current = Math.max(0, Number(at) || 0)
        rememberPosition(filePath, positionRef.current)
      }

      const showToast = (message) => {
        setToast(message)
        clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 2200)
      }
      React.useEffect(() => {
        const persist = () => {
          const element = videoRef.current
          const at = element && Number.isFinite(element.currentTime) ? element.currentTime : positionRef.current
          if (Number.isFinite(at)) rememberPosition(filePath, Math.max(0, Number(at) || 0))
        }
        window.addEventListener('pagehide', persist)
        return () => {
          window.removeEventListener('pagehide', persist)
          // The tab body unmounts on a session switch: keep this frame for the return.
          persist()
          clearTimeout(toastTimer.current)
          clearTimeout(idleTimer.current)
        }
      }, [])

      // A hidden tab (another tab selected, column collapsed) must not keep playing.
      React.useEffect(() => {
        if (visible === false) {
          const element = videoRef.current
          if (element && element.paused === false) element.pause()
        }
      }, [visible])

      /** Hide the overlay while the pointer rests over a playing video. */
      const wake = () => {
        patch({ idle: false })
        clearTimeout(idleTimer.current)
        idleTimer.current = setTimeout(() => {
          const element = videoRef.current
          if (element && element.paused === false) patch({ idle: true })
        }, 2200)
      }

      const play = () => {
        const element = videoRef.current
        if (!element) return
        const promise = element.play()
        if (promise && promise.catch) promise.catch(() => {})
        wake()
      }
      const toggle = () => {
        const element = videoRef.current
        if (!element) return
        if (element.paused) play()
        else element.pause()
      }
      const seekBy = (delta) => {
        const element = videoRef.current
        if (!element) return
        const duration = Number.isFinite(element.duration) ? element.duration : 0
        element.currentTime = Math.max(0, Math.min(duration > 0 ? duration : Infinity, element.currentTime + delta))
        patch({ at: element.currentTime })
        wake()
      }
      const seekTo = (value) => {
        const element = videoRef.current
        if (!element) return
        element.currentTime = value
        patch({ at: value })
      }
      const setVolume = (value) => {
        const element = videoRef.current
        if (!element) return
        const next = Math.max(0, Math.min(1, value))
        element.volume = next
        element.muted = next === 0
        patch({ volume: next, muted: next === 0 })
      }
      const toggleMute = () => {
        const element = videoRef.current
        if (!element) return
        element.muted = !element.muted
        patch({ muted: element.muted })
      }
      const toggleFullscreen = () => {
        const element = rootRef.current
        if (!element) return
        if (document.fullscreenElement) {
          if (document.exitFullscreen) document.exitFullscreen().catch(() => {})
        } else if (element.requestFullscreen) {
          element.requestFullscreen().catch(() => {})
        }
      }
      /** Capture the current frame to a PNG download. */
      const capture = () => {
        const element = videoRef.current
        if (!element) return
        if (!element.videoWidth || !element.videoHeight) {
          showToast(t('shotFailed', ZH.shotFailed))
          return
        }
        const canvas = document.createElement('canvas')
        canvas.width = element.videoWidth
        canvas.height = element.videoHeight
        const context = canvas.getContext('2d')
        if (!context) {
          showToast(t('shotFailed', ZH.shotFailed))
          return
        }
        try {
          context.drawImage(element, 0, 0, canvas.width, canvas.height)
        } catch {
          showToast(t('shotBlocked', ZH.shotBlocked))
          return
        }
        const download = (blob) => {
          if (!blob) {
            showToast(t('shotFailed', ZH.shotFailed))
            return
          }
          const objectUrl = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = objectUrl
          anchor.download = shotName(name, element.currentTime)
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
          setTimeout(() => URL.revokeObjectURL(objectUrl), 10000)
          showToast(t('shotSaved', ZH.shotSaved))
        }
        try {
          canvas.toBlob(download, 'image/png')
        } catch {
          showToast(t('shotBlocked', ZH.shotBlocked))
        }
      }

      const onKeyDown = (event) => {
        if (event.target && event.target.tagName === 'INPUT') return
        const element = videoRef.current
        if (!element) return
        const key = event.key
        if (key === ' ' || key === 'k' || key === 'K') {
          event.preventDefault()
          toggle()
        } else if (key === 'ArrowLeft') {
          event.preventDefault()
          seekBy(-5)
        } else if (key === 'ArrowRight') {
          event.preventDefault()
          seekBy(5)
        } else if (key === 'ArrowUp') {
          event.preventDefault()
          setVolume(element.volume + 0.1)
        } else if (key === 'ArrowDown') {
          event.preventDefault()
          setVolume(element.volume - 0.1)
        } else if (key === 's' || key === 'S') {
          event.preventDefault()
          capture()
        } else if (key === 'm' || key === 'M') {
          event.preventDefault()
          toggleMute()
        } else if (key === 'f' || key === 'F') {
          event.preventDefault()
          toggleFullscreen()
        }
      }

      const duration = isFinite(state.duration) && state.duration > 0 ? state.duration : 0
      const ratio = duration > 0 ? Math.min(1, Math.max(0, state.at / duration)) : 0
      const bufferRatio = duration > 0 ? Math.min(1, Math.max(0, state.buffered / duration)) : 0
      const sizeLabel = fmtSize(size)

      const errorFor = (code) => {
        if (code === 1) return t('aborted', ZH.aborted)
        if (code === 2) return t('network', ZH.network)
        if (code === 4) return t('decode', ZH.decode)
        return t('failed', ZH.failed)
      }

      return h('div', {
        ref: rootRef,
        className: 'dvs-root',
        'data-idle': state.idle ? 'true' : 'false',
        tabIndex: 0,
        role: 'region',
        'aria-label': name,
        onKeyDown,
        onMouseMove: wake,
        onMouseLeave: () => patch({ idle: false }),
      },
        h('div', { className: 'dvs-stage', onClick: toggle },
          h('video', {
            ref: videoRef,
            className: 'dvs-video',
            src: src,
            playsInline: true,
            preload: 'metadata',
            tabIndex: -1,
            onClick: (event) => { event.stopPropagation(); toggle() },
            onLoadedMetadata: (event) => {
              const element = event.currentTarget
              patch({ duration: element.duration || 0, waiting: false })
              const resume = resumeRef.current
              if (typeof resume === 'number') {
                // Opened before: come back to the same frame and stay paused.
                // Switching sessions must never restart a video by itself.
                const target = resumeFrame(resume, element.duration)
                if (target > 0) element.currentTime = target
                positionRef.current = target
                patch({ at: target })
                element.pause()
                return
              }
              // First open: played by a click, so an unmuted start is usually allowed.
              // Mark it seen immediately; a later remount re-opens paused instead.
              rememberPosition(filePath, 0)
              const promise = element.play()
              if (promise && promise.catch) promise.catch(() => {})
            },
            onTimeUpdate: (event) => {
              const element = event.currentTarget
              positionRef.current = element.currentTime || 0
              patch({ at: positionRef.current })
              keepPosition(false)
            },
            onDurationChange: (event) => patch({ duration: event.currentTarget.duration || 0 }),
            onProgress: (event) => {
              const element = event.currentTarget
              if (element.buffered && element.buffered.length > 0) {
                patch({ buffered: element.buffered.end(element.buffered.length - 1) || 0 })
              }
            },
            onPlay: () => {
              patch({ playing: true, waiting: false })
              keepPosition(true)
              wake()
            },
            onPause: () => {
              patch({ playing: false, idle: false })
              keepPosition(true)
            },
            onSeeked: () => keepPosition(true),
            onWaiting: () => patch({ waiting: true }),
            onPlaying: () => patch({ waiting: false }),
            onVolumeChange: (event) => patch({ muted: event.currentTarget.muted, volume: event.currentTarget.volume }),
            onEnded: () => {
              // A finished clip re-opens paused at the start, never auto-replaying.
              positionRef.current = 0
              patch({ playing: false, idle: false, at: 0 })
              rememberPosition(filePath, 0)
            },
            onError: () => patch({ error: errorFor(videoRef.current ? videoRef.current.error && videoRef.current.error.code : 0), waiting: false }),
          }),
          state.error ? h(ErrorBlock, {
            title: name,
            message: state.error,
            command: state.error === t('decode', ZH.decode)
              ? 'ffmpeg -i "' + name + '" -c:v libx264 -c:a aac -movflags +faststart "' + name.replace(/\.[^.]+$/, '') + '-h264.mp4"'
              : '',
            openHref: src,
            openLabel: t('download', ZH.download),
          }) : null,
          !state.error && !state.playing && !state.waiting
            ? h('button', { className: 'dvs-big', type: 'button', onClick: (event) => { event.stopPropagation(); play() }, 'aria-label': t('play', ZH.play) }, icon(GLYPH.play, 22))
            : null,
          !state.error && state.waiting
            ? h('div', { className: 'dvs-spinner', 'aria-hidden': true, style: { position: 'absolute' } })
            : null,
          toast ? h('div', { className: 'dvs-toast', role: 'status' }, toast) : null,
          h('div', { className: 'dvs-overlay', onClick: (event) => event.stopPropagation() },
            h('div', {
              className: 'dvs-track',
              role: 'slider',
              tabIndex: -1,
              'aria-label': t('seek', ZH.seek),
              'aria-valuemin': 0,
              'aria-valuemax': Math.round(duration),
              'aria-valuenow': Math.round(state.at),
              'aria-valuetext': fmtTime(state.at) + (duration > 0 ? ' / ' + fmtTime(duration) : ''),
            },
              h('span', { className: 'dvs-rail' }),
              h('span', { className: 'dvs-buffer', style: { width: bufferRatio * 100 + '%' } }),
              h('span', { className: 'dvs-fill', style: { width: ratio * 100 + '%' } }),
              h('span', { className: 'dvs-knob', style: { left: ratio * 100 + '%' } }),
              h('input', {
                className: 'dvs-range',
                type: 'range',
                min: 0,
                max: duration > 0 ? duration : 1,
                step: 0.01,
                value: duration > 0 ? Math.min(state.at, duration) : 0,
                onChange: (event) => seekTo(Number(event.currentTarget.value)),
                'aria-label': t('seek', ZH.seek),
              })),
            h('div', { className: 'dvs-row' },
              h('button', { className: 'dvs-btn', type: 'button', onClick: toggle, 'aria-label': state.playing ? t('pause', ZH.pause) : t('play', ZH.play) },
                icon(state.playing ? GLYPH.pause : GLYPH.play, 16)),
              h('button', { className: 'dvs-btn', type: 'button', onClick: () => seekBy(-5), 'aria-label': t('back', ZH.back) }, icon(GLYPH.back, 16)),
              h('button', { className: 'dvs-btn', type: 'button', onClick: () => seekBy(5), 'aria-label': t('forward', ZH.forward) }, icon(GLYPH.forward, 16)),
              h('span', { className: 'dvs-time' }, fmtTime(state.at) + (duration > 0 ? ' / ' + fmtTime(duration) : '')),
              h('span', { className: 'dvs-spacer' }),
              h('button', { className: 'dvs-btn', type: 'button', onClick: toggleMute, 'aria-label': state.muted ? t('unmute', ZH.unmute) : t('mute', ZH.mute) },
                icon(state.muted ? GLYPH.mute : GLYPH.volume, 16)),
              h('input', {
                className: 'dvs-vol',
                type: 'range',
                min: 0,
                max: 1,
                step: 0.01,
                value: state.muted ? 0 : state.volume,
                onChange: (event) => setVolume(Number(event.currentTarget.value)),
                'aria-label': t('volume', ZH.volume),
              }),
              h('button', { className: 'dvs-btn', type: 'button', onClick: capture, 'aria-label': t('shot', ZH.shot), title: t('shot', ZH.shot) + ' (S)' }, icon(GLYPH.shot, 16)),
              h('button', { className: 'dvs-btn', type: 'button', onClick: toggleFullscreen, 'aria-label': t('fullscreen', ZH.fullscreen), title: t('fullscreen', ZH.fullscreen) + ' (F)' }, icon(GLYPH.fullscreen, 16)),
              h('a', {
                className: 'dvs-btn',
                href: src,
                download: name,
                'aria-label': t('download', ZH.download),
                title: t('download', ZH.download),
                style: { color: 'inherit' },
              }, icon(GLYPH.download, 16))))),
        h('div', { className: 'dvs-meta' },
          h('span', { className: 'dvs-name', title: name }, name),
          h('span', null, [sizeLabel, mime].filter(Boolean).join(' · '))))
    }

    /** The body for one file address: path resolution, URL minting, and state routing. */
    function VideoView({ address, useResource, visible, t }) {
      const file = useHostFilePath({ useResource }, address)
      const [source, retry] = useSource(file.path)

      if (file.path === '') {
        if (file.status === 'loading') return h(LoadingBlock, { label: t('preparing', ZH.preparing) })
        if (file.status === 'failed') {
          return h(StatusBlock, null, h('p', { role: 'alert' }, t('notFound', ZH.notFound)))
        }
        return h(StatusBlock, null, h('p', { role: 'alert' }, t('noPath', ZH.noPath)))
      }
      if (source.status === 'idle' || source.status === 'loading') {
        return h(LoadingBlock, { label: t('loading', ZH.loading) })
      }
      if (source.status === 'error') {
        const reason = source.reason
        const message = reason === 'notFound'
          ? t('notFound', ZH.notFound)
          : reason === 'denied'
            ? t('denied', ZH.denied)
            : reason === 'noServer'
              ? t('noServer', ZH.noServer)
              : t('failed', ZH.failed)
        return h(ErrorBlock, { title: baseName(file.path), message, onRetry: retry, retryLabel: t('retry', ZH.retry) })
      }
      return h(Player, { key: source.src, filePath: file.path, src: source.src, name: source.name, size: source.size, mime: source.mime, visible, t })
    }

    /** Title for a tab chip: the address's decoded basename. */
    function titleOfAddress(address) {
      const clean = String(address || '').split(/[?#]/)[0]
      const at = clean.lastIndexOf('/')
      const name = at === -1 ? clean : clean.slice(at + 1)
      try {
        return decodeURIComponent(name) || ZH.title
      } catch {
        return name || ZH.title
      }
    }

    /** The tab body: read the file address off the tab record and mount the player. */
    function VideoTabBody(props) {
      const t = typeof props.t === 'function' ? props.t : (key, fallback) => fallback || key
      const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      const tab = info && info.tab ? info.tab : null
      const address = tab && typeof tab.contentId === 'string' ? tab.contentId : ''
      if (address === '') {
        return h(StatusBlock, null, h('p', { role: 'alert' }, t('noPath', ZH.noPath)))
      }
      return h(VideoView, {
        address,
        useResource: props.useResource,
        visible: tab.visible !== false,
        t,
      })
    }

    /** Translator bound to this plugin's locale namespace, with Chinese defaults. */
    function makeTranslator(ctx) {
      const locale = ctx && ctx.locale
      return (key, fallback) => {
        if (locale && typeof locale.t === 'function') {
          try {
            const translated = locale.t(NS + '.' + key) || locale.t(key)
            if (typeof translated === 'string' && translated !== '') return translated
          } catch {
            /* fall through to the built-in default */
          }
        }
        return fallback || key
      }
    }

    /**
     * Register the locale dictionaries, the tab type and its body.
     * @param ctx - client root context carrying slots, locale and sidebarRightTabs.
     */
    function apply(ctx) {
      if (!ctx || !ctx.slots) return
      const t = makeTranslator(ctx)

      // One shared stylesheet for every body instance; the effect removes it on unload.
      ctx.effect(() => {
        const element = document.createElement('style')
        element.setAttribute('data-dsh-video-sidebar', '')
        element.textContent = CSS
        document.head.appendChild(element)
        return () => { element.remove() }
      }, 'dsh-video-sidebar: styles')

      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'dsh-video-sidebar: dictionaries')
      }

      // The tab type: an `extension`-band claim narrow enough to outrank the
      // generic file claims, so a video address opens this player.
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        patterns: [VIDEO_PATTERN],
        priority: 'extension',
        title: (address) => titleOfAddress(address),
      }), 'dsh-video-sidebar: tab type')

      // The body: dispatched by the tab type's id in the right Sidebar's seat.
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
        { name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NS },
        (props) => h(VideoTabBody, Object.assign({}, props, { t })),
      )), 'dsh-video-sidebar: tab body')
    }

    return { inject: ['slots', 'locale', 'sidebarRightTabs'], apply }
  },
})
