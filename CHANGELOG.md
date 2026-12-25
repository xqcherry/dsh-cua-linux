# Changelog

All notable changes to this project are documented here.
This project follows [Semantic Versioning](https://semver.org/).

## Unreleased

- Support DSH 0.4.x. Widen the optional `@deepseek-ai/dsh-tools` peer range to include `0.4.0-alpha.1` and later 0.4 releases without dropping 0.1–0.3.

## 0.5.0

- Add declarative desktop and browser workflows with preview, step verification and post-action observations.
- Reuse AT-SPI helpers and CDP connections. Local 2048 benchmarks reduced median plugin execution time by 35% on desktop and 42% in Chromium.
- Keep the workflow deadline active when a stalled producer is the last pending operation on Node 22.
- Ship a tested GitHub Release tarball and SHA-256 checksum. Download both assets and run `sha256sum -c dsh-cua-linux.tgz.sha256` before use.

## 0.4.0

- Target browser tabs and observed elements explicitly, reject stale references and isolate new Chromium profiles.
- Add focused desktop input, state waits, capability probes, input arbitration and dispatch-aware receipts.
- Extend the optional DSH tools peer range to 0.3.x and document service configuration for X11 and Chromium.

## 0.3.0

### X11 desktop overlays

- The translucent upper-right progress card shows the overall task, current CUA step, and result. The new `cua_linux_progress` tool lets an agent set a task title and an optional step count, or report the final outcome.
- X11 clicks and scrolls show a brief “DSH 鼠标接管中” notice at the top of the pointer's monitor. Clicks also show a blue ring and arrow centered on the actual click location.
- The overlays preserve keyboard focus and pass mouse input through. X11 screenshots and action feedback samples temporarily hide them.

The overlays use GTK 3 and Cairo bindings for system Python. On Debian and Ubuntu, install `gir1.2-gtk-3.0` and `python3-gi-cairo`. Set `DSH_CUA_PROGRESS=0` before starting the host to disable the overlays. Existing CUA tools can run without the overlay dependencies.

The right-hand card was confirmed in a DSH Desktop session. The mouse banner and click marker were verified in the X11 smoke test, including exact click position, input pass-through, and screenshot exclusion.

## 0.2.0

- Added AT-SPI window observation and element actions, including Unicode text replacement with read-back verification.
- Added X11 window activation without a click, focus and pointer target checks, and Unicode clipboard paste.
- Window lists now return decimal IDs ready to pass to tools. Screenshots can be attached directly on DSH routes with image input and attachment storage.
- Shortened coordinate-action waits and distinguished visible feedback from confirmation of the intended result.
- Fixed an X11 error handling bug that could terminate the DSH host when a window disappeared during a request.
- Verified GTK controls, WeChat's coordinate fallback, screenshot attachments, and Chromium CDP Unicode form submission.

X11 screenshots capture visible desktop pixels, so overlapping windows can obscure the target. Chrome's address bar can occasionally require a second Return after X11 text entry.

## 0.1.0 — first public release

- Added X11 window discovery, screenshots, mouse and keyboard input for Linux desktops.
- Added Chromium tab navigation, form input, page reading and screenshots over CDP.
- Distinguished verified results from dispatched actions without confirmation.
