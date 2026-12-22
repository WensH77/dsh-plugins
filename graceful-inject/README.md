# dsh-plugin-graceful-inject

一个插件、两个**可插拔**的注入功能，各自有开关：

| 功能 | 开关 | 做什么 |
|---|---|---|
| **续跑**（resume） | `resume` | 上一轮没跑完的会话在宿主启动后自动投递一条「这条通知来自插件「优雅注入」…，因为服务中断，上一轮回复停下了，请继续执行任务。可能有子代理没处理完……」。两种没跑完的形态都认：被强杀 / 崩溃留下的未闭合轮次，以及正常重启（Ctrl-C / SIGTERM）时宿主 dispose 补的 `aborted/disposed` 收尾。正文会点名用 `list_agents` + `send_message` 把没处理完的子代理唤起，宿主启动时会后台接管这些会话，**不需要先点开那个会话** |
| **监工**（supervise） | `supervise` | 会话标题栏出现一个秒表图标，点一下打断当前步骤、注入「…汇报当前任务进度」，再自动排一条「接着做完被打断的任务」把它接回去 |

两者共用一条通道：宿主往会话里投递一条**带自定义来源**的消息，聊天里能看出它不是用户
打的，而不是一条用户气泡；模型收到的仍然是那句指令。区别在投递时机与 Chat 的呈现：

- 续跑用 `followup`，永远开一轮新工作，Chat 显示为「收到执行请求」的触发条目；
- 监工的汇报用 `steer`：Agent 正在跑时在最近一个步骤边界被消费，是**上下文注入**（不新开轮）；
  Agent 空闲时 `steer` 会直接开一轮，这时才是触发条目；
- 监工打断之后的续跑用 `followup`：单独一轮，Chat 里是第二条触发条目。

## 配置：两个开关 + 一段可运行时改的注入文本

配置写在 profile 的 `cordis.patch.yml` 里，按行 id 覆盖：

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: graceful-inject
  config:
    resume: false
    supervise: true
    superviseText: '汇报当前任务进度'
