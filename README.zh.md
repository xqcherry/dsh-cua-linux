# dsh-cua-linux

[![GitHub Releases](https://img.shields.io/github/v/release/xqcherry/dsh-cua-linux?label=GitHub%20Releases)](https://github.com/xqcherry/dsh-cua-linux/releases)
[![Platform: Linux x64](https://img.shields.io/badge/Platform-Linux%20x64-informational)](#要求)
[![License: MIT](https://img.shields.io/badge/License-MIT-success.svg)](LICENSE)
[![Node.js ≥ 22.18](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.18-339933.svg)](https://nodejs.org/en)

[English](README.md) | 简体中文

给 [DeepSeek Harness](https://github.com/deepseek-ai) 的 Linux 桌面操作插件（X11 / XWayland）：让 agent 看见并操作你的桌面应用与网页。

> 状态：0.x 实验阶段，工具与行为可能调整。

> 已上架社区插件市场：[dsh-cua-linux · awesome-dsh-plugin](https://awesome-dsh-plugin.com/p/xqcherry/dsh-cua-linux/)

## 特性

- **桌面通道**：列出窗口、读取 AT-SPI 控件树、截图、激活窗口、点击、滚动、按键、输入文本并读回校验。
- **浏览器通道**：通过 Chromium DevTools Protocol（CDP）观察网页控件、填表、点击、读取正文、截图；不依赖窗口是否可见。
- **精确寻址**：窗口 ID、控件快照加元素 ID、短期元素引用；目标失效或快照过期会明确拒绝，不会猜一个候选。
- **可中断**：输入前等待桌面空闲 800 ms，按用户和显示器跨进程互斥；操作中途检测到你的输入会立即停止，并释放已按下的键和按钮。
- **如实的回执**：区分已确认、已派发、未执行、部分派发与失败。画面变化、动画和 DOM 突变只作为观察证据，不等于操作成功。
- **隐私**：回执不回显输入原文和剪贴板内容；密码控件的名称和值不返回；截图随机命名、权限 0600、不覆盖已有文件。
- **工作流提速**：参考 skydive 的优化思路，把多步操作合并为一次声明式工作流，复用 AT-SPI 辅助进程与 CDP 连接，动作后立即观察并短期复用只读快照，减少模型往返与启动开销。
- **可选浮层**：桌面进度卡，以及点击、滚动时的接管提示。

## 要求

| 项 | 说明 |
|---|---|
| 系统 | Linux，X11 会话；XWayland 下的 X11 应用也可用。原生 Wayland 应用不支持 |
| Node.js | ≥ 22.18 |
| DSH | 支持 0.2.x 与 0.3.x；最近在 0.3.0-rc.2 上验证 |
| AT-SPI（可选） | 系统 Python 3 与 `python3-gi`、`gir1.2-atspi-2.0`（Ubuntu / Debian 包名） |
| 进度卡（可选） | `python3-gi-cairo`、`gir1.2-gtk-3.0` |
| 浏览器通道（可选） | Chrome、Chromium、Edge 或 Brave；推荐 Chrome for Testing。通过 `CUA_CHROME` 指定路径，或放进 `PATH` |

AT-SPI 和进度卡的依赖缺失时，只有对应能力不可用，其余工具照常工作。

## 安装

```sh
dsh plugin add xqcherry/dsh-cua-linux
```

安装或升级后重启 DSH 才会加载新插件。重启后可以在对话里让 agent「列出当前窗口」，或调用 `cua_linux_probe` 查看各项能力状态。

### 在 systemd 服务中运行

把服务的 `DISPLAY` 指向真正要操作的桌面会话（例如 TigerVNC 的 `:1`），并确保服务有该会话的 X 授权；AT-SPI 还需要能访问会话总线。如果服务开启了 `PrivateTmp=yes`，在 `[Service]` 下加一行 `BindPaths=/tmp/.X11-unix`，否则 X11 连接会找不到套接字。Chromium 不在服务 `PATH` 中时，设置 `Environment=CUA_CHROME=/绝对路径/chrome`。改完执行 `systemctl --user daemon-reload && systemctl --user restart dsh`。

## 使用

在 DSH 对话里直接用自然语言描述任务即可，agent 会自行选择工具。例如：

- 「列一下当前桌面的窗口，截个全屏」
- 「在 xed 里把 notes.txt 的第二段改成……」
- 「打开这个网址，把表单填好并提交，告诉我结果」

建议的协作方式：

1. **先观察再动手。** 桌面任务先列窗口、读控件快照，再对具体元素操作；读不到控件时再退回截图加坐标。
2. **以回执为准。** 回执说「已派发但未确认」时，让 agent 重新观察，不要直接重试。
3. **随时接管。** agent 操作期间你在桌面里动一下鼠标或按一个键，它会停下来并返回 `USER_BUSY`。被中断后先确认当前状态。

浏览器通道默认启动一个**独立 profile** 的 Chromium，不继承你日常浏览器的登录状态。要操作已登录的网页，可以用桌面通道操作现有窗口，或让日常浏览器带 `--remote-debugging-port` 启动后再让工具连接。

## 工具

### 桌面（X11 / AT-SPI）

| 工具 | 作用 |
|---|---|
| `cua_linux_probe` | 只读探测：X11、XTEST、AT-SPI、CDP、进度卡、输入仲裁的状态（available / unavailable / unknown） |
| `cua_linux_windows` | 列出可见窗口：ID、程序名、标题、位置、尺寸、叠放顺序 |
| `cua_linux_observe` | 读取窗口的 AT-SPI 控件快照与元素 ID，可按名称、角色、可交互筛选，按需读取限定长度正文 |
| `cua_linux_element` | 触发控件动作，或替换可编辑控件的 Unicode 文本并读回校验；`observeAfter: true` 时在同一调用内重新观察窗口并返回新快照（JSON） |
| `cua_linux_flow` | 单窗口声明式工作流：`observe` / `act` / `apply` / `watch`；默认 `preview` 只读校验，`mode: "execute"` 才派发；最多 12 步、默认总超时 30 秒，返回 JSON 摘要 |
| `cua_linux_input` | 对指定控件或焦点窗口执行 `replace` / `insert`，优先用观察结果并读回校验 |
| `cua_linux_wait` | 只读等待窗口可见、聚焦或控件状态成立，支持超时与取消 |
| `cua_linux_screenshot` | 截取整屏或指定窗口，PNG 可返回给支持图像的模型 |
| `cua_linux_activate` | 把窗口提到前台并确认键盘焦点，不点击 |
| `cua_linux_click` | 在窗口内坐标点击（左 / 中 / 右键，可多次），点击前校验指针落点 |
| `cua_linux_scroll` | 在窗口内坐标处垂直或水平滚动 |
| `cua_linux_key` | 发送组合键或命名按键，如 `ctrl+t`、`Return`、`Escape` |
| `cua_linux_type` | 向焦点窗口逐字输入可打印 ASCII |
| `cua_linux_paste` | 向焦点窗口粘贴 Unicode（会改写系统剪贴板） |
| `cua_linux_progress` | 设置进度卡的任务标题和总步数，或报告最终结果 |

中文等非 ASCII 文本在桌面上走 `cua_linux_input`、`cua_linux_element` 或 `cua_linux_paste`；`cua_linux_type` 只接受 ASCII。目标输入框开着中文输入法时，直接键入的 ASCII 可能进入输入法候选串。

`cua_linux_element` 传入 `observeAfter: true` 时，动作和重新观察在同一次工具调用内完成，`result` 为 JSON，包含 `actionStatus`、`verified`、`observationStatus`、`snapshot`、`controls`、`truncated`。旧快照立即失效；动作已派发后观察失败、取消或窗口变化都会保留派发证据，不会再次输入。

`cua_linux_flow` 支持 `observe`、`act`、`apply` 和 `watch`。`apply` 接受 `fields`（控件名与文本对）、`enable`、`submit`、`until`；`act` 接受显式步骤；`watch` 等待控件状态。默认 `mode: "preview"` 不派发输入，显式 `mode: "execute"` 才执行。每一步独立观察并重新绑定唯一控件（校验名称、角色、路径/PID、父级、可编辑状态和动作集），目标歧义、观察被截断、控件结构变化或状态未知时停止；已满足的字段和复选框会跳过，提交前要求成功证据不存在。单次最多 12 步。结果包含 `status`、`completed`、`dispatched`、`verified`、`failedStep`、`steps` 和 `metrics`。字段只作为结构化数据处理，不会作为脚本执行。

单次工作流会复用一个 AT-SPI 辅助进程；500 ms 内刚完成的只读观察可供工作流单次复用，遇到输入、取消、窗口切换、过期或窗口身份变化立即失效。点击和按键工具在动作后使用基于 DOM 变化、导航状态和预期条件的可取消等待：条件出现时提前结束，无变化时保留原等待预算，超时不会重复派发。

当前 DSH 在工具执行前已完整组装参数，插件不会从模型的部分参数流提前执行。需要按结果动态规划时，可使用 DSH 的 PTC 模式在程序内逐步调用这些工具；`lib/flow/stream.js` 另提供可选的结构化步骤流消费器，供明确提供步骤流的宿主适配。当前 DSH 未暴露该接口，因此 `cua_linux_flow` 与 `cua_browser_flow` 继续使用静态步骤。

### 浏览器（Chromium CDP）

启动或指定目标页后，用 `cua_browser_pages` 取得 `targetId`，再把它传给其余工具；引用在页面重新加载或节点被替换后失效。

| 工具 | 作用 |
|---|---|
| `cua_browser_launch` | 在独立 profile 上启动带调试端口的 Chromium；端口已有服务时复用且不导航 |
| `cua_browser_pages` | 列出调试端口上的页面与 `targetId` |
| `cua_browser_goto` | 导航，等待文档加载稳定，并核对实际落地地址 |
| `cua_browser_observe` | 读取主文档控件的角色、名称、状态及有效期约两分钟的引用 |
| `cua_browser_flow` | 单标签页声明式工作流（`fill` / `click` / `key` / `expect`），同一 CDP 连接；默认 `preview` 校验，`mode: "execute"` 才派发；每步检查唯一性，导航后旧引用失效，断线不重提，结束释放连接 |
| `cua_browser_fill` | 通过 `Input.insertText` 填写输入框，中文和 emoji 不经过输入法、不占剪贴板 |
| `cua_browser_click` | 向唯一匹配、可见、未遮挡的元素中心发送真实鼠标事件 |
| `cua_browser_key` | 发送 Enter / Tab / Escape / Backspace / 方向键 |
| `cua_browser_read` | 读取指定选择器或整页正文 |
| `cua_browser_screenshot` | 经渲染管线截图，窗口隐藏或被遮挡时也可用 |

`cua_browser_flow` 绑定 `targetId`（或唯一的 `tab` 子串），一次调用复用一个 CDP 连接。步骤支持 `fill`、`click`、`key` 和 `expect`；`fill` 读回校验字段值，`expect` 等待唯一可见元素出现并可选匹配文本子串。最多 12 步，默认 `mode: "preview"` 不派发输入，显式 `mode: "execute"` 才执行；导航后旧元素引用失效，连接断开不会自动重复提交，连接在工作流结束时释放。

## 性能实测

工作流执行层参考 skydive 的优化思路：把多次模型往返合并为一次声明式工作流，复用 AT-SPI 辅助进程与 CDP 连接，动作后立即观察，并在工作流内短期复用只读快照。

以下为本地 2048 小游戏的真实配对测试（传统分步工具调用 vs 工作流，各 20 次交替运行，双方均 20/20 成功）：

| 场景 | 指标 | 传统分步 | 工作流 | 提升 |
|---|---|---:|---:|---:|
| 桌面（隔离 Xtigervnc + Cinnamon + GTK3 2048） | 总耗时中位数 | 1555.83 ms | 1006.44 ms | **-35.31%** |
| 桌面 | 总耗时 P95 | 1849.32 ms | 1382.38 ms | **-25.25%** |
| 桌面 | 工具调用次数 | 11 | 2 | **-81.82%** |
| 桌面 | Python 辅助进程启动 | 11 | 2 | **-81.82%** |
| 桌面 | 返回内容 | 45,967 B | 1,161 B | **-97.47%** |
| 浏览器（真实 headless Chromium + 本地 2048） | 总耗时中位数 | 46.17 ms | 26.92 ms | **-41.69%** |
| 浏览器 | 总耗时 P95 | 74.29 ms | 34.51 ms | **-53.55%** |
| 浏览器 | 工具调用次数 | 4 | 1 | **-75.00%** |
| 浏览器 | CDP 连接建立/关闭 | 4 | 1 | **-75.00%** |
| 浏览器 | CDP 请求数 | 26 | 16 | **-38.46%** |

说明：

- 双方均成功的配对样本中，桌面端总耗时中位数降幅为 **37.35%**，浏览器端为 **50.39%**。
- 测试只统计插件执行耗时，不包含真实模型生成与等待时间；接入模型后，工具调用减少还会进一步降低往返延迟。
- 桌面端 AT-SPI 请求数由 11 增至 15（工作流内部逐步验证更细），浏览器端返回字节数由 243 增至 678（结构化 JSON 摘要）；换来的是更少的进程与连接启动，以及更低的端到端耗时。
- 复现：

```sh
bash scripts/isolated-cinnamon.sh --bench-2048 20
CUA_CHROME=/path/to/chrome node scripts/bench-2048-browser.mjs --runs=20
```

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DISPLAY` | 继承宿主 | 要操作的 X11 会话，如 `:1` |
| `CUA_CHROME` | 在 `PATH` 中查找 | 浏览器通道使用的 Chromium 可执行文件绝对路径 |
| `DSH_CUA_PROGRESS` | 开启 | 设为 `0` 后重启宿主，关闭桌面进度卡与提示浮层 |

## 已知限制

- **只支持 X11。** 原生 Wayland 窗口收不到 XTEST 事件；Wayland 后端尚未实现。
- **控件覆盖取决于应用。** AT-SPI 按窗口 PID 和标题匹配，自绘界面、游戏和部分 Electron 应用可能读不到控件，只能退回截图加坐标。
- **截图取自可见桌面。** 目标窗口被其他窗口遮挡时会拍进遮挡内容；浏览器通道的截图不受此影响。
- **X11 输入是全局的。** 点击和滚动默认会先把目标窗口提到前台，会抢走焦点；键盘输入会绑定开始时的焦点窗口，焦点变化即停止。
- **接管不是并发保证。** 空闲检测、跨进程锁和 XI2 事件比对能发现大多数中途接管，但不能保证消除同时输入的竞态。
- **桌面逐字输入只支持可打印 ASCII。** Unicode 需要走控件定向输入或剪贴板粘贴；浏览器通道不受限。
- **暂无拖拽和长按。** 双击可用 `cua_linux_click` 的 `count: 2`。
- **升级插件后需要重启 DSH。** 宿主不会对已加载的插件重新执行初始化。

## 开发

```sh
npm run check                          # 逐文件语法检查
npm test                               # Node 单元测试
python3 -B tests/atspi_test.py         # AT-SPI 辅助程序测试

bash scripts/isolated-cinnamon.sh      # 私有 Xvfb/Xtigervnc + Cinnamon：空闲等待、取消、外部输入接管
bash scripts/isolated-cinnamon.sh --xed   # 独立 Xed：输入、失效引用、剪贴板所有者
bash scripts/isolated-cinnamon.sh --2048  # 独立 GTK3 2048：声明式工作流与真实 AT-SPI
CUA_CHROME=/path/to/chrome node scripts/check-cdp-form.mjs   # 独立 Chromium 本地表单
CUA_CHROME=/path/to/chrome node scripts/check-2048-flow.mjs  # 独立 Chromium 2048 工作流
```

隔离脚本需要 `xauth`、`dbus-run-session`、Cinnamon，以及 Xvfb 或 Xtigervnc。后两个脚本会打开真实窗口和浏览器，请只在隔离会话或已确认的测试环境中运行，不要指向日常桌面。

`index.js` 负责工具注册、参数校验与回执；`lib/` 按通道拆分为 `x11.js`、`atspi.py`、`cdp.js` 及验证、仲裁、进度等模块；`tests/` 与 `scripts/` 分别存放单元测试和实机冒烟脚本。

## 许可

[MIT](LICENSE)

桌面与浏览器通道的早期版本来自 [ethanrise/dsh-cua-linux](https://github.com/ethanrise/dsh-cua-linux)（MIT），本仓库在此基础上做了较大幅度的重写与扩展。
