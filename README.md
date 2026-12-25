# dsh-cua-linux

[![Release](https://img.shields.io/github/v/release/xqcherry/dsh-cua-linux)](https://github.com/xqcherry/dsh-cua-linux/releases/latest)
[![Node.js ≥ 22.18](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.18-339933.svg)](#quick-start)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[简体中文](README.zh.md) · [Listed on the community plugin marketplace](https://awesome-dsh-plugin.com/p/xqcherry/dsh-cua-linux/) · [Download](https://github.com/xqcherry/dsh-cua-linux/releases/latest) · [Changelog](CHANGELOG.md)

Control Linux desktop apps and Chromium pages from DeepSeek Harness (DSH). Ask DSH to inspect windows, take screenshots, fill forms, and verify the results.

## Quick start

Requires Node.js ≥ 22.18 and DSH 0.2.x, 0.3.x, or 0.4.x. Desktop actions support X11 apps on X11 or XWayland, not native Wayland windows.

```sh
dsh plugin add xqcherry/dsh-cua-linux
```

Restart DSH after installing or upgrading, then try:

> List my open windows and tell me which apps expose accessible controls. Don't click or type yet.

If the target is missing, ask DSH to run `cua_linux_probe` to check available capabilities.

## Choose how to interact

| Task | Approach | What to expect |
|---|---|---|
| Use an open desktop app | Locate the window and named controls, then fall back to screenshots and coordinates if needed. | Desktop screenshots include windows covering the target. |
| Fill a form or read a web page | Select a Chromium tab via CDP. | Newly launched browsers use a separate profile without your usual logins. |

**Preview multi-step tasks.** By default, `cua_linux_flow` and `cua_browser_flow` validate targets without sending input. Use `mode: "execute"` once you have checked the target.

**Check before retrying.** The plugin stops further desktop input when it detects your mouse or keyboard activity. After `USER_BUSY` or an unverified dispatch, check the current state to avoid duplicate submissions.

## Optional setup

| Feature | Setup |
|---|---|
| Desktop controls (AT-SPI) | On Debian / Ubuntu, install `python3-gi` and `gir1.2-atspi-2.0`. |
| Browser (CDP) | Put Chromium on `PATH` or set `CUA_CHROME` to its absolute executable path. |
| Progress overlay | On Debian / Ubuntu, install `python3-gi-cairo` and `gir1.2-gtk-3.0`. Set `DSH_CUA_PROGRESS=0` to disable it. |

For systemd services, point `DISPLAY` at the target desktop and grant access to its X11 socket, X authorization, and session bus.

## Workflow performance

Local 2048 tasks, individual calls → workflow. Each method ran 20 times, excluding model latency. Results vary by hardware, load and task.

| Scenario | Median time | Tool calls |
|---|---:|---:|
| Desktop (GTK 3) | 1,299 → 893 ms (−31%) | 11 → 2 |
| Browser (headless Chromium) | 46.2 → 26.9 ms (−42%) | 4 → 1 |

The workflow path follows skydive's optimization ideas: fewer tool round trips, reused AT-SPI helpers and CDP connections, immediate post-action observation, and short-lived read-only snapshot reuse inside a workflow. See [Optimization notes](docs/optimization.md) for what changed and why.

Desktop: 20/20 successful for both methods. [Optimization notes](docs/optimization.md) · [Reproduce](docs/benchmark.md) · [Report](docs/desktop-2048/report.md) · [Raw samples](docs/desktop-2048/samples.json)

## Tool reference

<details>
<summary>View all tools (15 desktop, 10 browser)</summary>

**Desktop (X11 / AT-SPI)**

| Purpose | Tools |
|---|---|
| Inspect environment and windows | `cua_linux_probe`, `cua_linux_windows`, `cua_linux_activate`, `cua_linux_screenshot` |
| Inspect, interact with and wait for controls | `cua_linux_observe`, `cua_linux_element`, `cua_linux_wait` |
| Mouse and keyboard | `cua_linux_click`, `cua_linux_scroll`, `cua_linux_key`, `cua_linux_type` |
| Text input and clipboard paste | `cua_linux_input`, `cua_linux_paste` |
| Workflows and progress | `cua_linux_flow`, `cua_linux_progress` |

**Browser (Chromium CDP)**

| Purpose | Tools |
|---|---|
| Launch, list tabs and navigate | `cua_browser_launch`, `cua_browser_pages`, `cua_browser_goto` |
| Inspect, read and capture | `cua_browser_observe`, `cua_browser_read`, `cua_browser_screenshot` |
| Fill, click and press keys | `cua_browser_fill`, `cua_browser_click`, `cua_browser_key` |
| Multi-step workflows | `cua_browser_flow` |

</details>

[Tool definitions](index.js) · [MIT license](LICENSE)

Rewritten and extended from [ethanrise/dsh-cua-linux](https://github.com/ethanrise/dsh-cua-linux) (MIT).
