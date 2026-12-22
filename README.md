# dsh-cua-linux

[![GitHub Releases](https://img.shields.io/github/v/release/xqcherry/dsh-cua-linux?label=GitHub%20Releases)](https://github.com/xqcherry/dsh-cua-linux/releases)
[![Platform: Linux x64](https://img.shields.io/badge/Platform-Linux%20x64-informational)](#requirements)
[![License: MIT](https://img.shields.io/badge/License-MIT-success.svg)](LICENSE)
[![Node.js ≥ 22.18](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.18-339933.svg)](https://nodejs.org/en)

English | [简体中文](README.zh.md)

A Linux desktop-automation plugin (X11 / XWayland) for [DeepSeek Harness](https://github.com/deepseek-ai): lets an agent see and operate your desktop applications and web pages.

> Status: experimental 0.x. Tools and behavior may change.

> Listed in the community plugin marketplace: [dsh-cua-linux on awesome-dsh-plugin](https://awesome-dsh-plugin.com/p/xqcherry/dsh-cua-linux/)

## Features

- **Desktop channel**: list windows, read AT-SPI control trees, take screenshots, activate windows, click, scroll, press keys, and type text with read-back verification.
- **Browser channel**: observe page controls, fill forms, click, read text and take screenshots through the Chromium DevTools Protocol (CDP). Works whether or not the window is visible.
- **Explicit targeting**: window IDs, control snapshots with element IDs, and short-lived element references. Stale targets are rejected instead of guessing.
- **Interruptible**: input waits for 800 ms of desktop idle time and is mutually exclusive across plugin processes per user and display. Input from you during an action stops it immediately and releases held keys and buttons.
- **Honest receipts**: confirmed, dispatched, not executed, partially dispatched, and failed are kept distinct. Pixel changes, animations and DOM mutations are observations, not proof of success.
- **Privacy**: receipts never echo typed text or clipboard contents; password controls return neither names nor values; screenshots use random names, mode 0600, and never overwrite files.
- **Workflow speedups**: following skydive's optimization approach, multi-step actions run as one declarative workflow that reuses AT-SPI helper processes and CDP connections, observes right after actions, and briefly reuses read-only snapshots to cut model round trips and startup overhead.
- **Optional overlays**: a desktop progress card, plus a takeover notice when clicking or scrolling.

## Requirements

| Item | Notes |
|---|---|
| System | Linux with an X11 session. X11 apps under XWayland work; native Wayland apps are not supported |
| Node.js | ≥ 22.18 |
| DSH | 0.2.x and 0.3.x are supported and covered by the peer range; most recently verified on 0.3.0-rc.2 |
| AT-SPI (optional) | System Python 3 with `python3-gi` and `gir1.2-atspi-2.0` (Debian / Ubuntu names) |
| Progress card (optional) | `python3-gi-cairo`, `gir1.2-gtk-3.0` |
| Browser channel (optional) | Chrome, Chromium, Edge or Brave; Chrome for Testing is recommended. Point `CUA_CHROME` at the executable or put it on `PATH` |

Missing AT-SPI or overlay packages only disable those capabilities; everything else keeps working.

## Install

```sh
dsh plugin add xqcherry/dsh-cua-linux
```

Restart DSH to load or upgrade the plugin. Afterwards, ask the agent to "list the current windows" in chat, or call `cua_linux_probe` to check capability status.

### Running under systemd

Point the service's `DISPLAY` at the desktop session you actually want to operate (for example `:1` for TigerVNC) and make sure the service has X authorization for it; AT-SPI also needs access to the session bus. If the service sets `PrivateTmp=yes`, add `BindPaths=/tmp/.X11-unix` under `[Service]`, otherwise the X11 connection cannot find its socket. When Chromium is not on the service `PATH`, set `Environment=CUA_CHROME=/absolute/path/to/chrome`. After editing, run `systemctl --user daemon-reload && systemctl --user restart dsh`.

## Usage

Just describe the task in plain language in a DSH conversation; the agent picks the tools. For example:

- "List the current desktop windows and take a full screenshot."
- "In xed, rewrite the second paragraph of notes.txt to …"
- "Open this URL, fill in the form, submit it, and tell me what the page says."

Suggested way to collaborate:

1. **Observe before acting.** Desktop tasks should list windows and read a control snapshot before touching a specific element; fall back to screenshot plus coordinates only when no control is exposed.
2. **Trust the receipt, not the click.** When a receipt says "dispatched but not confirmed", have the agent observe again rather than retrying blindly.
3. **Take over at any time.** Move the mouse or press a key on the desktop while the agent is operating and it stops, returning `USER_BUSY`. Check the current state before continuing.

The browser channel launches Chromium with its **own profile** and does not inherit the login state of your everyday browser. To work on a logged-in page, drive the existing window through the desktop channel, or start your everyday browser with `--remote-debugging-port` and let the tools connect to it.

## Tools

### Desktop (X11 / AT-SPI)

| Tool | What it does |
|---|---|
| `cua_linux_probe` | Read-only probe of X11, XTEST, AT-SPI, CDP, progress card and input arbitration (`available` / `unavailable` / `unknown`) |
| `cua_linux_windows` | List visible windows: ID, app name, title, position, size, stacking order |
| `cua_linux_observe` | Read a window's AT-SPI control snapshot and element IDs; filter by name, role or interactivity and optionally read bounded text |
| `cua_linux_element` | Invoke a listed control action, or replace an editable control's Unicode text with read-back verification; `observeAfter: true` re-observes the window in the same call and returns a fresh snapshot (JSON) |
| `cua_linux_flow` | Single-window declarative workflow: `observe` / `act` / `apply` / `watch`; default `preview` validates without dispatching, `mode: "execute"` performs the steps; at most 12 steps, 30 s default timeout, JSON summary |
| `cua_linux_input` | `replace` or `insert` on a chosen control or the focused window, preferring an observed target and verifying by read-back |
| `cua_linux_wait` | Read-only wait for window visibility, focus or a control state; bounded and cancellable |
| `cua_linux_screenshot` | Capture the whole screen or one window as PNG, returned as an image attachment to compatible models |
| `cua_linux_activate` | Bring a window forward and confirm keyboard focus without clicking |
| `cua_linux_click` | Click at a window-local coordinate (left / middle / right, optional repeat) after checking the pointer target |
| `cua_linux_scroll` | Scroll vertically or horizontally at a window-local coordinate |
| `cua_linux_key` | Send key combos or named keys such as `ctrl+t`, `Return`, `Escape` |
| `cua_linux_type` | Type printable ASCII character by character into the focused window |
| `cua_linux_paste` | Paste Unicode into the focused window (replaces the system clipboard) |
| `cua_linux_progress` | Set the progress card's task title and step count, or report the final result |

For Chinese and other non-ASCII text on the desktop use `cua_linux_input`, `cua_linux_element` or `cua_linux_paste`; `cua_linux_type` accepts ASCII only. With a Chinese input method active in the target field, typed ASCII may enter the IME composition instead of landing directly.

With `observeAfter: true`, `cua_linux_element` performs the action and re-observes the window in the same tool call. Its `result` is JSON with `actionStatus`, `verified`, `observationStatus`, `snapshot`, `controls` and `truncated`. The old snapshot is invalidated immediately; if observation fails, is cancelled or the window changes after dispatch, the receipt keeps the dispatch evidence and never sends the input again.

`cua_linux_flow` supports `observe`, `act`, `apply` and `watch`. `apply` accepts `fields` (control-name/text pairs), `enable`, `submit` and `until`; `act` runs explicit steps; `watch` waits for a control state. The default `mode: "preview"` never dispatches input; explicit `mode: "execute"` performs the steps. Each step observes the window and rebinds one unique control (checking name, role, path/PID, parent, editable state and action set), stopping on ambiguity, truncated observations, structural change or unknown state; satisfied fields and checkboxes are skipped, and success evidence must be absent before submit. A workflow has at most 12 steps. Results include `status`, `completed`, `dispatched`, `verified`, `failedStep`, `steps` and `metrics`. Fields are structured data and are never executed as scripts.

A single workflow reuses one AT-SPI helper process; a read-only observation completed within the last 500 ms may be reused once inside that workflow and is invalidated immediately by input, cancellation, window switch, expiry or a window identity change. Click and key tools use a cancellable wait after dispatch based on DOM changes, navigation state and optional expected conditions: it ends early once the condition appears, keeps the original budget when nothing changes, and never re-dispatches input after a timeout.

DSH assembles a tool call's arguments completely before executing it, so this plugin never executes from a partial model argument stream. For result-driven planning, use DSH PTC mode to call these tools step by step inside a program; `lib/flow/stream.js` also provides an optional structured step-stream consumer for hosts that explicitly provide such a stream. Current DSH exposes no such interface, so `cua_linux_flow` and `cua_browser_flow` continue to use static steps.

### Browser (Chromium CDP)

After launching or choosing a page, call `cua_browser_pages` to get a `targetId` and pass it to the other tools. References expire when the page reloads or the node is replaced.

| Tool | What it does |
|---|---|
| `cua_browser_launch` | Start Chromium with a debugging port on an isolated profile; reuses an existing endpoint without navigating |
| `cua_browser_pages` | List pages and their `targetId`s on the debugging port |
| `cua_browser_goto` | Navigate, wait for a stable loaded document, and verify the landing URL |
| `cua_browser_observe` | List main-document controls with role, name, state and references valid for about two minutes |
| `cua_browser_flow` | Single-tab declarative workflow (`fill` / `click` / `key` / `expect`) over one CDP connection; default `preview` validates, `mode: "execute"` dispatches; checks uniqueness each step, invalidates refs after navigation, never re-submits after a disconnect and releases the connection |
| `cua_browser_fill` | Fill a field via `Input.insertText`; CJK and emoji bypass the IME and the clipboard |
| `cua_browser_click` | Send real mouse events to the centre of a uniquely matched, visible, unobstructed element |
| `cua_browser_key` | Send Enter / Tab / Escape / Backspace / arrow keys |
| `cua_browser_read` | Read the text of a selector or the whole page |
| `cua_browser_screenshot` | Capture through the render pipeline, even when the window is hidden or covered |

`cua_browser_flow` binds an explicit `targetId` (or a unique `tab` substring) and reuses one CDP connection for the whole call. Steps support `fill`, `click`, `key` and `expect`; `fill` verifies the field value by read-back, and `expect` waits for a unique visible element, optionally matching a text substring. A workflow has at most 12 steps and defaults to `mode: "preview"` without input; pass `mode: "execute"` to run it. Navigation invalidates old element references, a disconnect never auto-submits again, and the connection is released when the workflow ends.

## Measured performance

The workflow layer follows skydive's optimization approach: multiple model round trips collapse into one declarative workflow, AT-SPI helper processes and CDP connections are reused, actions are observed immediately afterwards, and read-only snapshots are briefly reused inside a workflow.

Real paired runs against a local 2048 game (traditional step-by-step tool calls vs workflow, 20 alternating runs each, both 20/20 successful):

| Scenario | Metric | Step-by-step | Workflow | Change |
|---|---|---:|---:|---:|
| Desktop (isolated Xtigervnc + Cinnamon + GTK3 2048) | Median total time | 1555.83 ms | 1006.44 ms | **-35.31%** |
| Desktop | P95 total time | 1849.32 ms | 1382.38 ms | **-25.25%** |
| Desktop | Tool calls | 11 | 2 | **-81.82%** |
| Desktop | Python helper starts | 11 | 2 | **-81.82%** |
| Desktop | Result bytes | 45,967 B | 1,161 B | **-97.47%** |
| Browser (real headless Chromium + local 2048) | Median total time | 46.17 ms | 26.92 ms | **-41.69%** |
| Browser | P95 total time | 74.29 ms | 34.51 ms | **-53.55%** |
| Browser | Tool calls | 4 | 1 | **-75.00%** |
| Browser | CDP attach/close calls | 4 | 1 | **-75.00%** |
| Browser | CDP requests | 26 | 16 | **-38.46%** |

Notes:

- Among paired runs where both sides succeeded, the median total-time reduction is **37.35%** on desktop and **50.39%** in the browser.
- Timing covers plugin execution only, not real model generation or waiting; fewer tool calls also remove additional round-trip latency once a model is in the loop.
- Desktop AT-SPI requests rose from 11 to 15 because the workflow verifies each step more thoroughly, and browser result bytes rose from 243 to 678 because of the structured JSON summary; both trade small internal work for fewer process/connection starts and lower end-to-end time.
- Reproduce:

```sh
bash scripts/isolated-cinnamon.sh --bench-2048 20
CUA_CHROME=/path/to/chrome node scripts/bench-2048-browser.mjs --runs=20
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DISPLAY` | inherited | The X11 session to operate, e.g. `:1` |
| `CUA_CHROME` | searched on `PATH` | Absolute path to the Chromium executable for the browser channel |
| `DSH_CUA_PROGRESS` | enabled | Set to `0` before starting the host to disable the progress card and takeover overlays |

## Known limits

- **X11 only.** Native Wayland windows ignore XTEST; a Wayland backend is not implemented.
- **Control coverage depends on the application.** AT-SPI matching uses window PID and title. Games, custom-drawn UIs and some Electron apps may expose no controls, leaving only screenshot plus coordinates.
- **Screenshots come from the visible desktop.** Overlapping windows appear in desktop captures; browser-channel screenshots are unaffected.
- **X11 input is global.** Click and scroll bring the target window to the front by default, which takes focus. Keyboard input stays bound to the initially focused window and stops if focus changes.
- **Takeover is not a concurrency guarantee.** Idle checks, the cross-process lock and XI2 comparison catch most mid-action interruptions but cannot eliminate races with simultaneous input.
- **Character-by-character desktop typing is printable ASCII only.** Unicode needs targeted control input or clipboard paste; the browser channel has no such limit.
- **No drag or press-and-hold yet.** Double-click is available as `cua_linux_click` with `count: 2`.
- **Restart DSH after upgrading the plugin.** The host does not re-initialize an already loaded plugin.

## Development

```sh
npm run check                          # per-file syntax check
npm test                               # Node unit tests
python3 -B tests/atspi_test.py         # AT-SPI helper tests

bash scripts/isolated-cinnamon.sh      # private Xvfb/Xtigervnc + Cinnamon: idle wait, cancellation, external input takeover
bash scripts/isolated-cinnamon.sh --xed   # isolated Xed: input, stale references, clipboard ownership
bash scripts/isolated-cinnamon.sh --2048  # isolated GTK3 2048: declarative workflow with real AT-SPI
CUA_CHROME=/path/to/chrome node scripts/check-cdp-form.mjs   # local form in an isolated Chromium
CUA_CHROME=/path/to/chrome node scripts/check-2048-flow.mjs  # isolated Chromium 2048 workflow
```

The isolated scripts need `xauth`, `dbus-run-session`, Cinnamon and either Xvfb or Xtigervnc. The last two open real windows and a browser: run them only in an isolated session or a confirmed test environment, never against your daily desktop.

`index.js` handles tool registration, argument validation and receipts. `lib/` is split by channel (`x11.js`, `atspi.py`, `cdp.js`) plus verification, arbitration, progress and related modules. `tests/` holds unit tests and `scripts/` holds real-session smoke scripts.

## License

[MIT](LICENSE)

The early desktop and browser channels come from [ethanrise/dsh-cua-linux](https://github.com/ethanrise/dsh-cua-linux) (MIT); this repository substantially rewrites and extends them.
