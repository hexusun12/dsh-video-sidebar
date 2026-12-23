# 侧边栏视频播放（Video sidebar）

在 DSH 右侧边栏里播放对话产出的本地视频：点一下对话里的 `.mp4`，侧边栏就打开播放器，带播放/暂停、拖动进度、快退/快进、截图、音量、全屏。

## 安装

本仓库就是一个 DSH 插件包（`dsh.bundle` 带 `cordis.patch.yml`，`dsh.client` 带浏览器端代码），可以直接从 GitHub 源码安装：

```sh
dsh plugin --profile <profile> add github:hexusun12/dsh-video-sidebar
```

本地开发时也可以 `link:` 安装整个仓库目录（改代码后重启 DSH 生效）。

装完**重启 DSH**：浏览器端代码在启动时装配，不重启看不到播放器。

## 用法

1. 让 DSH 生成/转码出一个视频（录屏、ffmpeg 输出、H3 生成……），文件落在会话工作区里；
2. 在对话里点这个视频的文件引用 / 交付文件芯片（DSH 会把它当作文件预览打开在右侧 Sidebar）；
3. 播放器直接出现在预览面板里，打开即播（浏览器允许自动播放时）。

文件树、其它文件引用里点开的视频同样走这个播放器。

## 支持格式

认领**这 6 种后缀**（大小写不敏感，任意子目录，路径含空格/中文都行）：`.mp4` `.m4v` `.mov` `.webm` `.mkv` `.3gp`。点了这些，打开的就是本播放器。

认领 ≠ 一定能解：能不能出画面由宿主浏览器（Chromium）决定。本机实测（真实文件，经带 `Range` 的 HTTP 流，CDP 驱动 Chromium，判据为 `readyState=4` 且播放时钟推进）：

| 容器 / 后缀 | 实测结果 | 说明 |
| --- | --- | --- |
| `.mp4` / `.m4v` | ✅ 播放 + seek | H.264 + AAC 最稳，多份样本实测通过 |
| `.webm` | ✅ 播放 + seek | VP8、VP9、AV1 都实测通过 |
| `.mov` | ✅ 播放 + seek | H.264/AAC 的 QuickTime 封装 |
| `.mkv` | ✅ 播放 + seek | H.264/AAC 的 Matroska 封装 |
| `.3gp` | ✅ 播放 + seek | H.264/AAC 的 3GPP 封装 |
| `.ogv` | ❌ 不解码 | Chromium 早已移除 Theora；**因此不再认领**，不会开出放不了的 tab |

编码层面的已知边界（Chromium 声明 vs 实测）：

- **H.264 / AAC、VP8、VP9、AV1**：实测可放；
- **H.265/HEVC（`hvc1`/`hev1`）**：本机 Chromium 报支持（依赖 Windows 的 HEVC 解码器），但没有可复现的 HEVC 样本，未实测；解不出时会给出错误提示和转码命令；
- **ProRes、MPEG-4 Part 2（`mp4v`）、Theora**：确实解不了，会在播放器里说明并给出 `ffmpeg` 转 H.264 的命令；
- 不在认领范围的 `.avi` `/` `.flv` `/` `.wmv` `/` `.ts` `/` `.mpg`：仍走 DSH 原生的「不可预览」，本插件不接管。

其它类型的文件完全不受影响：插件只认这 6 种后缀，其余仍由 DSH 原生预览处理。

## 播放器操作

| 操作 | 方式 |
| --- | --- |
| 播放 / 暂停 | 点画面、点 ▶/⏸、空格 或 `K` |
| 快退 / 快进 5 秒 | ⏪ / ⏩ 按钮，或 `←` / `→` |
| 拖动进度 | 底部进度条（HTTP Range，不用等整段下载完） |
| 音量 / 静音 | 音量条 / 静音按钮，或 `↑` / `↓` / `M` |
| 截图 | 相机按钮或 `S`：把当前帧存成 `文件名-时:分:秒.png`（浏览器下载目录） |
| 全屏 | 全屏按钮或 `F` |
| 下载原视频 | 控制条右侧 ⤓ |

**播放位置会被记住。** 切到别的会话再切回来时，视频停在离开时的那一帧等待继续，不会自己从 0:00 重新播放；这是第一次打开这个文件时才会自动开播（首次点开仍然「打开即播」）。看完、播到结尾之后再打开，则从 0:00 暂停等待播放。记忆按文件的绝对路径存在浏览器 `localStorage` 里，最多保留最近 60 个文件。

## 实现

插件是标准 DSH bundle，分 Host / 浏览器两半，零 `@deepseek-ai/*` 运行时依赖：

