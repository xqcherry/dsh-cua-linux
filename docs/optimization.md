# 工作流优化说明 · Workflow optimization notes

[中文 README](../README.zh.md) · [English README](../README.md) · [基准复现指南](benchmark.md) · [桌面实测报告](desktop-2048/report.md) · [逐轮数据](desktop-2048/samples.json)

## 中文

### 目标

在不降低操作准确率的前提下：

- 减少模型与工具之间的往返次数。
- 降低桌面和浏览器小任务的固定启动成本。
- 减少重复观察、重复等待和大体积控件快照的传输。
- 保留目标校验、操作后验证、取消、用户接管和失败不重放等安全边界。

优化思路参考了 skydive：把多步操作合并为声明式工作流，复用执行进程与连接，动作后立即观察，并在工作流内短期复用只读快照。

### 做了什么

1. **声明式工作流**
   - `cua_linux_flow` 支持 `observe`、`act`、`apply`、`watch`，默认 `preview`，最多 12 步，默认总超时 30 秒。
   - `cua_browser_flow` 支持 `fill`、`click`、`key`、`expect`，默认 `preview`，最多 12 步，默认总超时 30 秒。
   - 步骤在插件内部完成校验、定位、派发、等待和验证，一次调用返回结构化摘要，而不是让模型逐步调用多个工具。
   - 结构定义与编译在 [workflow.js](../lib/flow/workflow.js)；桌面执行在 [engine.js](../lib/flow/engine.js)；浏览器执行在 [browser.js](../lib/flow/browser.js)。

2. **统一执行层**
   - [surface.js](../lib/flow/surface.js) 管理窗口快照表、窗口身份和重新观察；[engine.js](../lib/flow/engine.js) 统一观察、定位、派发、读回和回执。
   - 现有桌面工具和工作流共享同一套校验、取消和回执逻辑。工作流只进入一次桌面队列，不在内部递归调用已注册工具。
   - 控件重新绑定会校验名称、角色、路径/PID、父级、可编辑状态和动作集；歧义、截断或结构变化会在派发前停止。

3. **AT-SPI 辅助进程复用**
   - [atspi.py](../lib/atspi.py) 新增 `--persistent` 逐行 JSON 模式；[atspi.js](../lib/atspi.js) 通过 `createAtspiSession` / `withAtspiSession` 在工作流内复用一个 Python 进程。
   - 避免每次观察或控件操作都重新启动 Python 并初始化 GObject/AT-SPI。
   - 进程断线时只重试一次明确的只读请求；写入请求不会重放，而是标记为派发结果未知。原有单次启动路径继续保留。

4. **CDP 连接复用与文档身份**
   - [browser.js](../lib/flow/browser.js) 在整个浏览器工作流内复用一个 CDP 连接和标签页绑定。
   - 每步检查文档身份与目标唯一性；导航后旧元素引用失效；连接断开或超时不会自动重复提交；结束时释放连接。

5. **动作后观察与短期快照复用**
   - `cua_linux_element` 的 `observeAfter` 把动作和重新观察放在同一次工具调用、同一个桌面队列任务内完成。
   - 工作流内部的只读观察可在 500 ms 内单次复用；遇到输入、取消、窗口切换、过期或窗口身份变化时失效。
   - 这减少了重复观察，避免把长期有效的控件引用误当成最新界面。

6. **过滤观察、跳过已满足操作与内部等待**
   - 工作流按目标名称和角色过滤观察，只处理当前步骤需要的控件，减少整棵控件树的序列化和传输。
   - 字段已经等于目标文本、复选框已经勾选时跳过操作；状态未知时停止。
   - 字段读回、复选框状态、菜单项出现和提交成功证据都在工作流内部等待并验证，不再让模型逐轮轮询。

7. **CDP 自适应等待**
   - [cdp.js](../lib/cdp.js) 的 `watchWait` 根据 DOM 变化、导航状态或显式预期条件等待。
   - 条件出现时提前结束；没有变化时保留原等待预算；可取消，超时后不会再次点击或按键。

