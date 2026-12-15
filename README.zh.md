# dsh-cua-linux（中文）

[English](README.md)

给 DeepSeek Harness 补上 Linux（X11 / XWayland）的 computer-use 后端。

## 安装

```sh
dsh plugin add xqcherry/dsh-cua-linux
```

要求：X11 会话（或 XWayland）、Node ≥ 22.18。AT-SPI 工具需要系统 Python 3 和 GObject/AT-SPI 绑定（Ubuntu/Debian 对应 `python3-gi`、`gir1.2-atspi-2.0`）。X11 和 CDP 工具可独立运行。

### 作为服务运行

在宿主服务中设置目标 X11 会话的 `DISPLAY`（例如 TigerVNC 的 `:1`），不要直接沿用登录终端的值。服务需有 X 授权，AT-SPI 还需访问会话总线。如果 systemd 的 `PrivateTmp=yes` 隔离了 X 套接字，可保留隔离，在宿主服务的 `[Service]` 下添加 `BindPaths=/tmp/.X11-unix`。若服务的 PATH 找不到 Chromium，设置 `Environment=CUA_CHROME=/浏览器绝对路径`。修改服务覆盖配置后重新加载 systemd 并重启服务。在 DSH 内运行 `cua_linux_probe`，确认测试窗口后再输入。探测可用不代表物理接管已验证。

## 操作通道

| 通道 | 适用 | 原理 |
|---|---|---|
| **CDP** | Chromium / Edge / Electron 页面 | DevTools Protocol，走 Node 内置 `fetch` + `WebSocket`，零依赖 |
| **AT-SPI** | 暴露可访问控件的桌面应用 | 按窗口读控件树、执行控件动作、写入并读回 Unicode |
| **X11** | 其他一切 | 纯 JS 的 `x11` 包直连 X server，XTEST 注入 |

浏览器场景不要用像素：selector 定位、`insertText` 免输入法、视口坐标与窗口是否可见无关。
实测同一个搜索任务，X11 通道输中文要 1263ms（剪贴板握手），CDP 是 `insertText` 立即完成。

`cua_browser_goto` 检查导航响应，等待文档加载完成并稳定，再比对实际 URL 和规范化的目标地址。重定向或等待超时不算已确认，请先核对落地地址。

取消 CDP 操作会中断请求等待和轮询。只要连接仍可用，插件会释放自己已按下的键和按钮。取消不会撤回已派发的操作，请重新观察页面后再决定是否重试。

点击和填写要求 CSS 选择器只匹配一个可见、启用的元素，滚动后中心点必须命中该元素或其子元素。填写还要求输入框可编辑并保持焦点。

输入和填写回执不含输入或读回原文。桌面与浏览器截图默认在临时目录随机命名，新建 PNG 权限为 0600，不覆盖已有文件。两者均可向支持图像的模型返回附件。

`cua_linux_probe` 分别报告 X11、XTEST、AT-SPI、CDP、进度卡及输入让行的状态：`available`（可用）、`unavailable`（不可用）或 `unknown`（未知）。CDP 必须返回本地 DevTools 版本信息，端口开放本身不算可用。辅助程序初始化成功不代表某个应用提供控件或进度卡已显示。

**操作回执。** 返回格式仍为 `{ ok, result }`。派发成功不等于效果已确认。画面变化、动画、点击后 URL 改变和 DOM 突变都只作观察证据。进度卡区分已确认、已派发、未执行、部分派发与失败。中断后请先重新观察，不要直接重试。

枚举窗口和截图不依赖 XTEST。截图按当前根窗口尺寸裁剪，适应显示布局变化。断线时只有只读 X11 请求可重试一次，不重放输入；原控件快照需要重新观察。

### 桌面输入让行

本地 X11 的激活、指针操作、按键和粘贴按用户及显示器跨插件进程互斥。启动前要求空闲 800 毫秒，等锁和等空闲合计最多 10 秒。活动状态不可用或发现接管时返回 `USER_BUSY`。开始前用 XScreenSaver 测空闲，操作期间将 XI2 事件与本次预期的 XTEST 输入比对。该机制不能保证消除同时输入的竞态。只读、AT-SPI 定向操作和 CDP 不等全局空闲。

