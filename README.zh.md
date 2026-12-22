# dsh-cua-linux

[![Release](https://img.shields.io/github/v/release/xqcherry/dsh-cua-linux)](https://github.com/xqcherry/dsh-cua-linux/releases/latest)
[![Node.js ≥ 22.18](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.18-339933.svg)](#快速开始)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · [已收录至社区插件市场](https://awesome-dsh-plugin.com/p/xqcherry/dsh-cua-linux/) · [下载](https://github.com/xqcherry/dsh-cua-linux/releases/latest) · [更新日志](CHANGELOG.md)

让 DeepSeek Harness（DSH）在 Linux 上操作桌面应用和 Chromium 网页。你可以用自然语言让它查看窗口、截图、填写表单并核对结果。

## 快速开始

需要 Node.js ≥ 22.18 和 DSH 0.2.x 或 0.3.x。桌面操作支持 X11 和 XWayland 下的 X11 应用，不支持原生 Wayland 窗口。

```sh
dsh plugin add xqcherry/dsh-cua-linux
```

安装或升级后重启 DSH，试着说：

> 列出当前窗口，告诉我哪些应用可以读取控件。先不要点击或输入。

如果找不到目标，让 DSH 调用 `cua_linux_probe` 检查可用能力。

## 使用要点

- **桌面**：优先按控件名称操作。应用未暴露控件时，可用截图和坐标定位。桌面截图会包含遮挡目标的窗口。
- **浏览器**：新启动的 Chromium 使用独立配置，不继承日常浏览器的登录状态。操作前先确认目标标签页。
- **多步任务**：`cua_linux_flow` 和 `cua_browser_flow` 默认只预览。确认目标后，使用 `mode: "execute"` 执行。
- **接管与重试**：插件检测到你移动鼠标或按键时会停止后续桌面输入。遇到 `USER_BUSY` 或「已派发但未确认」时，先检查当前状态，避免重复提交。

## 按需配置

| 功能 | 配置 |
|---|---|
| 桌面控件（AT-SPI） | Debian / Ubuntu 安装 `python3-gi` 和 `gir1.2-atspi-2.0` |
| 浏览器（CDP） | 将 Chromium 放入 `PATH`，或用 `CUA_CHROME` 指定可执行文件的绝对路径 |
| 进度浮层 | Debian / Ubuntu 安装 `python3-gi-cairo` 和 `gir1.2-gtk-3.0`；设 `DSH_CUA_PROGRESS=0` 可关闭 |

通过 systemd 运行时，确保服务的 `DISPLAY` 指向目标桌面，并能访问该会话的 X11 套接字、授权信息和会话总线。

## 工作流性能

本地 2048 测试，每种方式各运行 20 次。下表为分步调用 → 工作流，仅统计插件执行时间，不含模型耗时。

| 场景 | 耗时中位数 | 工具调用次数 |
|---|---:|---:|
| 桌面（GTK 3） | 1,556 → 1,006 ms（−35%） | 11 → 2 |
| 浏览器（无头 Chromium） | 46.2 → 26.9 ms（−42%） | 4 → 1 |

[测试记录与复现方法](ROADMAP.md)

<details>
<summary>展开工具清单（桌面 15 项，浏览器 10 项）</summary>

**桌面（X11 / AT-SPI）**

| 用途 | 工具 |
|---|---|
| 检查环境与窗口 | `cua_linux_probe`、`cua_linux_windows`、`cua_linux_activate`、`cua_linux_screenshot` |
| 读取、操作和等待控件 | `cua_linux_observe`、`cua_linux_element`、`cua_linux_wait` |
| 鼠标与键盘 | `cua_linux_click`、`cua_linux_scroll`、`cua_linux_key`、`cua_linux_type` |
| 文本输入与剪贴板粘贴 | `cua_linux_input`、`cua_linux_paste` |
| 工作流与进度提示 | `cua_linux_flow`、`cua_linux_progress` |

**浏览器（Chromium CDP）**

| 用途 | 工具 |
|---|---|
| 启动、列出标签页和导航 | `cua_browser_launch`、`cua_browser_pages`、`cua_browser_goto` |
| 观察、读取和截图 | `cua_browser_observe`、`cua_browser_read`、`cua_browser_screenshot` |
| 填表、点击和按键 | `cua_browser_fill`、`cua_browser_click`、`cua_browser_key` |
| 多步工作流 | `cua_browser_flow` |

</details>

[工具定义](index.js) · [MIT 许可](LICENSE)

本项目基于 [ethanrise/dsh-cua-linux](https://github.com/ethanrise/dsh-cua-linux)（MIT）重写和扩展。
