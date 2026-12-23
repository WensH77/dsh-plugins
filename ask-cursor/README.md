# ask-cursor — 提问鼠标环

`ask_user_question` 把问题交给用户、等待回答时，在本机鼠标周围显示蓝色脉冲环。光环画在一条独立的置顶窗口里，不改系统指针，也不拦截鼠标键盘输入。

## 触发与清理

- 只在 `ask_user_question` 工具执行期间显示。宿主插件挂在 `tools/execute`，以执行器提供的工具名 `exec.name === 'ask_user_question'` 精确判断；工具等待用户回答时仍处于执行中，所以默认的 legacy 模式与 timed 模式都覆盖。
- 不触发：权限审批、计划审阅、计算机使用（CUA）的首次使用提示等。它们即使内部也调用 `userQuestions.ask`，执行的工具名也不是 `ask_user_question`。
- 多个问题并发时只启动一个 helper 进程；计数回到 0 才结束它。
- 回答、取消该轮、工具报错、插件卸载都会释放计数并结束 helper。helper 的 stdin 管道由 DSH 宿主插件持有；宿主异常退出导致管道关闭时，helper 会自行退出，不会留窗口占屏。
- 不回答时，光环会一直显示。即使收起答题卡片、关闭页面或断网，只要这次工具调用还挂着，光环就还在；重新打开页面作答、取消该轮、工具报错、插件卸载或 DSH 退出才会结束。这是有意保留的状态提示，不设固定时长。

## 安装

前置：macOS。仓库带的是在当前 Mac 上编译的 arm64 二进制 `bin/ask-cursor-helper`。

本机从工作区安装：

```bash
dsh plugin --profile web add ./ask-cursor
```

也可以由 DSH 的插件管理页按本地目录安装。装完后若当前 `dsh web` 还没加载它，可在插件管理里切换该插件行（先关再开），让 profile 重新组合；下次启动 `dsh web` 也会加载。

换机器或换芯片架构后，源码随包附带，重编译 helper：

```bash
cd ask-cursor
npm run build:helper    # 需要 Xcode Command Line Tools 的 swiftc
```

没有配置项。关闭或卸载插件即可停用光环。

## 实现

- `lib/index.js` 是宿主插件。在 `tools/execute` 的 waterfall 上包一层：`exec.name === 'ask_user_question'` 时 `acquire()`，调用 `await next()` 让工具照常执行，`finally` 里 `release()`。它不改工具调用，也不参与问题回答。
- `helper/AskCursorHelper.swift` 是原生 helper：一个 128×128 的透明无边框 `NSPanel`，`.screenSaver` 层级，`ignoresMouseEvents = true`，`.nonactivatingPanel`，加入所有 Space 并允许覆盖全屏应用。它每秒 60 次读取 `NSEvent.mouseLocation`，把面板移到指针处，并绘制三圈错开扩散、逐渐淡出的蓝色圆环。
- 系统开启「减弱动态效果」时，不扩散动画，改为固定的双环。
- helper 不申请辅助功能权限，不读取按键，不移动指针，不改变系统指针图。启动后只等待 stdin 管道关闭。
- 二进制由 `scripts/build-helper.mjs` 调用 `swiftc` 生成；`--probe` 只是测试模式：不开窗口，打印 `READY`，stdin 关闭后以退出码 0 退出。

## 已知限制

- 关闭答题面板或断开网络不会结束这次工具调用，光环会一直显示到重新作答、取消该轮或工具被取消；它无法区分“用户没看到”和“页面已经不在了”。
- timed 模式超时后，前台等待结束，光环随之消失；这时问题仍可在会话里回答。版本只跟踪前台等待期间，当前本机默认的 legacy 模式没有这个区别。
- 多屏和不同 Space 的覆盖只做了普通桌面上的验证：在副屏上也截到过光环；跨全屏应用、全屏 Space、锁屏场景没有完整验证。若某个全屏环境挡住了这块面板，光环可能看不见。
- helper 是 arm64 二进制；Intel Mac 或架构不同的 Mac 需先 `npm run build:helper`。
- 没有改动鼠标指针本身，也没有做点击穿透之外的输入捕获；若某种系统级覆盖层拒绝普通窗口置顶，光环可能被它挡住。

## 验证

本机验证过：

- `node ask-cursor/test/smoke.mjs`：45 项通过（工具名筛选、并发计数、错误清理、装配面、manifest/locale/icon、helper --probe 生命周期）。
- 编译好的 helper 在真实屏幕上截图可见蓝色脉冲环，悬停在 DSH 界面上方，并跟随鼠标移动；在前台是 Google Chrome 时，临时验证面板能覆盖其上而不抢焦点（该次是同样的面板配置做的可行性验证）。
- 真实发起的 `ask_user_question`：你确认「看到了」；进程记录显示 helper 在提问期间启动，答题后退出，之后没有残留进程。

未验证：

- 权限审批、计划审阅、CUA 首次使用提示在当前 DSH 会话里没有逐一实机触发；它们被排除的依据是只用 `exec.name === 'ask_user_question'` 触发，单元测试覆盖了工具名筛选。
- 跨全屏 Space 与多屏切换时的实际覆盖没有逐一做实机测试。
- 「减弱动态效果」的静态双环只确认了能编译，实际观感没有在开启该选项的屏幕上截图确认。
- Intel Mac 的编译未在本机验证。

## 文件

| 路径 | 用途 |
|---|---|
| `lib/index.js` | 宿主插件：工具名筛选、计数器、helper 生命周期 |
| `helper/AskCursorHelper.swift` | 原生置顶光环窗口 |
| `bin/ask-cursor-helper` | 编译后的 arm64 可执行文件 |
| `scripts/build-helper.mjs` | 重编译 helper |
| `test/smoke.mjs` | 宿主 smoke 测试 |
| `cordis.patch.yml` | bundle 安装补丁 |
| `locale/*.json`、`icon.svg` | 插件管理页元数据与图标 |