### 为什么能提速

- **模型往返成本**：分步调用需要多次模型决策、工具参数生成和结果回传；工作流把这些步骤合并为一次调用。2048 桌面任务工具调用从 11 次降到 2 次，浏览器任务从 4 次降到 1 次。
- **进程和连接启动成本**：小任务的主要固定开销来自 Python/AT-SPI 初始化和 WebSocket/CDP attach。桌面任务 Python 启动从 11 次降到 2 次，浏览器任务 CDP attach/close 从 4 次降到 1 次。
- **重复观察和数据传输成本**：按目标过滤观察、短期快照复用以及跳过已满足操作，减少了重复 AT-SPI 查询和大段 JSON 回传。桌面任务返回内容从 45,967 B 降到 1,161 B。
- **等待成本**：原本需要模型多次调用 `observe` / `wait` 的状态确认，改为工作流内部轮询和独立验证；浏览器点击/按键后的自适应等待在条件满足时提前返回。

### 实测结果

#### 桌面端：隔离 Xtigervnc + Cinnamon + 真实 GTK 3 2048

每组 20 次配对运行（AB/BA 交替），两组均成功 20/20。完整数据见 [桌面实测报告](desktop-2048/report.md) 和 [逐轮样本](desktop-2048/samples.json)。

| 指标 | 传统分步 | 工作流 | 中位数变化 |
|---|---:|---:|---:|
| 总耗时中位数 | 1299.20 ms | 893.32 ms | **-31.24%** |
| 总耗时 P95 | 1596.61 ms | 1204.12 ms | **-24.58%** |
| 工具调用次数 | 11 | 2 | **-81.82%** |
| Python 辅助进程启动 | 11 | 2 | **-81.82%** |
| AT-SPI 请求数 | 11 | 15 | +36.36% |
| 返回内容字节数 | 45,967 B | 1,161 B | **-97.47%** |

双方均成功的逐对样本中，总耗时降幅中位数为 **36.79%**。

#### 浏览器端：真实 headless Chromium + 本地 2048 页面

每组 20 次配对运行，两组均成功 20/20。

| 指标 | 传统分步 | 工作流 | 中位数变化 |
|---|---:|---:|---:|
| 总耗时中位数 | 46.2 ms | 26.9 ms | **-42%** |
| 工具调用次数 | 4 | 1 | **-75%** |
| CDP attach/close 次数 | 4 | 1 | **-75%** |
| CDP 请求数 | 26 | 16 | **-38.46%** |
| 返回内容字节数 | 243 B | 678 B | +179.01% |

浏览器端耗时包含工具执行内的 DOM 等待，不包含模型生成和模型等待；实际接入模型后，减少工具调用还会额外减少往返延迟。

### 取舍与边界

- 桌面端 AT-SPI 请求数由 11 增至 15，因为工作流内部执行了更细的逐步观察、等待和独立验证；换来的是更少的工具调用和更少的 Python 进程启动，总耗时仍显著下降。
- 浏览器端返回字节数由 243 B 增至 678 B，因为返回了结构化工作流摘要；但 CDP 连接和请求次数更少，总耗时下降。
- 基准只衡量插件执行耗时，不包含模型生成、模型等待、启动、重置和最终独立验收；结果会随硬件、负载和具体任务变化，不能视为所有桌面或网页任务的普遍提速承诺。
- 测试使用仓库内确定性 2048 测试窗口/页面，不代表所有应用；真实 DSH 宿主会话内的端到端耗时未包含在基准中。
- 优化没有放宽安全约束：默认 `preview` 不派发输入，目标歧义或观察截断会停止，写入超时/断线不会重放，操作结果仍需读回或独立条件确认。

### 复现

