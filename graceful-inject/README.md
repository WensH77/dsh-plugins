# dsh-plugin-graceful-inject

一个插件、两个**可插拔**的注入功能，各自有开关：

| 功能 | 开关 | 做什么 |
|---|---|---|
| **续跑**（resume） | `resume` | 上一轮没跑完的会话在宿主启动后自动投递一条「这条通知来自插件「优雅注入」…，因为服务中断，上一轮回复停下了，请继续执行任务。可能有子代理没处理完……」。两种没跑完的形态都认：被强杀 / 崩溃留下的未闭合轮次，以及正常重启（Ctrl-C / SIGTERM）时宿主 dispose 补的 `aborted/disposed` 收尾。正文会点名用 `list_agents` + `send_message` 把没处理完的子代理唤起，宿主启动时会后台接管这些会话，**不需要先点开那个会话** |
| **自动进度汇报**（progress） | `progress` | 每完成 12 个步骤，用 `steer` 注入一条 `<system-reminder>` 形式的「汇报当前任务进度，然后继续执行当前任务」，模型会在同一段对话里直接回复进度；提醒提交后下一步没有可见汇报就补发，最多 2 次（未兑现前不开启新周期）。**不打断当前步骤**，也不再需要按按钮 |

两者共用一条通道：宿主往会话里投递一条**带自定义来源**的消息，聊天里能看出它不是用户
打的，而不是一条用户气泡；模型收到的仍然是那句指令。区别在投递时机与 Chat 的呈现：

- 续跑用 `followup`，永远开一轮新工作，Chat 显示为「收到执行请求」的触发条目；
- 自动进度汇报用 `steer`：Agent 正在跑时在最近一个步骤边界被消费，是**上下文注入**（不新开轮）；
  Agent 空闲时 `steer` 会直接开一轮，这时才是触发条目；

## 配置：两个开关 + 汇报间隔与注入文本

配置写在 profile 的 `cordis.patch.yml` 里，按行 id 覆盖：

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: graceful-inject
  config:
    resume: false
    progress: true
    progressEvery: 12
    progressText: '简要汇报当前任务进度（已完成什么、接下来做什么），然后继续执行当前任务，不要停下来等确认。'