```

注意宿主 patch 的语义是**整行 config 替换**，不是合并：想只关一个，另一个也要写全。

`superviseText` 就是按钮注入的那句话，默认值就是上面这句。**改它保存即生效**：dsh 会热重载
配置、重建插件实例，不用重启进程，下一次点击就注入新文本；按钮的提示（`aria-label`）也取自
这里，页面重新挂载后同步。空字符串没有意义，会被回落成默认文本。

注入时正文前面会自动加一句来源说明，模型看到的是：

```
这条通知来自插件「优雅注入」（dsh-plugin-graceful-inject），<superviseText>
```

`superviseText` 只配后半句；前缀固定，避免模型把插件通知当成用户手打的要求。按钮提示只显示
后半句。

| 键 | 默认 | 作用 |
|---|---|---|
| `resume` | `true` | 续跑开关 |
| `supervise` | `true` | 监工开关（关掉即不注册端点、不画按钮） |
| `superviseText` | 「汇报当前任务进度」 | 监工注入的文本（续跑由插件另排，不需要在这句里写「别停」） |

| resume | supervise | 结果 |
|---|---|---|
| `true` | `true` | 两个功能都开（默认） |
| `false` | `true` | 只出不续跑：崩溃恢复后会话停在原地 |
| `true` | `false` | 只续跑：不注册监工端点，标题栏不画秒表 |
| `false` | `false` | 插件只剩一个状态端点，等价于停用 |

关掉 `supervise` 时宿主**不注册** `/graceful-inject/supervise`；浏览器端每次挂载都读
`GET /graceful-inject/state`，读到 `supervise: false` 就不画按钮——开关只有一处事实来源，
客户端没有自己的第二套配置（也不缓存探测结果，运行期关掉后重新挂载即生效）。

## 功能一：续跑（resume）

### 触发条件

- **会话被打开/恢复时**：只认 `turn/end` 的 reason 是 `interrupted`。
- **宿主启动时**：插件自己的运行标记显示上次进程退出时这个会话正在跑一轮，且磁盘日志里确实有
  `turn/start` 没有配对的 `turn/end`。

`interrupted` 这个 reason 只在两种时候出现——恢复一个未闭合的轮次（agent-loop resume 补记），或冷读
日志时由 session-query 合成。运行中的 Agent 循环永远不会现场发它。所以抓到一条
`interrupted` 就等于抓到了「刚被修复的中断轮次」，历史里早已修复过的中断不会重复触发。

`completed`（跑完了）、`aborted`（人为停止）、`error`（请求失败/断网）、`blocked`、
`max-tokens`、`forked` 都不处理。

### 工作方式

1. 插件在每一轮开始/结束时维护一份运行标记：`<DSH_HOME>/graceful-inject/running/<sessionId>`，
   `turn/start` 写，`turn/end` 删。内容 `{ pid, at }`，写入用「临时文件 + rename」，崩溃时不会留下半个 JSON。
   例外：`turn/end` 的 reason 是 `{ kind: 'aborted', reason: { kind: 'disposed' } }` 时**不删**——
   那是宿主退出时 dispose 整棵树补的收尾，不是「这一轮跑完了」（见下节）。
2. **宿主启动**约 2.5 秒后（等 `sessionController` / `sessionPersistence` 装配完）扫描这些标记：
   - 读该会话的磁盘日志，两种「没跑完」都接管：有 `turn/start` 没有 `turn/end`（被强杀 / 崩溃），
     或最后一条 `turn/end` 是 dispose 补的收尾（正常重启）；
   - 用 `sessionController.resolveAgent(id)` 后台恢复 Agent——和用户点开会话走同一条入口，
     模型 / preset 的组装不用插件重做；接管成功后直接向续跑控制器登记投递，不再等
     `agent/created`（disposed 收尾的会话在 resume 时不会补 `interrupted`，等不到）；
   - 已收尾的标记直接删掉；删之前会比对标记内容（pid + at），避免扫描读日志的间隙里用户
     刚好点开、新轮把标记改写了却被误删。已归档、子代理、以及标记里的 pid 还活着（同一份
     DSH_HOME 下另一个 dsh 进程正在跑它）的会话跳过——前者防误叫醒，后者防跨进程抢会话。
3. **会话被打开/恢复时**（`agent/created`）：直接读该会话在内存里的事件（`session.ownEvents()`），
   取最后一条 `turn/end` 的 reason。
4. 只有 reason 是 `interrupted` 时才投递一条消息（`agent/created` 这条路；启动扫描那条路还认
   `aborted/disposed`，见上节），正文和监工共用同一句来源说明，后面接服务中断与子代理唤起的说明：

   ```js
   agent.followup(createUserMessage({
     content: [{ type: 'text', text:
       '这条通知来自插件「优雅注入」（dsh-plugin-graceful-inject），因为服务中断，上一轮回复停下了，' +
       '请继续执行任务。可能有子代理没处理完：先用 list_agents 查看清单，再用 send_message ' +
       '给对应子代理发消息唤起协作；已经做完的部分不要重做。' }],
     source: { kind: 'graceful-inject', form: 'notice', summary: '…' },
   }))
   ```

5. 投递后 flush 落盘。Agent 已经在跑就跳过；同一条会话在一个进程里只投递一次。

标记在进程正常退出时**也不清**——它本来就是写给下一次启动看的；轮次正常收尾（`turn/end`）才会删。
插件在会话运行中被加载 / 热重载时没有新的 `turn/start`，所以装配时会补记当前未收尾的会话。

### 正常重启为什么也算「没跑完」

dsh 收到 `SIGINT` / `SIGTERM` 后不是直接 `exit`：它先 dispose 整棵 fiber 树（`profile-boot` 里的
`createProcessShutdown(dispose)`，信号处理走 `interrupt()`），agent 随之给正在跑的轮次补一条
`turn/end`，reason 是 `{ kind: 'aborted', reason: { kind: 'disposed' } }`，写进磁盘后才退出。

所以**正常重启不会留下未闭合的轮次**。0.8.0 及以前只认未闭合轮次（和 `interrupted` 判据），
Ctrl-C 重启后启动扫描判定「上次没在跑」，什么都不做；只有 `kill -9` 那种硬杀才续跑。
0.8.1 起把 dispose 收尾也当成「这一轮没跑完」：标记留到下一次启动，扫描据此接管并投递。

区分三种收尾：

| 收尾 | 谁写的 | 重启后 |
|---|---|---|
| `completed` | 轮次正常跑完 | 不续跑 |
| `aborted` + `user` / `parent` | 用户按停止 / 父代理取消 | 不续跑 |
| `aborted` + `disposed` | 宿主拆整棵树（信号退出、配置热重载） | 续跑 |

配置热重载也会 dispose 一次，但它在同一个进程里紧接着会重建 Agent，标记被新轮改写，不会误投。

### 为什么续跑判定不放在 session/event 里

`session/event` 只用来维护运行标记（`turn/start` / `turn/end`）。崩溃遗留轮次的收尾不走
`Session.append`：agent-loop 在 resume 时直接把 `turn/end` 写进持久化文件，再以 seed 形式建进
Session；seed 不发 `session/event`。所以在事件流上永远抓不到 `interrupted`，续跑判定得反过来在
`agent/created` 时读内存日志。

判定是幂等的：续跑本身会开出新的一轮，把「最后一条 `turn/end`」推进到 `completed`，下次
恢复就不会再触发。

## 功能二：监工（supervise）

### 工作方式

1. 浏览器端在 `conversation.session.header.utilities` 挂一个 28px 的秒表图标按钮（`order: 30`），
   靠 flex `order` 排在「更多」之后、Todo 入口左侧；按钮与 Todo 同为 28px / 8px 圆角的工具按钮。
2. 点击 → `POST /graceful-inject/supervise?session=<id>`。
3. 宿主取该会话的活跃 Agent。**正在跑就打断，然后「汇报 + 续跑」两条消息**：

   ```js
   if (agent.status === 'running') agent.cancel({ kind: 'user' }, { keepInbox: true })
   agent.steer(汇报消息)                 // 在取消收敛后开新一轮，先把进度说出来
   if (打断过) agent.whenIdle()          // 等汇报那一轮跑完
                 .then(() => agent.followup(续跑消息))  // 再开一轮，把任务接回去
   ```

   - `steer` 只在步骤边界被取走，Agent 卡在 300 秒的等待工具里时等到黄花菜凉，所以运行中
     先 `cancel({ keepInbox: true })` 中止当前步骤。`cancel` 会丢弃排队中的 `steer`，所以
     提交顺序必须是 `cancel` → `steer` → `followup`。
   - **`cancel` 中止的是整轮，不只是当前步骤**。只排汇报的话，模型说完进度这一轮就以
     `aborted` 收尾，被打断的工作没有人接——这正是 0.8.x 的行为。所以打断之后还要排一条
     `followup` 把任务接回去。
   - 这条 `followup` **要等汇报那一轮结束再排**，不能在打断的当下就排：`cancel` 之后提交
     的任何唤醒输入都会被宿主改投到「下一轮」队列，聊天里显示成输入框上方一条可编辑的
     排队消息（带 ↑ 按钮），看起来就像没发出去。等 `agent.whenIdle()` 落定再排，它才是
     自己那一轮唯一的普通消息，Chat 里是正常的触发条目。
   - **只有打断时确实有工具跑到一半才排续跑**：取消之前扫会话事件，有 `tool/call` 没有配对
     `tool/result` 才算「半路的工作」。模型只是在输出文字、还没挑工具时被打断，汇报那一轮
     会自然接着往下做，再排一轮续跑只是多一条空转的「收到执行请求」。
   - 续跑正文（`AFTER_REPORT_TEXT`）：`这条通知来自插件「优雅注入」…，接着执行刚才被监工
     打断的任务：被打断的那一步没做完就继续做完，已经做完就只回一句结论，不要等我确认。`
     被打断的工具调用落盘成 `tool call aborted` 的错误结果（跑没跑完不确定），所以明说那一步
     没做完就重做。
   - Agent 空闲时没有可打断的步骤：只 `steer` 开一轮，不 `cancel`、也不排续跑。

4. flush 落盘。反馈只有两层：图标短暂变色（成功绿 1.6 秒、失败红 3 秒），失败原因写进
   按钮的 `aria-label`（读屏可读）与控制台。**不画浮层提示**：这个槽位在标题栏内，
   `overflow: clip`，绝对定位的浮层会被裁掉。
5. 同一会话 **10 秒最多注入一条**：窗口内的重复请求回 `429 throttled` 与剩余秒数
   （`retryAfter`），客户端显示「10 秒内只能催一次，N 秒后再试」。节流按会话隔离，
   多个标签页和脚本直调共用同一个窗口。

### 为什么运行中要打断

`steer` 虽然能插进当前轮，但要等最近一个步骤边界——一个 300 秒的等待工具就把它挡住。
监工按钮的语义是「现在告诉我」，所以运行中先 `cancel` 中止当前步骤，再 `steer` 唤醒一轮。
空转的 Agent 没有可打断的步骤，直接 `steer` 就会开一轮（宿主文档：an idle driver starts a turn）。

打断的代价是当前步骤被中止，所以「汇报」必须配一条「续跑」：只打断不续跑，一次催进度
就变成一次终止任务。客户端会在会话里看到两条触发条目——汇报一条、续跑一条。

### 为什么不是用户消息

会话的每一轮都必须有输入（Agent 的入口只有 `send` / `followup` / `steer` / `inject`，
没有「空轮」）。走 `session.prompt()` 会产生 `source.kind = 'user'` 的消息——聊天里就是
一条用户气泡，和手打没区别。带自定义来源的消息 Chat 会按来源渲染（续跑 / idle steer 是
触发条目，运行中 steer 是上下文注入行），模型收到的仍然是一句指令。

## 安装

```bash
dsh plugin --profile web add 'git+https://github.com/WensH77/dsh-plugins.git#path:graceful-inject'
# 或本地开发路径
dsh plugin --profile web add ./graceful-inject
```

宿主半段（`lib/index.js` 与两个功能模块）是进程内加载：dsh 的 profile hmr 通常能直接重载
已装的插件，看到 `cordis.patch.yml` 的 config 变更也会重载对应行；没生效时重启 `dsh web`。
浏览器端（`lib/client.js`）刷新页面即可。

从旧版 `dsh-plugin-auto-resume` 升级时：先 `dsh plugin --profile web remove dsh-plugin-auto-resume`，
再装本插件。旧插件是纯宿主、没有按钮，卸载不会留下客户端残留。

## 边界

- **启动时只接管「上次进程退出时正在跑」的会话**：插件在 `turn/start` 写运行标记、`turn/end` 删除，
  启动时按标记逐个校验磁盘日志。正常收尾的会话、没在跑的会话不会因为启动就被叫醒——不会批量拉起
  历史会话。
- 会话被打开时才走 `interrupted` 判定；没被标记覆盖的旧中断会话（插件装上之前就断掉的）仍按老路径：
  点开时续跑。
- 启动扫描在宿主装配完成约 2.5 秒后跑一次，不轮询；标记目录 `<DSH_HOME>/graceful-inject/running/`
  每个会话一个文件，文件名就是会话 id。
- 接管失败时，只有「会话真的不存在」（`session/not-found`）才删标记；`gateway/internal`、
  `agent-busy`、`writer-held` 等瞬态失败保留标记，下次启动再试。
- 同一份 `DSH_HOME` 下多个 dsh 进程并存时，标记里 pid 还活着会被跳过，避免抢别人正在跑的会话；
  pid 判断是 best-effort（新进程恰好复用了旧标记的 pid 时，用标记时间早于本进程启动来区分）。
- 同一进程内每个会话只续跑一次。进程再次崩溃重启后，新产生的中断会再续一次。
- 配置热重载（改 `cordis.patch.yml`、或插件源码被 HMR 重载）也会 dispose 一次 Agent，那一轮被记成
  `aborted/disposed`。同一个进程里紧接着会重建 Agent、新轮改写标记，所以不会在下次启动被误投；
  但如果那一轮之后一直没有新轮，标记会留到下一次启动，届时补一条续跑。
- 续跑投递失败只记一条 warn，不重试，避免和崩溃循环互相喂饭。
- 两条注入文本都固定为中文。要按界面语言区分（英文发 `continue` / `report progress`）
  需要改宿主侧来源，目前没做。
- **监工只在有活跃 Agent 的会话上可用**。宿主重启后打开的历史会话、或已经结束的会话，
  端点会回 `404 no-agent`，按钮点了会显示说明而不是静默失败。
- **监工端点只接受本部署可信页面**：自定义 `webServer` 路由不经过 api-gateway 的远程
  访问鉴权，而一次注入有副作用（会让当前会话继续跑）。所以 handler 优先用宿主
  `connection.isTrusted(req)`——和 `/api` 同一套判定：Host 必须属于本部署、
  `Sec-Fetch-Site: cross-site` 直接拒、带 `Origin` 时必须与 Host 同源，挡住 DNS rebinding
  与别的网页发起的跨站请求；没有 `connection` 服务时回落到 loopback 来源检查（403 `remote`）。

## 测试

```bash
npm test
# = node test/smoke.mjs && node test/client-smoke.mjs
```

- `test/smoke.mjs`：宿主端，用假 ctx 驱动 `createResumeController`、启动扫描与两个 handler，覆盖
  turn/end 读取、恢复判定、运行中跳过、去重、超时放弃、运行标记读写（临时 `DSH_HOME` 隔离）、
  启动扫描的接管/跳过面（未收尾、disposed 收尾、已收尾、已归档、子代理、本进程/活进程标记、
  读日志失败、接管失败，以及「会话已被用户提前点开」时补投）、
  方法/会话 id/无 Agent/不可信页面的拒绝面、`connection.isTrusted` 与 loopback 回落、state 快照
  （含 HEAD）、两种消息的正文与来源标记（含共用来源前缀）、Config 默认值，以及 `apply` 的装配面
  （四个开关组合各注册哪些端点与监听，含热重载补记运行标记、disposed 收尾保留标记）。
- `test/client-smoke.mjs`：浏览器端，在 vm 沙箱里加载工厂包装的 `lib/client.js`。除了槽位
  注册、`sessionId` 注入、端点构造、失败文案映射、开关探测（含失败降级、不缓存），还用
  一个最小 hooks 运行时**真的渲染组件**：开关放行后画按钮、点击发一次 POST、成功变绿、
  失败变红并把原因写进 `aria-label`、开关关闭时渲染空。

## 文件

- `lib/index.js`：装配两个模块 + `Config` 开关。
- `lib/resume.js`：功能一（事件监听 + 运行标记 + 启动扫描 + followup 投递）。
- `lib/supervise.js`：功能二（消息构造 + 两个端点 handler）。
- `lib/source.js`：两个功能共用的 `source.kind = 'graceful-inject'`。
- `lib/client.js`：浏览器端秒表按钮。
- `test/*.mjs`：上面两套 smoke。
- `locale/*.json`：插件管理页显示的标题与说明。
- `cordis.patch.yml`：bundle 补丁层（含默认开关）。

## 变更日志

见 [CHANGELOG.md](CHANGELOG.md)。