```sh
# 桌面预检与配对基准（需要隔离 X11 + Cinnamon + GTK 3 + AT-SPI）
bash scripts/isolated-cinnamon.sh --2048
bash scripts/isolated-cinnamon.sh --bench-2048 20
node scripts/verify-desktop-report.mjs benchmark-results

# 浏览器 2048 工作流与配对基准
CUA_CHROME=/path/to/chrome node scripts/check-2048-flow.mjs
CUA_CHROME=/path/to/chrome node scripts/bench-2048-browser.mjs --runs=20
```

基准实现：[bench-2048-desktop.mjs](../scripts/bench-2048-desktop.mjs)、[bench-2048-browser.mjs](../scripts/bench-2048-browser.mjs)；测试夹具：[gtk2048.py](../scripts/fixtures/gtk2048.py)、[2048.html](../scripts/fixtures/2048.html)。

---

## English

### Goals

Without weakening correctness:

- Reduce model–tool round trips.
- Cut fixed startup cost for short desktop and browser tasks.
- Reduce repeated observations, polling and large control-tree payloads.
- Preserve pre-dispatch validation, post-action verification, cancellation, user takeover and no-replay-on-unknown guarantees.

The workflow execution path follows skydive's optimization ideas: collapse multi-step operations into a declarative workflow, reuse helper processes and connections, observe immediately after actions, and briefly reuse read-only snapshots inside a workflow.

### What changed

1. **Declarative workflows**
   - `cua_linux_flow` supports `observe`, `act`, `apply` and `watch`, defaults to `preview`, allows at most 12 steps and defaults to a 30 s timeout.
   - `cua_browser_flow` supports `fill`, `click`, `key` and `expect` with the same limits.
   - Validation, targeting, dispatch, waiting and verification run inside the plugin and return one structured summary.
   - Compilation lives in [workflow.js](../lib/flow/workflow.js); desktop execution in [engine.js](../lib/flow/engine.js); browser execution in [browser.js](../lib/flow/browser.js).

2. **Unified execution layer**
   - [surface.js](../lib/flow/surface.js) owns the snapshot table, window identity and re-observation; [engine.js](../lib/flow/engine.js) shares observe, resolve, dispatch and verification across existing tools and workflows.
   - A workflow enters the desktop queue once and never recursively calls registered tools.
   - Control rebinding verifies name, role, path/PID, parent, editable state and action set; ambiguity, truncation or structural change stops before dispatch.

3. **AT-SPI helper reuse**
   - [atspi.py](../lib/atspi.py) adds a line-delimited `--persistent` mode; [atspi.js](../lib/atspi.js) reuses one Python helper per workflow via `createAtspiSession` / `withAtspiSession`.
   - This avoids restarting Python and re-initializing GObject/AT-SPI on every observation or control action.
   - A disconnect retries a read-only request at most once; writes are marked dispatch-unknown and never replayed. The original single-shot path remains available.

4. **CDP connection and document binding reuse**
   - [browser.js](../lib/flow/browser.js) keeps one CDP connection and tab binding for the whole browser workflow.
   - Every step checks document identity and target uniqueness; navigation invalidates old references; disconnects and timeouts never auto-retry a submission; the connection closes at the end.

5. **Post-action observation and short-lived snapshot reuse**
   - `cua_linux_element` with `observeAfter` performs the action and re-observes in the same tool call and desktop queue task.
   - Read-only workflow observations can be reused once within 500 ms; input, cancellation, window switch, expiry or a window identity change invalidates them.
   - This avoids both duplicate observations and treating a long-lived element reference as a fresh UI.

6. **Filtered observations, skipping satisfied operations and internal waits**
   - Workflow steps observe by target name and role instead of transferring the whole control tree.
   - Fields already holding the requested text and checkboxes already checked are skipped; unknown state stops.
   - Field read-back, checkbox state, menu-item appearance and submission evidence are waited for and verified inside the workflow rather than through extra model turns.

7. **Adaptive CDP waits**
   - `watchWait` in [cdp.js](../lib/cdp.js) waits on DOM changes, navigation state or an explicit condition.
   - It returns early when the condition appears, keeps the original budget when nothing changes, is cancellable and never re-dispatches input after a timeout.

### Why it is faster