```

注意宿主 patch 的语义是**整行 config 替换**，不是合并：想只关一个，另一个也要写全。

`progressEvery` 是每多少步汇报一次，正整数，默认 `12`；`progressText` 是注入的请求文本，
默认值就是上面那句。**改它们保存即生效**：dsh 会热重载配置、重建插件实例，不用重启进程。
空字符串或非法步数会被回落成默认值。

注入时正文会包进 `<system-reminder>`，里面先加一句来源说明，再跟上配置的请求和一条固定要求。模型看到的是：

```
<system-reminder>
这条通知来自插件「优雅注入」（dsh-plugin-graceful-inject），<progressText>
这是一条自动进度提醒：上面的汇报必须写成面向用户的普通助手文本，出现在回复正文里，不能只写在思考里，也不能只调用工具。
</system-reminder>
```

`progressText` 只配请求本身；来源前缀与「必须是可见助手文本」的固定要求不随它变，避免模型把插件通知当成用户手打的要求，或者只把汇报写进思考。

| 键 | 默认 | 作用 |
|---|---|---|
| `resume` | `true` | 续跑开关 |
| `progress` | `true` | 自动进度汇报开关（关掉即不监听步骤、不注入消息） |
| `progressEvery` | `12` | 每多少步汇报一次（正整数） |
| `progressText` | 见上 | 注入的汇报请求文本 |

| resume | progress | 结果 |
|---|---|---|
| `true` | `true` | 两个功能都开（默认） |
| `false` | `true` | 只出不续跑：崩溃恢复后会话停在原地 |
| `true` | `false` | 只续跑：不监听步骤，不汇报进度 |
| `false` | `false` | 两个功能都关，等价于停用 |

0.11.0 起**没有标题栏按钮，也没有 HTTP 端点**：开关只在 profile 配置里，宿主按其直接装配监听。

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
   `aborted/disposed`，见上节），正文和进度汇报共用同一句来源说明，后面接服务中断与子代理唤起的说明：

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

## 功能二：自动进度汇报（progress）

### 工作方式

1. 插件监听 `session/event`，只数 `step/end` 事件。一个步骤指宿主的一次模型调用加上它请求的
   工具执行；`step/start`、`assistant/message`、`turn/end` 等事件不计数。
2. 每个会话单独计数「自上次汇报请求以来已完成的步骤数」，达到 `progressEvery`（默认 12）时
   调一次 `agent.steer(汇报请求)` 并把计数清零。计数**跨回合保留**，不因 `turn/end` 清零；
   子代理会话（`header.origin === 'subagent'`）不注入。
3. **注入只用 `steer`，不再调用 `agent.cancel`，也不再排 `followup` 续跑**：`steer` 在最近
   一个步骤边界被取走，是当前回合内的上下文注入，不中止正在执行的工具，也不会开启打断后的
   第二段对话。模型收到请求后，进度会作为一条普通的助手消息直接出现在同一段对话里。
4. 请求正文明确要求「汇报进度后继续执行当前任务，不要停下来等确认」：这条通知在回合中间作为
   用户消息出现，不写清楚模型可能只汇报一句就结束当前轮。整段正文包在 `<system-reminder>`
   里（和宿主自己的提醒同一格式），并额外要求汇报必须是「面向用户的普通助手文本」，不能只写进
   思考或只调工具——实测模型会把这条通知当成背景，只回工具调用。正文格式：

   ```
   <system-reminder>
   这条通知来自插件「优雅注入」（dsh-plugin-graceful-inject），简要汇报当前任务进度
   （已完成什么、接下来做什么），然后继续执行当前任务，不要停下来等确认。
   这是一条自动进度提醒：上面的汇报必须写成面向用户的普通助手文本，出现在回复正文里，
   不能只写在思考里，也不能只调用工具。
   </system-reminder>
   ```

   带自定义来源（`source.kind = graceful-inject`、`form: 'notice'`），Chat 里显示为触发条目
   而不是用户气泡；`source.summary` 仍是前半句来源说明，不带提醒标签。
5. 插件热重载或重启后，各会话计数从 0 重新开始；不维护磁盘状态，不改会话内容。
6. `progress: false` 时不注册进度监听、不注入任何消息。注入失败只记 warn，不影响当前步骤。
7. `session/event` 是 append 提交后的同步广播，回调里直接 `agent.steer` 会再次往 session append
   inbox 事件，被宿主的「append 进行中不可重入」保护拒绝。真正注入放在 `queueMicrotask` 里，
   等本次发布调用栈退出后执行。注意实际投递时点：宿主在 `step/end` 之后会同步开始下一步的
   `preStep`，并先认领当时还空着的 inbox，轮到微任务执行时已经晚了。所以 `step/end` N 注入的
   消息通常要到 step N+2 的 `user/message` 才提交给模型（0.12.0 在 session-5ce2bfa3 日志实证）。
   例外：若 `step/end` 之后宿主会 `await` 一次串行通知（`turnEnds && inbox.nextStep.length === 0`
   时的 turn-stopping，常见于回合最后一步且当时 next-step 队列为空），微任务得在 await 期间先
   插入 inbox，提醒就在 N+1 被认领。异常收尾时 `turn/end` 可能先于微任务同步落下，
   所以 `turn/end` 会把排队中的注入一并作废，微任务执行前也再校验消息 id 归属，绝不 steer 过期提醒。
8. **补发**：观察到自己的 `user/message`（同消息 id）提交给模型后，记这个会话「待确认」；下一步的
   `assistant/message` 里若出现非空 text 块（面向用户的文字），就清掉待确认。若没有，就在
   该步 `step/end` 时补发一条更直接的「上一次进度提醒之后没有出现面向用户的进度文字…」提醒，
   最多补发 2 次；之后放弃并记一条 warn，等下一个步数周期。补发消息同样等它的 `user/message`
   提交后才开始计步。一条提醒还没兑现（既没写出文字，也没到补发上限）时优先补发/放弃，不开启
   新的正常周期，所以 `progressEvery` 小到 1、2、3 时补发也不会被新提醒覆盖。计数只在真的排上
   注入后才清零；注入后连续 4 个 `step/end` 还看不到自己的 `user/message`，也放弃这条提醒
   （例如 inbox 被取消清空），避免堵住后面的周期。`turn/end` 清掉待确认，不在新一轮里追着补发。
   补发不重置正常步数计数。补发与注入都只用 `steer`，不打断、不 `cancel`、不 `followup`。

### 为什么不再打断

旧版监工按钮的语义是「现在告诉我」，所以运行中先 `cancel` 再 `steer`，并补一条 `followup`
把任务接回去。代价是当前工具调用被中止、对话被切成两段。自动进度汇报按固定步数触发，紧跟
步骤边界，用 `steer` 就能在下一个步骤边界被模型看到（实测通常隔一步，见上），不需要为了让汇报立刻出现而打断工具执行。

## 安装

```bash
dsh plugin --profile web add 'git+https://github.com/WensH77/dsh-plugins.git#path:graceful-inject'
# 或本地开发路径
dsh plugin --profile web add ./graceful-inject
```

插件是纯宿主半段（`lib/index.js` 与两个功能模块），进程内加载：dsh 的 profile hmr 通常能直接重载
已装的插件，看到 `cordis.patch.yml` 的 config 变更也会重载对应行；没生效时重启 `dsh web`。
0.11.0 起没有浏览器端代码，不需要刷新页面。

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
- **自动进度汇报只对当前活着的 Agent 生效**：会话没有活跃 Agent 时步骤事件不会发生，也就
  不会注入；插件不保留跨进程的步数，重启后从 0 开始数。
- 进度汇报告诉模型「汇报后继续」，是否确实继续由模型判断；插件不再用 `followup` 强制续跑。
  是否写出可见文字也由模型判断：插件只在 `user/message` 提交后的下一步没看到 text 块时
  补发最多 2 次，仍没有就等下一周期；`turn/end` 会作废排队中的注入与待确认。
- 0.11.0 已删除标题栏秒表按钮、浏览器端 `lib/client.js`、`/graceful-inject/state` 与
  `/graceful-inject/supervise` 端点。

## 测试

```bash
npm test
# = node test/smoke.mjs
```

- `test/smoke.mjs`：宿主端，用假 ctx 驱动 resume、progress 与 `apply` 装配。覆盖续跑判定、
  启动扫描与运行标记，自动进度汇报的 12 步计数（含跨回合、清零、会话隔离、子代理跳过、
  异常只记 warn、只用 steer 不 cancel/followup），`<system-reminder>` 正文与来源标记，
  注入后没写出可见文字时的补发（只在 `user/message` 提交后计步、可见文字清账、空白不算、
  最多 2 次、turn/end 清账并作废排队注入、补发不重置步数计数、`progressEvery` 1/2 时补发不被
  新周期覆盖、未提交超时放弃），配置默认值与非法值回落，以及装配面（没有按钮端点、开关决定监听注册）。

## 文件

- `lib/index.js`：装配两个模块 + `Config` 开关。
- `lib/resume.js`：功能一（事件监听 + 运行标记 + 启动扫描 + followup 投递）。
- `lib/progress.js`：功能二（步数统计 + 自动注入进度汇报 + `progressMessage`）。
- `lib/source.js`：两个功能共用的来源标记 `source.kind = 'graceful-inject'` 与 `NOTICE_PREFIX`。
- `test/smoke.mjs`：宿主端 smoke。
- `locale/*.json`：插件管理页显示的标题与说明。
- `cordis.patch.yml`：bundle 补丁层（含默认开关）。

## 变更日志

见 [CHANGELOG.md](CHANGELOG.md)。
