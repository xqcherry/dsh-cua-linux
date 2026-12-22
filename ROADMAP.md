# dsh-cua-linux 分阶段改进路线图

2026-12-19 · 状态：阶段 1A 至 4 已完成 · 后续：Turbo 工作流改造（阶段 0–1 已完成）与物理输入验收

目标：让 DeepSeek Harness 在 Linux Mint / Cinnamon 的 X11 桌面上选对目标、及时停手、如实报告结果。已有工具能解决的问题，优先修好，不另加工具。

## 下次会话从这里开始

1. 阅读 [AGENTS.md](AGENTS.md)，核对分支、远端与 HEAD。已确认 Linux fork 为 xqcherry/dsh-cua-linux，插件入口为 index.js。
2. 对照[上游基线 0.3.0 / c5acb6f](https://github.com/ethanrise/dsh-cua-linux/tree/c5acb6fba94363c4d4391f0d566b9a2f7e88c040)、近期提交及 BACKLOG。以文末交接记录区分隔离实测、模拟测试和未验证项。
3. 接管已有一项实测：VNC 客户端在连续输入中途移动鼠标，在 42/405 处中断且内容一致。剩余优先项：连续点击期间的接管、DSH 界面取消、物理键鼠接管。未获得同意前不要操作日常桌面。
4. 用户实测：DSH 0.3.0-rc.2，TigerVNC DISPLAY=:1；宿主保留 PrivateTmp，绑定 `/tmp/.X11-unix`。临时软链已清理，浏览器需指定 CUA_CHROME。物理会话另行确认。

## 2026-12-19 · Turbo 工作流改造

- [x] **阶段 0 最小性能基线**：`scripts/bench-observe-after.mjs` 默认使用模拟 AT-SPI 后端，场景为观察窗口 → 操作控件 → 重新观察 → 操作第二个控件 → 确认结果；不记录控件正文、输入正文或截图。20 次配对中基线与 `observeAfter` 候选均 20/20 成功、均派发 2 次；工具调用 5 → 3，观察次数 3 → 3，辅助进程启动 5 → 5（进程复用属于阶段 5）。模拟后端总耗时中位数在约 0.11–0.13 ms 区间且两种模式接近，仅用于配对流程验证，不代表真实桌面延迟。
- [x] **阶段 1 `observeAfter`**：`cua_linux_element` 新增可选参数，默认 false 保持旧回执；启用后在同一桌面队列任务内完成动作与重新观察，返回 `actionStatus`、`verified`、`observationStatus`、`snapshot`、`controls`、`truncated`，默认不带控件正文。旧快照立即失效；观察失败、取消、窗口变化均保留派发证据且不重试。`tests/observe-after.test.mjs` 9 项通过；中英文 README 与工具描述已同步。
- [x] **阶段 2 统一执行层**：新增 `lib/flow/surface.js`（快照表、窗口身份校验、观察与重新绑定入口）和 `lib/flow/engine.js`（观察、控件状态读取、动作派发、`observeAfter` 与回执）。`cua_linux_observe`、`cua_linux_wait`、`cua_linux_element`、`cua_linux_input` 改为调用共享执行函数；23 个工具、旧参数与回执保持不变。`tests/flow-surface.test.mjs` 覆盖快照过期、替换、窗口变化、缺失身份和 16 项上限。
- [x] **阶段 3 声明式工作流**：新增 `cua_linux_flow`（`observe` / `act` / `apply` / `watch`；默认 `preview`，单窗口 AT-SPI，最多 12 步，整体超时 30 秒）。`lib/flow/workflow.js` 只做结构化编译与校验；`lib/flow/controls.js` 要求唯一控件、拒绝截断；`lib/flow/metrics.js` 记录观察/派发/验证次数。执行前检查取消与窗口身份，`apply` 的 `until` 必须是提交前不存在的新证据；字段读回、复选框状态与提交证据分别记录。`tests/workflow.test.mjs` 12 项通过，总工具数 24。
- [x] **阶段 4 控件重新绑定与独立后置条件**：`lib/flow/controls.js` 新增 `bindingOf` / `rebindControl`，绑定名称、角色、路径/PID、父级身份、可编辑状态和动作集；`checked` 等预期状态变化允许，结构属性变化、重名、截断、失联立即停止。工作流跳过已满足的字段和复选框，状态未知直接停止；字段回读、复选框状态、菜单项出现和 `until` 新证据均通过独立观察确认。`tests/flow-controls.test.mjs` 与 `tests/workflow.test.mjs` 覆盖歧义零派发、属性变化停止、重复控件停止、虚假成功拒绝。
- [x] **阶段 5 底层性能优化**：
  - `lib/atspi.py --persistent` 与 `lib/atspi.js` 的 `createAtspiSession` / `withAtspiSession`：工作流生命周期内复用一个 Python 辅助进程；断线只重试一次只读请求，写入标记 unknown 且不重放；原单次启动路径保持兼容。
  - `lib/cdp.js` 新增 `watchWait`：点击/按键后按 50 ms 轮询 DOM 变化、导航状态或显式条件，满足即提前结束，无变化保留 350/400 ms 预算，可取消且超时不重复派发。
  - `lib/flow/surface.js` 增加 500 ms 单次消费的只读快照复用，仅用于工作流；输入、取消、窗口切换、过期或窗口身份变化立即失效。
  - 测试：`tests/atspi-session.test.mjs`（进程复用、只读重试、写入不重放、超时/取消、错误分类）、`tests/cdp-wait.test.mjs`（提前结束、保留预算、条件、导航、取消）、`tests/flow-surface.test.mjs` 与工作流观察复用计数。
- [x] **阶段 6 浏览器工作流**：新增 `cua_browser_flow`（`lib/flow/browser.js`），绑定明确 `targetId` 或 `tab`，单次工作流复用一个 CDP 连接；支持 `fill` / `click` / `key` / `expect`，默认 `preview`，最多 12 步；`fill` 读回校验，`expect` 要求唯一可见元素且可匹配文本子串；每步检查文档身份与目标唯一性，导航后旧引用失效，连接断开不重试。`tests/browser-flow.test.mjs` 10 项通过，总工具数 25；真实 DSH 0.3.0-rc.2 `defineTool` 接受 25 个工具的参数模式。
- [x] **阶段 7 流式执行与动态规划评估及可选适配**：
  - 已核实 DSH 0.3.0-rc.2 文档与安装包：模型工具调用在流结束后以完整 JSON `arguments` 进入 `tools/pre-execute`、审批/守卫与执行管线；`tool-call-delta` 仅在 LLM 流层，插件工具拿不到部分参数或同一调用内的模型续写命令。取消通过必需的 `exec.signal` 传播；PTC `run_code` 可在完整程序内按工具结果逐步调用工具，但程序本身仍是完整参数。因此未注册新流式工具，也未引入第二模型或规划服务；`cua_linux_flow` 与 `cua_browser_flow` 保持静态步骤，PTC 模式可直接调用这些标准工具。
  - 新增 `lib/flow/stream.js` 可选适配层：接收宿主提供的完整结构化步骤 Iterable/AsyncIterable，逐条校验后串行执行并把结果回传生产者；部分/非对象输入、校验失败、结果不符、取消、超时、任务完成或超过 12 步立即停止并关闭步骤流，字符串内容从不执行。
  - `tests/flow-stream.test.mjs` 6 项通过，覆盖逐条结果回传、拒绝部分/脚本输入、失败停止、`shouldStop`/`onResult`、取消与超时关闭生产者、12 步上限与强制 verified。

## 排序原则

先避免错误操作，再让操作可中止、可确认，最后扩展能力。优先沿用 12 个桌面工具和 8 个浏览器工具，保留 DSH 的 {ok, result} 输出及现有参数。默认不新增 npm 运行时依赖，不预定版本号。若真实任务暴露更高风险，优先调整顺序并记录原因。

## 阶段 1 · 少量改动，直接降低误操作风险（P0）

### 1A — 先锁定浏览器标签页（收益高，改动小）

- [x] 已复现并修复：原先 lib/cdp.js 的 attach 按 URL 子串筛选后默认取首项；index.js 的 pages 只展示序号、标题和 URL。多个同站页面可能选错，序号也会随列表变化。
- [x] pages 显示 CDP targetId；让 goto、fill、click、key、read、screenshot 通过共享 withTab 接受可选 targetId。传 ID 时只精确匹配，不回退；未传时沿用 tab 子串过滤，再要求唯一匹配。无筛选条件时也只允许唯一页面。
- [x] ID 已失效返回 TARGET_CLOSED；多个候选返回 AMBIGUOUS_TAB 并提示重新列页；没有候选明确报告未找到。上述分支均不得向其他页面派发动作。
- **最小验收**：用模拟标签页列表覆盖唯一匹配、同域多页拒绝、列表重排后按 ID 选中、指定页关闭不回退。无需启动 Chromium 或访问外网。第一轮到此为止。

### 1B — 确认点击和填写对象（收益高，改动中）

- [x] 在 CDP click/fill 派发前检查选择器唯一性、可见性和禁用状态。滚动后复核几何位置，中心命中目标或其子元素才点击；填写前确认可编辑且实际焦点正确。
- [x] type 和 fill 的成功、失败结果都不回显输入或读回原文。统一截图随机文件名和新建文件权限 0600，浏览器截图复用现有附件返回逻辑。
- **最小验收**：一个本地表单覆盖正常中文填写、遮挡按钮、只读输入框。确认误操作数为零、回执无原文。

### 1C — 取消后立即停手（收益高，改动中）

- [x] 将 exec.signal 从排队入口传到逐字输入、重复点击、滚动及 CDP 等待。每个新动作前检查取消；用 finally 释放插件已按下的键和按钮，不因取消跳过释放。
- [x] 输入前预检整段字符与键盘映射。未提供 wid 时在开始时绑定当前焦点，焦点变化即停止；已派发部分报告数量，不自动重放。
- **最小验收**：用模拟事件流在第二个字符前取消、在按下后中断，确认没有后续输入且按下与释放配对。

## 阶段 2 · 用户能接管，Agent 能判断结果（P0）

- [x] **统一回执**：内部区分 verified、dispatched、refused、partial、failed。操作是否已发出与效果是否确认分开记录；结果未知时提示重新观察，不自动重试。进度卡直接读取内部状态，不再用正则猜测。
- [x] **验证证据**：文本匹配、控件状态达到预期才算已确认。像素或任意 DOM 变化仅作为观察证据。AT-SPI 读回不匹配与读回不可用分别报告。导航检查 errorText、实际 URL 和等待超时。
- [x] **人机共存（隔离会话验收，物理键鼠未实测）**：先用 Cinnamon 小实验判断空闲计时受 XTEST 合成输入影响的程度，再接入全局输入。按用户和 DISPLAY 跨进程互斥；激活、移动指针、键鼠输入及粘贴前默认要求空闲 800ms，最多等 10 秒。活动状态无法可靠判断则暂停，超时返回 USER_BUSY。只读不等待；定向操作不主动抬窗。
- [x] **能力探测**：分别报告 X11、XTEST、AT-SPI、CDP、进度卡和让行机制为可用、不可用或未知。修复 DISPLAY 缺失的空值路径，CDP 以协议响应而非 TCP 连通为准。
- **最小验收**：模拟动画不能判成功；真实桌面只用测试窗口验证用户输入时让行、中途接管后停手、连续自动操作不会因自身输入永久阻塞。未实测不宣称可靠让行。

## 阶段 3 · 减少截图和坐标猜测（P1）

- [x] **优先增强现有 observe**：支持名称、角色、交互控件筛选；返回父子关系、边界、截断标记和可选限长文本。密码控件不返回内容。保留快照过期、窗口身份和动作前复核。
- [x] **浏览器语义观察**：新增 cua_browser_observe，先覆盖主文档，返回角色、名称、状态与短期元素引用。click/fill 可使用引用或原 CSS 选择器；标签页、文档或元素身份变化时拒绝旧引用。
- [x] **按实际任务补输入和等待**：新增 cua_linux_input，明确 replace 与 insert；优先使用可验证的定向输入，仅明确允许时覆盖剪贴板。新增 cua_linux_wait，按窗口、焦点、控件状态做有超时且可取消的等待。
- **最小验收**：Xed 完成一次中文和 emoji 替换并读回；本地网页按语义引用填写，导航后旧引用失效。无 AT-SPI 时保留 X11 路径。

## 阶段 4 · 只补真实工作流缺口（P2）

- [x] 根据任务失败记录决定是否新增 cua_linux_move 和 cua_linux_drag。复用让行、命中检查、取消及释放逻辑。已有参数支持的双击、右键不再拆工具。
- [x] X11 读操作与 XTEST 初始化分离；断线清理缓存，仅只读请求允许重连后重试一次。支持显示器布局变化。
- [x] 浏览器启动保留 CUA_CHROME，补常见可执行文件发现、启动失败处理、请求超时和独立临时配置目录。已有调试实例与新启动实例明确区分。
- **最小验收**：每项只重现对应任务一次并验证修复。拖拽用临时文件；断线后确认写操作没有被重放。

## 验收与交接

- 纯逻辑改动只跑相关测试文件；新增回归用例优先覆盖会误操作的分支。不为覆盖率重复测工具注册，不把外网搜索作为验收条件。
- 涉及焦点、剪贴板、输入或宿主生命周期时，安排一次隔离的实机短流程。阶段收尾再跑现有快速套件；遵守目标仓库强制检查。记录实际结果，未运行和跳过不算通过。
- 首轮不做 Wayland、OCR、语言重写、通用框架重构或进度卡美化。不提前搭建大型测试平台，不自动提交、推送或发布。

| 日期 | 基线 | 已完成与证据 | 未验证 / 下一步 |
|---|---|---|---|
| 2026-12-14 | 上游 c5acb6f | 静态审阅、根目录操作手册与路线图 | 尚未实测；先核对 Linux 源码，具备条件后从 1A 开始 |
| 2026-12-15 | Linux fork main / c5acb6f | 1A：列出 targetId，六个工具共享唯一选页逻辑。tests/cdp.test.mjs 修复前 7 项失败，修复后 8 项通过；歧义、未找到、失效 ID 均零连接、零派发。npm run check 通过，npm test 25 项通过、0 跳过 | 未实测 Chromium；下一步 1B，检查点击和填写目标 |
| 2026-12-15 | cc0b989 | 1B 目标校验：独立 Chromium 156 本地表单 scripts/check-cdp-form.mjs，修复前遮挡误点，修复后中文和 emoji 替换、滚动后点击通过；遮挡、多匹配、禁用、只读、焦点转移均零输入派发 | 下一步：回执脱敏和截图保护 |
| 2026-12-15 | 9962b8a | 1B：输入回执脱敏、截图随机命名、0600 排他新建与附件复用。tests/privacy.test.mjs 修复前 2 项失败；npm run check 通过，npm test 27 项通过、0 跳过 | 附件用模拟宿主，未实测 DSH 和 X11；下一步 1C 取消与释放 |
| 2026-12-15 | f539b0e | 1C X11：预检映射、绑定焦点、逐次检查取消、释放按键和按钮。tests/input.test.mjs 8 项模拟通过，含工具入口中断回报 1/2 | 未实测真实桌面；继续 CDP 等待与释放 |
| 2026-12-15 | 59929fe | 1C CDP：取消请求、等待及轮询，按下后仍释放；tests/cdp-cancel.test.mjs 从 5 项失败到 5 项通过。独立 Chromium 本地页实测 Enter 按下后取消，仅收到 keydown、keyup。npm run check 通过，npm test 40 项通过、0 跳过 | X11 仅模拟，未验证真实桌面接管；下一步阶段 2 统一回执 |
| 2026-12-15 | 200f5ad | 阶段 2 统一回执：按调用隔离派发状态，进度卡直接取状态，像素和 DOM 变化不作成功判据。6 个相关测试文件 34 项通过，含并发断线、部分输入和动画 | 未实测进度卡；下一步 AT-SPI 读回和导航判定 |
| 2026-12-15 | 2fe3072 | 阶段 2 导航：检查 errorText、稳定等待和完整落地 URL。tests/navigation.test.mjs 5 项通过；独立 Chromium 实测注册入口导航到空白页 | 下一步 AT-SPI 读回和控件状态 |
| 2026-12-15 | a2fc62d | 阶段 2 AT-SPI：区分读回匹配、不匹配、不可用和请求无回执；动作可用 expectState 核对控件状态。python3 -B tests/atspi_test.py 3 项模拟通过，npm run check 与 npm test 49 项通过 | 未实测真实 AT-SPI 应用；下一步隔离 Cinnamon 会话验证 XTEST 对空闲时间的影响 |
| 2026-12-15 | 1941563 | scripts/isolated-cinnamon.sh 在私有 Xvfb + Cinnamon 下测到 XTEST 移动使 XScreenSaver 空闲从 2931 降到 50 ms，Shift 从 1052 降到 50 ms；XI2 可识别合成输入设备 | 不能逐字符等空闲；下一步操作前等空闲，过程中监测其他输入 |
| 2026-12-15 | 42fef51 | 阶段 2 让行：跨进程锁、800 ms 空闲门槛、10 秒总等待、XI2 中途接管。隔离 Cinnamon 测得首次按键等待 820 ms，连续两次输入通过，独立客户端移动后 1/4 停止且已释放；npm run check 和 npm test 55 项通过 | 实际物理键鼠仅模拟；下一步能力探测 |
| 2026-12-15 | fcff753 | 阶段 2 能力探测：六项独立三态；无 DISPLAY、普通 HTTP、超时及取消回归通过。隔离 Cinnamon 确认 X11/XTEST/AT-SPI/GTK/让行初始化，独立 Chromium 确认 CDP；npm run check、npm test 58 项及 Python 3 项通过 | 未实测物理键鼠及 DSH 宿主显示；下一步阶段 3 桌面观察 |
| 2026-12-15 | c8e4e84 | 阶段 3 桌面观察：筛选、父子关系、边界、截断及限长正文；修复 GI 同名方法导致的读回不可用。Python 5 项通过，私有 Cinnamon 下 scripts/isolated-cinnamon.sh --xed 实测筛选、中文和 emoji 替换读回、旧 ID 拒绝和限长读取 | 密码保护仅模拟；下一步浏览器语义引用 |
| 2026-12-15 | d1b4d0f | 阶段 3 浏览器观察：AX 角色、名称、状态与 120 秒引用。Chromium 私有表单实测按 ref 填写和点击、同名节点替换与导航后拒绝旧引用，过滤输入值；npm run check 与 npm test 60 项通过 | 仅主文档；下一步定向输入 |
| 2026-12-15 | 45616f3 | 阶段 3 输入：cua_linux_input 支持 replace 和 insert。私有 Xed 验证中文和 emoji 插入、替换及读回；--no-atspi 验证 AT-SPI 不可用时焦点 ASCII 输入和接管。相关 Node 21 项及 Python 6 项通过 | 未实际覆盖剪贴板；下一步状态等待 |
| 2026-12-15 | f16e81c | 阶段 3 等待：窗口可见、焦点及控件状态，超时和取消均停止轮询。隔离 Xed 实测三类等待且保留原快照。npm run check、npm test 65 项、Python 6 项通过 | 等待超时和中途取消为模拟；下一步阶段 4 依据任务记录判断移动和拖拽需求，拆分 X11 只读与 XTEST |
| 2026-12-15 | 428975d | 阶段 4：BACKLOG 与仓库未见独立移动或拖拽的失败任务，按条件暂不新增。拆分 XTEST 初始化，断线清缓存、只读最多重试一次、输入不重放。生命周期与输入测试 13 项通过；独立 Xvfb 禁用 XTEST 并动态切换 1024×768 至 800×600 后截图通过，Xed 和无 AT-SPI 回归通过 | 断线为模拟，未实测物理多屏；下一步浏览器启动管理 |
| 2026-12-15 | 7b129bd | 阶段 4 收尾：保留 CUA_CHROME，支持 PATH 发现、启动失败和超时处理、独立配置目录。隔离 Chromium 验证新实例启动、复用不跳转及退出清理；模拟验证端口占用、响应停滞及提前退出。逐文件语法检查、npm run check、Node 73 项（零跳过）、Python 6 项通过 | 未实测 DSH 宿主内物理键鼠接管、物理多屏及真实剪贴板覆盖；下一步在指定测试窗口验证接管 |
| 2026-12-15 | 用户实测 | TigerVNC :1 下 Xed 中文和 emoji 替换读回、点击、Ctrl+End、ASCII 追加读回及截图通过；独立 Chromium 9222 本地表单按 ref 填写、点击、读回及截图通过 | 宿主配置未入库，测试资源已清理 |
| 2026-12-15 | f4745cf + 工作区 | 同步 peer 锁文件、fork 元数据和发布说明。npm pack 后在私有目录离线安装（显式指定锁定的 x11 4.4.0）；使用 DSH 0.3.0-rc.2 的 Cordis 和 ToolsService，模拟 systemPrompt，注册 23 项。逐文件语法检查、npm run check、Node 73/73、Python 6/6 通过 | 离线缓存缺默认解析的 x11 4.4.1；非完整 DSH profile 安装验收 |
| 2026-12-15 | 同上 | 打包产物在独立 Xtigervnc + Cinnamon 下取消和独立 XTEST 移动均停在 1/4 并释放按键。Xed 默认及错目标保留剪贴板所有者，显式允许后粘贴一次并读回。无头 Chromium 明确模拟页面焦点后本地表单通过，五类拒绝零输入 | 首次未模拟页面焦点时重定向用例未拒绝；不据此推断后台页行为。物理接管、DSH 界面取消、当前版本视觉及物理多屏未实测 |
| 2026-12-15 | 用户实测 · VNC 客户端接管 | TigerVNC :1 的 Xed 空白文档中 `cua_linux_type` 连续输入 405 字符，用户在 VNC 客户端移动鼠标后回执 `Partially dispatched: USER_BUSY; dispatched 42/405`；`cua_linux_observe` 读回文本只增加 42 字符（停在 `...the lazy do`），其余 363 字符未派发。测试窗口已关闭 | 只覆盖一次连续输入；连续点击期间接管、DSH 界面取消、物理键鼠与物理多屏仍未测 |
| 2026-12-19 | feat/observe-after-baseline | 阶段 0–7 完成：`npm run check`、Node 139 项、Python 7 项通过；真实 DSH 0.3.0-rc.2 `defineTool` 接受 25 个工具的参数模式；配对基准工具调用 5 → 3；已核实当前 DSH 无结构化步骤流宿主接口，保留静态工作流并提供可选 `lib/flow/stream.js` 适配层 | 未在真实 Chromium 页面与 AT-SPI 应用实测；真实桌面/浏览器延迟未验证 |
| 2026-12-22 | 真实 2048 测试 | 隔离 Xtigervnc + Cinnamon + GTK 2048（`scripts/isolated-cinnamon.sh --2048`）：preview 零派发，`apply` 完成玩家名、自动保存复选框、开始按钮与新证据“游戏进行中”，左右移动与状态等待通过真实 AT-SPI；真实 headless Chromium 2048（`CUA_CHROME=... node scripts/check-2048-flow.mjs`）：preview 零派发、方向键移动与 DOM 状态更新、`expect` 验证、语义 ref 点击、重复格子零指针、导航后 ref 失效。Node 139 项、Python 7 项通过 | 尚未在真实 DSH 宿主会话内跑一轮，也未测物理键鼠接管；延迟基准仍为模拟后端 |
| 2026-12-22 | 2048 真实性能基准 | 桌面端（隔离 Xtigervnc + Cinnamon + GTK3 2048，`scripts/isolated-cinnamon.sh --bench-2048 20`）：20 次配对总耗时中位数 1555.83 → 1006.44 ms（-35.31%，配对中位降幅 37.35%），工具调用 11 → 2（-81.82%），Python 启动 11 → 2（-81.82%），AT-SPI 请求 11 → 15（+36.36%，内部验证步骤增加），结果字节 45,967 → 1,161（-97.47%），双方 20/20 成功。浏览器端（真实 headless Chromium + 本地 2048，`scripts/bench-2048-browser.mjs --runs=20`）：总耗时中位数 46.17 → 26.92 ms（-41.69%，配对中位降幅 50.39%），工具调用 4 → 1（-75%），CDP attach/close 4 → 1（-75%），CDP 请求 26 → 16（-38.46%），结果字节 243 → 678（+179%），双方 20/20 成功 | 未计入模型生成/等待时间；未在真实 DSH 宿主会话内跑完整对话；仅本机确定性 2048 测试页/窗口 |

## 发布候选验收

- 隔离复测：`bash scripts/isolated-cinnamon.sh` 检查空闲等待、取消和独立客户端打断；加 `--xed` 检查输入、失效目标和剪贴板。优先 Xvfb，缺失时用仅监听私有 Unix 套接字的 Xtigervnc。浏览器用 `CUA_CHROME=/path/to/chromium node scripts/check-cdp-form.mjs`，只测独立配置的本地页面。
- P0：在获准的空白编辑器中分别于连续输入、重复点击期间移动物理鼠标、按实体键或从 DSH 取消。每轮重新观察焦点；核对后续派发停止、按键和按钮释放、部分执行回执与窗口结果一致。单独记录 VNC 客户端接管，不替代物理设备；连续输入一项已通过（见交接表），连续点击期间接管与 DSH 取消待测。
- P1：在真实 DSH Desktop 运行两步任务并分别完成、取消；检查进度卡、提示条和点击标记的位置、穿透、焦点、截图排除及收起。双屏分别验证主副屏及不同分辨率；交换布局后重新观察窗口，核对截图、点击和提示都落在指定目标。

## GitHub 发包流程

1. 同步 `package.json`、`package-lock.json` 和 `CHANGELOG.md` 的版本。运行 `npm ci`、`npm run verify` 和 `bash scripts/pack-release.sh`。最后一条命令输出私有临时目录，内含发布说明、安装包及校验文件。
2. 推送主分支后，确认 CI 在 Node 22.18.0 和 24 均通过。仅在明确要求发布时，为该提交创建并推送与版本一致的 `vX.Y.Z` 标签。release 工作流重新验证并发布 GitHub Release，不发布上游同名 npm 包。
3. 在空目录用 `gh release download vX.Y.Z -R xqcherry/dsh-cua-linux -p 'dsh-cua-linux.tgz*'` 下载两个附件，再运行 `sha256sum -c dsh-cua-linux.tgz.sha256`。