可按需运行 `scripts/isolated-cinnamon.sh` 在独立 Xvfb 和 Cinnamon 中验收。接管测试使用第二个模拟输入客户端，不等同于物理键鼠实测。

## 桌面操作流程

用 `cua_linux_wait` 的 `wid` 和 `condition` 等待窗口可见（`visible`）或聚焦（`focused`）。传入当前 `snapshot` 和 `element` 时可等待控件的 `focused`、`enabled`、`showing`、`checked`、`selected` 或 `editable` 状态。用 `expected: false` 等待相反状态。只读等待不消耗快照，可取消；`timeoutMs` 默认 5000、最大 30000 毫秒，超时返回 `WAIT_TIMEOUT`。

调用 `cua_linux_input` 时传 `wid`、`text` 和 `mode`（`replace` 整体替换，`insert` 在光标处插入）。优先传观察得到的 `snapshot` 和 `element`，两种模式均读回验证；定向插入要求没有选区。目标失效或操作失败不回退。未指定控件时仅支持插入：可打印 ASCII 发往焦点窗口，其他文本须明确传 `allowClipboard: true` 才会覆盖剪贴板。焦点输入可能替换现有选区，回执仅表示已派发。

用 `cua_linux_observe` 的 `name`（子串）、`role`（精确角色名）和 `interactive: true`（可编辑或有动作）筛选控件。字符串匹配忽略大小写。`limit` 限制筛选前扫描的节点数，未找到目标时先看 `scanned` 和 `truncated`。父节点被过滤时 `parentId` 为空；`bounds` 为屏幕坐标，不是点击所需的窗口内坐标。默认不读正文，按需设置 `textLimit`（1–512 字符）并查看 `textTruncated`。密码控件不返回名称或内容。

可用 `scripts/isolated-cinnamon.sh --xed` 在独立 Xed 会话验收。

即使省略 `wid`，键盘输入也会绑定开始时的 X11 焦点窗口。逐字输入前会按键盘映射预检整段可打印 ASCII。焦点改变后停止发键；取消后停止后续按键、点击和滚动，并释放已按下的键和按钮。中途停止时请核对已派发数量，不要直接重放。

1. 用 `cua_linux_windows` 找到目标窗口，再用 `cua_linux_observe` 读取控件。
2. 将返回的快照和元素 ID 传给 `cua_linux_element`，执行控件动作或替换文本。动作后重新观察，文本替换区分读回匹配、不匹配和无法读回。执行动作时可传 `expectState`（`checked`、`selected` 或 `focused`），派发后检查一次目标状态。读回不可用或状态延迟不会触发自动重试。
3. 控件缺失时，用 `cua_linux_screenshot` 截图并按坐标操作。截图前可用 `cua_linux_activate` 激活窗口并确认焦点，避免点击浏览器标签栏。支持图像且配置附件存储的 DSH 模型可以直接收到截图。点击和滚动会校验指针命中。键盘工具传入 `wid` 后会校验焦点。可用 `cua_linux_paste` 粘贴 Unicode，工具会替换系统剪贴板。
4. X11 动作后会短时采样画面，有像素变化时提前返回。动画也会引起变化，继续操作前仍需确认实际结果。

## 启动浏览器

`cua_browser_launch` 复用已确认的 DevTools 端口时不会打开指定 URL。端口被其他服务占用或状态不明时拒绝启动。确认端口未监听后，优先使用 `CUA_CHROME`，否则从 `PATH` 查找 Chrome、Chromium、Edge 或 Brave。每次启动使用独立临时配置目录（0700），最多等待 DevTools 就绪 25 秒。取消或超时时请求终止本次启动的进程，插件观察到子进程退出时尝试清理临时目录。

## 选择浏览器标签页

用 `cua_browser_observe` 读取主文档控件的角色、无障碍名称和状态，默认上限 100 个（`limit`：1–200），不返回输入值。点击或填写时在 `ref` 和 CSS `selector` 中二选一。引用绑定端口、标签页、文档和节点，最长有效两分钟，重新观察同一标签页会替换旧引用。收到 `STALE_REF` 后须重新观察，不会自动回退到选择器。