- **Model round trips**: step-by-step calls require repeated model decisions, argument generation and result handoffs; a workflow collapses them into one call. The desktop 2048 task falls from 11 to 2 tool calls, and the browser task from 4 to 1.
- **Process and connection startup**: short tasks are dominated by Python/AT-SPI initialization and WebSocket/CDP attach. Python helper starts fall from 11 to 2 on desktop and CDP attach/close calls from 4 to 1 in the browser.
- **Repeated observation and payload cost**: filtered observations, short-lived snapshot reuse and skipping satisfied operations cut duplicate AT-SPI queries and large JSON results. Desktop result bytes fall from 45,967 B to 1,161 B.
- **Waiting**: model-driven `observe` / `wait` polling becomes internal workflow waiting and verification; adaptive browser waits return as soon as a condition is observed.

### Measured results

#### Desktop: isolated Xtigervnc + Cinnamon + real GTK 3 2048

20 paired runs (AB/BA order), both methods successful 20/20. Full data: [desktop report](desktop-2048/report.md) and [raw samples](desktop-2048/samples.json).

| Metric | Step-by-step | Workflow | Median change |
|---|---:|---:|---:|
| Median total time | 1299.20 ms | 893.32 ms | **-31.24%** |
| P95 total time | 1596.61 ms | 1204.12 ms | **-24.58%** |
| Tool calls | 11 | 2 | **-81.82%** |
| Python helper starts | 11 | 2 | **-81.82%** |
| AT-SPI requests | 11 | 15 | +36.36% |
| Result bytes | 45,967 B | 1,161 B | **-97.47%** |

The median per-pair total-time reduction across successful pairs is **36.79%**.

#### Browser: real headless Chromium + local 2048 page

20 paired runs, both methods successful 20/20.

| Metric | Step-by-step | Workflow | Median change |
|---|---:|---:|---:|
| Median total time | 46.2 ms | 26.9 ms | **-42%** |
| Tool calls | 4 | 1 | **-75%** |
| CDP attach/close calls | 4 | 1 | **-75%** |
| CDP requests | 26 | 16 | **-38.46%** |
| Result bytes | 243 B | 678 B | +179.01% |

Browser timing includes DOM waiting inside tool execution, but excludes model generation and model waiting; fewer tool calls also remove extra round-trip latency once a model is in the loop.

### Trade-offs and limits

- Desktop AT-SPI requests rise from 11 to 15 because each workflow step observes, waits and verifies more thoroughly; tool calls and helper starts still drop sharply, and total time falls.
- Browser result bytes rise from 243 B to 678 B because of the structured workflow summary, while CDP connections and requests fall and total time drops.
- Benchmarks measure plugin execution only, excluding model generation/waiting, startup, reset and final independent verification. Results depend on hardware, load and task and are not a universal promise for every desktop or web task.
- Tests use deterministic in-repo 2048 fixtures, not arbitrary applications; end-to-end time inside a real DSH host session is not included.
- Safety constraints are unchanged: `preview` never dispatches, ambiguous or truncated observations stop, writes are never replayed after timeout/disconnect, and results still require read-back or independent confirmation.

### Reproduce

```sh
# Desktop precheck and paired benchmark (isolated X11 + Cinnamon + GTK 3 + AT-SPI)
bash scripts/isolated-cinnamon.sh --2048
bash scripts/isolated-cinnamon.sh --bench-2048 20
node scripts/verify-desktop-report.mjs benchmark-results

# Browser 2048 workflow and paired benchmark
CUA_CHROME=/path/to/chrome node scripts/check-2048-flow.mjs
CUA_CHROME=/path/to/chrome node scripts/bench-2048-browser.mjs --runs=20
```

Benchmark code: [bench-2048-desktop.mjs](../scripts/bench-2048-desktop.mjs), [bench-2048-browser.mjs](../scripts/bench-2048-browser.mjs); fixtures: [gtk2048.py](../scripts/fixtures/gtk2048.py), [2048.html](../scripts/fixtures/2048.html).