- **Host 半（`index.js`）**：在宿主 HTTP 服务器上注册两条精确路由
  - `GET /dsh-video-sidebar/resolve?p=<绝对路径>&direct=0|1` —— 登录态鉴权（`connection.requestRejection`），校验"绝对路径 + 视频后缀 + realpath 后仍是普通文件且可读"，返回带 HMAC 令牌的播放地址、大小、文件名与 MIME；
  - `GET /dsh-video-sidebar/stream?p=…&t=…[&d=1]` —— `Accept-Ranges: bytes`，单段 Range 的 `206`/`416`、`HEAD` 支持，`pipeline` 流式回文件（读盘错误只断这一个请求）；令牌对不上或 Host/Origin 围栏不过一律 `403`。
  - DSH 自带没有任何支持 Range 的字节路由（`/api/file` 会把整份文件读进内存、且无 `Accept-Ranges`），所以视频拖动进度必须由插件自己流式提供。
- **浏览器半（`client.js`）**：用 `ctx.sidebarRightTabs.register(...)` 注册一个 `extension` 档、只认领视频后缀的右侧栏 tab 类型（pattern `dsh-resource://file/**/*.{mp4,…}`）。DSH 的"点击文件 → 打开右侧栏"统一走 `openResource(address)`，按"档位 → 匹配 pattern 的长度 → 注册顺序"挑 tab 类型；这个长 pattern 比原生的 `text` 预览（`fallback` 档）和 dsh-better-sidebar 的通用 `dsh-resource://file/**`（`extension` 档）都更长，所以点视频打开的是本播放器，而不是文本编辑器。正文注册在 keyed slot `sidebar.right.pane.tab` 下，从 tab 记录的 `contentId` 拿到地址，用标准 `useResource` 钩子解析成宿主绝对路径，再向 Host 要播放地址。播放位置按宿主绝对路径记在浏览器 `localStorage`（tab body 在会话切换时会被卸载重建，所以位置必须存在组件之外），回到已打开过的文件时定位到旧帧并保持暂停，只有首次打开的文件才自动播放。

## 界面

下图是播放器组件的渲染结果（本地 React 桩件沙箱，非真实 DSH 窗口截图；字体、间距与主题色已按 DSH 的 `--dsw-alias-*` 变量适配）：

![播放器](docs/player.png)
![侧边栏（中文文案）](docs/sidebar-zh.png)

## 验证

- **Host 半**：`node test/host-routes.mjs <某个.mp4>` —— 在假 ctx + 原生 `node:http` 上装载真实 `index.js`，30 项断言覆盖 resolve 元数据、整段流、`Range` 206/后缀 Range/416、`HEAD`、伪造令牌、非视频后缀、不再认领的 `.ogv`、缺文件、相对路径、跨站围栏、`direct=1` 直连地址与 CORS；本机实测全过。
- **浏览器半（播放器交互）**：在 React 桩件沙箱里装 `client.js`，用 CDP 驱动真实 Chromium 跑真实 mp4：`readyState=4`、播放/暂停、拖到 30.8s、±5s 跳转、静音、截图产出 `image/png` Blob、空格快捷键、tab 隐藏时自动暂停、中英文案，均通过。
- **浏览器半（播放记忆）**：`node test/player-memory.mjs` —— 用迷你 React 桩件装载真实 `client.js`（仅多暴露内部函数，不改行为），驱动真实的事件处理器，22 项断言覆盖：首次打开自动播放并记档、播放中写入当前帧、卸载（切走会话）时持久化、重新挂载时不调用 `play()` 且 `currentTime` 回到旧帧并保持暂停、按空格从旧帧继续、播完归零后不再自动重播、`resumeFrame` 的时长钳制/未知时长/负值、记忆上限 60 条；本机实测全过。

## 已知限制

- **桌面壳（`dsh-app://`）**：播放器在 `dsh-app://app/` 页面里用**同源相对 URL** 请求 Host 路由，由 Electron 主进程把 `dsh-app://app/<path>` 转发到 Host 并注入桌面私有 cookie、剥离 `Origin`/`Sec-Fetch-Site`。千万不要改成直连 `http://127.0.0.1:<port>` 的绝对地址：那会变成跨源请求，被 DSH 的 `isTrustedRequest` Origin 围栏直接 `403`（视频完全不能播）。转发保留 `Range` 等请求头，可选拖动。浏览器直接访问 `http://127.0.0.1:<port>` 时同样走相对路径、无此问题。
- **编码**：能播什么由宿主 Chromium 决定，逐格式的实测结论见上面「支持格式」。不在认领列表的容器（`avi/flv/wmv/ts/mpg`）仍走 DSH 原生的「不可预览」。
- **截图**存到浏览器的下载目录，不写回工作区。
- **播放记忆**按绝对路径匹配：文件被移动、改名或换成另一段视频后，旧位置对不上，会退化成从 0:00 暂停等待；清浏览器缓存/换浏览器后记忆也清空。只保留最近播放的 60 个文件。
- 视频超过数 GB 时仍可播（流式），但截图会把当前帧画进内存，属正常开销。

## 卸载

插件页移除本插件并重启 DSH 即可；插件不写任何会话数据、不留缓存文件，唯一的持久痕迹是浏览器 `localStorage` 里的播放位置记忆（键 `dsh-video-sidebar:playback-memory/v1`，需要时清掉即可）。
