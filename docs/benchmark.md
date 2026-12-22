# 桌面 2048 基准 · Desktop 2048 benchmark

[中文主页](../README.zh.md) · [English README](../README.md) · [优化说明 / Optimization notes](optimization.md) · [Report](desktop-2048/report.md) · [Raw samples](desktop-2048/samples.json) · [Environment](desktop-2048/environment.json)

这是一次固定任务的对比，不是整个桌面或模型的提速承诺。使用真实的 GTK 3 测试窗口、Cinnamon 和 AT-SPI，直接调用插件注册的工具，不启动 DSH 对话或调用模型。

This compares two ways to complete **one task**, not general desktop or model performance. The harness calls the registered plugin tools against a real GTK 3 fixture via AT-SPI in Cinnamon. No DSH session or API key is required.

## 只复算公开报告 · Check the published numbers

从包含本指南的源码版本运行。只需 Git 和 Node.js ≥ 22.18，无需桌面或 npm 依赖。旧版 v0.5.0 只提供汇总，没有这份逐轮报告。

Use the source revision containing this guide, not the release tarball. For offline verification after cloning, only Node.js ≥ 22.18 is needed. The original v0.5.0 benchmark produced aggregates only.

```sh
git clone https://github.com/xqcherry/dsh-cua-linux.git
cd dsh-cua-linux
node scripts/verify-desktop-report.mjs docs/desktop-2048
```

校验器从逐轮记录重算并核对 JSON 和 Markdown。它能检查计算是否一致，不能证明采样来源。公开样本来自新一轮测试，不是对旧数据的补录。

The verifier checks arithmetic and consistency, not provenance. These are new measurements, not reconstructed historical samples. The environment records the base Git revision and hashes of the local benchmark scripts, fixture and lockfile used for the run.

## 在自己的机器上跑 · Run it yourself

以下为 Debian / Ubuntu 系命令。建议使用测试虚拟机，安装 Cinnamon 会引入桌面组件。已测环境见上方链接。测试本身用普通用户运行，脚本会创建独立显示器、临时 HOME 和会话总线。

Debian / Ubuntu example. Installing Cinnamon brings in desktop components, so a test VM is preferable. Run the benchmark as a regular user. The wrapper creates a private display, temporary home and session bus.

```sh
sudo apt-get install cinnamon tigervnc-standalone-server xauth x11-utils util-linux \
  dbus-daemon at-spi2-core python3-gi gir1.2-gtk-3.0 gir1.2-atspi-2.0
npm ci
bash scripts/isolated-cinnamon.sh --2048
bash scripts/isolated-cinnamon.sh --bench-2048 20
node scripts/verify-desktop-report.mjs benchmark-results
```

- 先确认预检输出三项 PASS。脚本优先选 Xvfb，否则使用 Xtigervnc。找不到控件时，确认系统 Python 能加载 GTK 和 AT-SPI：`/usr/bin/python3 -c 'from gi.repository import Gtk, Atspi'`。
- 默认执行 20 对、40 次任务。输出目录必须不存在；再次测试可指定新目录，如 `bash scripts/isolated-cinnamon.sh --bench-2048 20 benchmark-results-2`。路径相对仓库根目录。
- Check for three PASS lines before timing. Xvfb takes priority if installed; otherwise the wrapper uses Xtigervnc. For missing controls, check the system Python imports above and the AT-SPI bus package.
- Each of 20 pairs contains two attempts. Use a fresh output directory for every run (optional third argument, relative to the repository root). Share all four output files, including failures. Do not publish desktop logs.

## 测试口径 · Method

每次先重置游戏，填写固定玩家名、勾选自动保存、开始游戏、左移和右移各一次。分步组逐次观察和操作，工作流组调用两次 `cua_linux_flow`（`apply`、`act`）。每对轮换先后顺序 AB、BA，不剔除首轮。

Each attempt starts from a reset game. Both methods enter a fixed player name, enable autosave, start, then move left and right once. The baseline observes and acts step by step; the workflow uses two calls. Order alternates AB/BA without discarding the first pair.

- **计时 / Timing** — `totalMs` 从开始执行到结束，包含调用之间的轮询等待；`pluginMs` 仅累计工具调用。启动、重置、最终验收均在计时外。Total time includes between-call polling; plugin time sums the tool calls only. Neither includes startup, reset or the final independent check.
- **成功 / Success** — 工具执行无异常，且独立读回玩家名、勾选状态、移动次数 2 和 16 格棋盘（至少两个正数）。Both execution and final checks must pass. The board check tests shape and occupancy, not exact tile positions.
- **统计 / Statistics** — 每组只对成功样本取中位数和 P95（升序第 ⌈0.95n⌉ 项）。README 降幅为 `100 × (1 − median(workflow) / median(baseline))`，使用未舍入值。另列双方都成功的逐对降幅中位数。Per-mode statistics use successful attempts only. The reduction of medians differs from the median of paired reductions. Negative means slower for time; missing comparisons are N/A.
- **失败 / Failures** — 失败保留在分母和原始记录中。检查 `executionError` 与 `verificationError`。完成采样但有失败时仍写报告并以非零状态退出；启动或重置失败则中止，不给出完整报告。Failed attempts count toward failure rates. Completed batches with failures return nonzero after export; setup or reset failures abort the batch. No speed threshold is enforced.

[Runner](../scripts/bench-2048-desktop.mjs) · [GTK fixture](../scripts/fixtures/gtk2048.py) · [Statistics](../scripts/desktop-report.mjs) · [Summary JSON](desktop-2048/summary.json)

## 如何解读本次数据 · Reading this run

两组均成功 20/20。任务耗时中位数从 1,299.20 ms 降至 893.32 ms（−31.24%），逐对降幅中位数为 36.79%。工具调用和辅助进程启动次数均从 11 降至 2，但 AT-SPI 请求从 11 增至 15。此前约 35% 的结果来自另一次运行，没有可供复算的逐轮数据。

Both methods succeeded 20/20 times. Median task time fell by 31.24%, while the median of per-pair reductions was 36.79%. Calls and helper starts fell from 11 to 2, but AT-SPI requests rose from 11 to 15. The earlier ~35% figure was a different run without published per-attempt data.

不用项目统计代码也可以复算主指标。To recalculate the headline independently from the repository root:

```sh
python3 - <<'PY'
import json
from statistics import median
with open('docs/desktop-2048/samples.json') as f:
    rows = json.load(f)['samples']
def time_ms(mode):
    return median(r['totalMs'] for r in rows if r['mode'] == mode and r['success'])
a, b = time_ms('baseline'), time_ms('workflow')
print(f'{a:.2f} ms -> {b:.2f} ms; reduction: {100 * (1 - b/a):.2f}%')
PY
```
