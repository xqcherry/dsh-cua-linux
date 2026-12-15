# dsh-cua-linux

[Chinese](README.zh.md)

A Linux (X11 / XWayland) computer-use backend for [DeepSeek Harness](https://github.com/deepseek-ai).

Use Chromium's CDP for web content. For desktop windows, use AT-SPI controls when the application exposes them and X11 screenshots or input for the rest.

## Install

```sh
dsh plugin add xqcherry/dsh-cua-linux
```

Requirements: Linux with an X11 session (or XWayland for X11 clients), Node ≥ 22.18.
AT-SPI tools additionally use system Python 3 with GObject and AT-SPI bindings (Ubuntu/Debian: `python3-gi` and `gir1.2-atspi-2.0`). X11 and CDP tools run without Python.

### Running as a service

Set the service's `DISPLAY` to the intended X11 session (for example, `:1` for TigerVNC), not necessarily the login shell's display. The service needs X authorization and access to the session bus for AT-SPI. If systemd's `PrivateTmp=yes` hides the X socket, keep isolation and add `BindPaths=/tmp/.X11-unix` under `[Service]` on the host. If Chromium is absent from the service PATH, set `Environment=CUA_CHROME=/absolute/path/to/chromium`. Reload systemd and restart the service after editing its drop-in. Run `cua_linux_probe` inside DSH and confirm the intended test window before sending input. Probe availability does not prove physical takeover.

## Tools

| Tool | What it does |
|---|---|
| `cua_linux_probe` | Read-only: session type, X11 sockets, XTEST, `/dev/uinput`, libei, external tools, DevTools protocol and desktop helpers |
| `cua_linux_windows` | Enumerate visible windows: id, WM_CLASS, title, position, size, stacking order |
| `cua_linux_screenshot` | PNG of the whole screen or one window (root capture, cropped — child-window `GetImage` returns black under a compositor) |
| `cua_linux_activate` | Bring the target window forward and confirm focus without clicking or switching browser tabs |
| `cua_linux_observe` | Read a window’s AT-SPI control snapshot and element IDs |
| `cua_linux_element` | Invoke a listed action or replace an editable control’s Unicode text and read it back |
| `cua_linux_paste` | Paste Unicode into a focused window, replacing the system clipboard |
| `cua_linux_click` | Click at window-local coordinates; activates the window first; left/middle/right, repeated |
| `cua_linux_key` | Key combos and named keys (`ctrl+t`, `Return`, `Escape`) |
| `cua_linux_wait` | Wait for window visibility, focus or a control state without activating it |
| `cua_linux_input` | Replace or insert text, preferring a verified control target |
| `cua_linux_type` | ASCII text via XTEST. Non-ASCII is refused explicitly — XTEST cannot produce an IME commit |
| `cua_linux_scroll` | Wheel, vertical or horizontal |
| `cua_browser_launch` | Start a Chromium with `--remote-debugging-port` on an isolated profile |
| `cua_browser_pages` | List page targets with their `targetId` |
| `cua_browser_observe` | List main-document controls with short-lived references |
| `cua_browser_goto` | Navigate and wait for quiescence |
| `cua_browser_fill` | Fill a field through `Input.insertText` — CJK and emoji land directly, no IME, no clipboard |
| `cua_browser_click` | Real mouse events at the element's centre (`dispatchMouseEvent`, not `el.click()`) |
| `cua_browser_key` | Enter / Tab / Escape / Backspace / arrows |
| `cua_browser_read` | `innerText` of a selector, or the whole body |
| `cua_browser_screenshot` | PNG through the render pipeline; works while the window is hidden |

`cua_linux_probe` reports X11, XTEST, AT-SPI, CDP, the progress card and input arbitration separately as `available`, `unavailable` or `unknown`. A listening port alone is not CDP: the probe checks local DevTools version metadata. Helper initialization does not prove a particular app exposes controls or that the card is visible.

### Starting a browser

`cua_browser_launch` reuses a confirmed DevTools endpoint without opening the requested URL. If the port is occupied or its status is uncertain, it refuses to start a process. On a closed port it uses `CUA_CHROME` or searches `PATH` for Chrome, Chromium, Edge or Brave. Each new process gets a private temporary profile (0700). The plugin waits up to 25 seconds for DevTools, requests termination on cancellation or timeout, and attempts profile cleanup when it observes the child exit.

### Selecting a browser tab

Use `cua_browser_observe` to list main-document controls by role, accessible name and state. It returns up to 100 by default (`limit`: 1–200), without field values. Pass exactly one `ref` or CSS `selector` to click or fill. A reference binds the current port, target, document and node for up to two minutes. A new observation of that tab replaces its references. On `STALE_REF`, observe again; there is no selector fallback.

Run `cua_browser_pages` and pass the page’s `targetId` (not its list number) to `observe`, `goto`, `fill`, `click`, `key`, `read` or `screenshot`. An exact ID takes precedence over `tab`; a missing ID returns `TARGET_CLOSED` without fallback. Without an ID, the case-insensitive URL substring `tab` must match exactly one page. Omit both only when there is one page. On `AMBIGUOUS_TAB` or `TAB_NOT_FOUND`, list pages again and select an ID.

`cua_browser_goto` checks the navigation response, waits for a stable, complete document and compares the actual URL to the normalized destination. A redirect or timeout is not confirmed; inspect the reported URL before retrying.

Cancelling a CDP operation interrupts pending requests and polling. Keys and buttons already sent are released where the connection allows. Cancellation does not undo a dispatched action; inspect the page before retrying.

Click and fill require one visible, enabled CSS match. After scrolling, its center must hit the element or a descendant. Fill also requires an editable text field that retains focus.

Type and fill receipts omit the input and read-back text. Desktop and browser screenshots use random temporary PNG names by default, create files with mode 0600 and never overwrite an existing path. Both can return image attachments to compatible models.

**Action receipts.** The response remains `{ ok, result }`. A successful dispatch does not prove the intended effect. Pixel changes, animations, URL changes after a click and DOM mutations are observations only. The progress card distinguishes confirmed, dispatched, refused, partial and failed actions. Observe again before retrying interrupted input.

Window enumeration and capture do not require XTEST. Captures use the current root dimensions, including after a display resize. On disconnect, only read-only X11 requests can retry once. Input is never replayed and old control snapshots must be refreshed.

### Yielding to desktop input

On local X11, activation, pointer actions, key input and paste share a per-user, per-display lock across plugin processes. They require 800 ms of idle time, waiting at most 10 seconds for the lock and idle check. Missing activity signals or takeover return `USER_BUSY`. XScreenSaver measures initial idle; during dispatch XI2 events are compared against expected XTEST events. This is not a guarantee against simultaneous input. Reads, AT-SPI actions and CDP bypass the wait.

For an opt-in, private Xvfb/Cinnamon check, run `scripts/isolated-cinnamon.sh`. The takeover test uses a second synthetic input client, not physical hardware.

## Desktop workflow

Use `cua_linux_wait` with `wid` and `condition: "visible"` or `"focused"` for a window. With a current `snapshot` and `element`, check `focused`, `enabled`, `showing`, `checked`, `selected` or `editable`. Set `expected: false` to wait for the opposite. The read-only wait preserves the snapshot, supports cancellation and returns `WAIT_TIMEOUT` after `timeoutMs` (default 5000, maximum 30000).

For `cua_linux_input`, supply `wid`, `text`, and `mode` (`replace` or `insert`). Prefer a `snapshot` and `element` from observation: both modes read back the result; insert requires an unselected caret. Failed or stale targets never fall back. Without a target, only insert is allowed: printable ASCII uses the focused window, and other text requires `allowClipboard: true` to replace the clipboard. Focused input can replace an existing selection and is reported as dispatched, not verified.

Use `cua_linux_observe` with `name` (substring), `role` (exact) and `interactive: true` (editable or actionable). Both string filters ignore case. `limit` bounds the scan before filtering; check `scanned` and `truncated` before concluding a control is absent. `parentId` is null if the parent was filtered out; `bounds` uses screen coordinates, not window-local input coordinates. Text is off by default. Set `textLimit` to 1–512 characters and check `textTruncated`. Password names and values are excluded.

Run `scripts/isolated-cinnamon.sh --xed` to exercise this workflow in a private Xed session.

Keyboard input binds the initially focused X11 window even without `wid`. Typing preflights all printable ASCII against the keyboard map. A focus change stops further keys. Cancellation stops new keys, clicks and scroll steps while releasing held inputs. Check partial dispatch counts before retrying.

1. List windows with `cua_linux_windows`, then observe the chosen window with `cua_linux_observe`.
2. Pass the returned snapshot and element ID to `cua_linux_element`. Observe again after dispatch. Text replacement distinguishes a match, a mismatch and unavailable read-back. For actions, optionally set `expectState` to `checked`, `selected` or `focused` for a single post-action check. An unavailable or delayed result does not trigger another action.
3. If the window or control is unavailable through AT-SPI, take a screenshot. Image-capable DSH routes with an attachment store can receive the PNG directly. Coordinate actions check the actual pointer target. For keyboard actions pass `wid` to require the target to have focus.
4. X11 samples post-action pixels for up to 400 ms of scheduled waits. Changes are observations and may come from animations. Confirm the intended result before repeating an action.

## Desktop progress card

In an X11 DSH session, the upper-right card displays the session title, current CUA operation, and its result. To set a task title, call `cua_linux_progress` with `action: "start"` and a short `task`. Pass `total` only when the expected number of CUA calls is known. The card dismisses shortly after the DSH turn ends. Use `action: "finish"` to report a task result explicitly.

X11 clicks and scrolls show a short mouse-control banner at the top of the pointer’s monitor. Clicks also show an arrow and ring at the actual click location. These overlays pass through mouse input, leave keyboard focus with the current window, and hide during `cua_linux_screenshot`. Rendering requires GTK 3 and Cairo bindings for system Python (Ubuntu/Debian packages `gir1.2-gtk-3.0` and `python3-gi-cairo`). Set `DSH_CUA_PROGRESS=0` before starting the host to disable it. CUA tools continue to work when rendering dependencies are unavailable.

## Known limits

- **X11 only.** Native Wayland windows ignore XTEST. `cua_linux_probe` reports whether
  `/dev/uinput` or libei are available; a Wayland backend is not implemented yet.
- **Control coverage depends on the application.** Window matching uses the X11 PID and title. An unambiguous window may also match an AT-SPI frame with the same title exposed by a descendant process. The X11 screenshot is cropped from the visible desktop and can include overlapping windows.
- **X11 input uses the system pointer and keyboard focus.** Click and scroll request focus by default if the target is not already focused. `cua_linux_type` takes ASCII. For Unicode use an editable element or `cua_linux_paste` where the app accepts Ctrl+V.
- **New tools need a restart.** The harness does not re-run a plugin's `apply()` for an
  already-loaded bundle, so upgrading the package requires restarting DSH.

## License

MIT