先调用 `cua_browser_pages`，把目标页的 `targetId`（不是列表序号）传给 `observe`、`goto`、`fill`、`click`、`key`、`read` 或 `screenshot`。指定 ID 时只做精确匹配，失效返回 `TARGET_CLOSED`，不回退到 `tab`。未传 ID 时，`tab` 按 URL 子串匹配，忽略大小写且必须唯一；两者都省略时只允许有一个页面。若收到 `AMBIGUOUS_TAB`（多页匹配）或 `TAB_NOT_FOUND`（未找到），请重新列页并选定 ID。

## 桌面进度卡

在 X11 会话内调用 CUA 工具时，主显示器右上角会显示半透明卡片，包含会话标题、当前步骤和执行结果。需要指定总任务时，可让 Agent 先调用 `cua_linux_progress`，传入 `action: "start"` 和简短的 `task`。只有显式提供 `total` 才显示总步数，计数以插件工具调用为单位。DSH 会话结束后卡片短暂停留并收起，也可用 `action: "finish"` 报告最终结果。

X11 点击和滚动时，光标所在的显示器顶部会短暂显示「DSH 鼠标接管中」。点击位置同时显示箭头和光圈，方便区分 DSH 的点击和自己的操作。读窗口、截图、AT-SPI 控件操作和 CDP 不会触发这两项鼠标提示。

这些浮层不接收焦点或鼠标输入，`cua_linux_screenshot` 会临时隐藏它们。绘制需要系统 Python 的 GTK 3 和 Cairo 绑定（Ubuntu/Debian 对应 `python3-gi-cairo` 和 `gir1.2-gtk-3.0`）。设置 `DSH_CUA_PROGRESS=0` 后重启宿主即可关闭。缺少绘制依赖时，CUA 工具仍可使用。

## 已知边界

- **只支持 X11**。原生 Wayland 窗口收不到 XTEST 事件；`cua_linux_probe` 会报告 `/dev/uinput`
  和 libei 的可用性，Wayland 后端尚未实现
- **窗口和控件覆盖取决于应用**。AT-SPI 按 X11 窗口的 PID 和标题匹配。窗口唯一时，也可匹配其子进程暴露的同名控件树。X11 截图取自可见桌面，会包含遮挡。
- **X11 注入是全局的**：事件发给焦点窗口，所以工具默认会先激活目标窗口（代价是抢焦点）
- **新工具要重启才生效**：宿主不会对已加载的插件重跑 `apply()`，升级包后需重启 DSH

## 踩过的坑（写给下一个维护者）

1. **XTEST `FakeInput` 的第 4 个参数是 root window，不是可选的窗口 id。**
   传 `0` 时鼠标移动和点击居然还能用，按键却会被服务器静默丢弃。

2. **`X.require('xtest')` 必须传回调**，不传会在扩展加载完成时抛
   `TypeError: callback is not a function`，栈指向 xcore 内部。

3. **`XRaiseWindow` 在 mutter 下无效**，置顶必须发 EWMH `_NET_ACTIVE_WINDOW`，
   且 `source indication` 用 `2`（pager）才不会被防焦点窃取拦下。

4. **对子窗口 `GetImage` 在 compositor 下常拿到黑图**，稳定做法是抓 root 再按窗口几何裁剪。

5. **只等 selector 出现会截到空白页**。点提交后页面开始导航，旧文档里的 selector 仍然命中，
   于是读/截到的是导航后的新页。必须等「readyState=complete 且 body 文本长度稳定」。

6. **同一 profile 不能起第二个 Chrome**：单例锁会把新进程变成"把 URL 转给已有实例然后退出"，
   `--remote-debugging-port` 自然起不来。

7. **`pkill -f <pattern>` 会匹配到执行它的 shell 自己**，用 `pkill -f 'cua-[a-z0-9]'` 规避。

8. **目标输入框开着中文输入法时，ASCII 会进入候选串**（composition）而不是直接上屏，
   这是真实环境行为，不是插件 bug。

## License

MIT
