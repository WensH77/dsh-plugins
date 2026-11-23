# session-delete（删除会话）

已归档会话的右键菜单里，在「取消归档」下面多一项**删除会话**。点它先弹确认框，确认后把该会话的**本机历史**真正删掉。

归档只是把会话 id 放进 `archivedSessionIds`：侧边栏隐藏了，会话日志、prompt 通道都还在。想彻底清掉（省磁盘、清隐私）就得删日志目录，原生没有这个入口，这个插件补的正是这一格。

## 工作原理

两半：

- **宿主端**（`lib/index.js`）注册 `POST /session-delete/delete?session=<id>`。只接受本部署页面发来的 POST（`connection.isTrusted`，与 `/api` 同一套判定），只删**已归档**且**没有回合在跑**的会话。
- **浏览器端**（`lib/client.js`）在 `ctx.contextMenus` 注册 `target: 'session'`、`order: 700`、`afterContent: true` 的菜单项，只在 `archivedSessionIds` 包含该会话时出现；确认框挂在 `shell.overlay`。删除成功后调一次 `ctx.sessions.refresh()`，侧边栏立刻少一行。

`afterContent` 不是可选项：原生「归档 / 取消归档」是 `order 600` + `afterContent: true`，`afterContent` 的项被切到菜单 footer 组；footer 内部仍按 order 升序。新项漏掉 `afterContent` 会被排到正文区，反而跑到「取消归档」上面。

删除一个会话时按顺序处理四件事：

1. **指向它的定时任务**——`session` 型目标不会自愈，留着每次投递都失败；
2. **workspace 账本**——`archivedSessionIds`、`pinnedSessionIds`、`workspaces[].sessionIds` 三处 id，只用 `workspaceRegistry` 的公开方法改。手写 `workspace.json` 会违反 `validateStoredState`，下次启动整个注册表起不来；
3. **投影缓存** `~/.dsh/storages/session_projcache/sessions/<id>.json`（派生数据，没有删除 API，只能删文件）；
4. **会话目录** `~/.dsh/sessions/<projectKey(cwd)>/<id>/`——整目录删。只删当前世代的日志文件会留下旧世代（`session.jsonl.zstd` / `session.v3.*` / `session.v4.*` 三种并存），目录还在，会话照样被扫出来。

顺序是「**先磁盘、后账本**」：

1. 删会话目录与投影缓存（不可逆的部分先做）；
2. 删指向它的定时任务；
3. 最后才动账本：`unpinSession` → `detachSession` → `unarchiveSession`。

只要账本还没改，中途任何一步失败都能原样重试（返回 500，行还在原工作区）。反过来先动账本，一次失败就会留下「已移出工作区、文件还在」的中间态。

宿主 `sessionQuery.listSessions()` 会把**内存里活着的会话**也列出来（`dsh-session-query/src/corpus.ts` 合并 `ctx.sessions.list()`），所以还有一种情况要特殊处理：删除时如果这个会话仍被本进程加载着（这一轮打开过它），就**保持归档状态**、不调 `unarchiveSession`——归档会话被归组逻辑排除，不会以「未分组」的活会话冒出来；它只在「已归档」筛选里留一行，重启 dsh web 后彻底消失。响应里的 `stillLoaded: true` 就是这种情况，界面上用另一条提示文案说明。

## 安装

```bash
# 从仓库子目录装（公开仓库，HTTPS 即可）
dsh plugin --profile web add 'git+https://github.com/WensH77/dsh-plugins.git#path:session-delete'

# 或本地开发：clone 后按路径装
dsh plugin --profile web add ./session-delete
```

装完重启 dsh web。宿主端改动（`lib/index.js`）必须重启；浏览器端（`lib/client.js`）刷新页面即可。

## 使用

1. 侧边栏筛选器选「全部对话（显示已归档）」或「仅显示已归档」。
2. 在要删的会话上点右键（或行尾 `…`）。
3. 菜单底部「取消归档」下面会多一项**删除会话**。
4. 确认框里点「删除」。成功后该行消失，提示条显示「已删除会话「标题」」。

## 配置

无。插件没有开关，也没有 config 项。

## 测试

```bash
node test/smoke.mjs         # 宿主端 58 项：门禁 / 删除覆盖面 / 先磁盘后账本 / 幂等重试 / 老布局
node test/client-smoke.mjs  # 浏览器端 76 项：注册面 / 菜单落位 / 确认框渲染 / 成功与失败链路 / 错误码 / Esc
```

## 已知限制

- **只对已归档会话出现**。归档会先停止它正在做的工作；只有 Agent 处于 `running`（有回合在写）时端点才拒绝（`live`），等那一轮停下再试。
- **「加载过」不算占用**：归档一个正在用的会话后，它会一直留在进程里（读句柄、写租约都在，`lsof` 能看到 `session.lock` 仍被 dsh web 持有）。按「存在即拒」会堵死最常见的「刚归档 → 马上删」，所以判定跟核心一致，只看 `agent.status === 'running'`。
- **删掉但本进程还加载着的会话，会在「已归档」筛选里留一行，直到重启 dsh web**：宿主不释放已加载的会话（Agent 的处置权在创建者手里，外部插件拿不到），而 session list 会列出活着的会话。插件因此保留它的归档状态而不是取消归档，避免它变成「未分组」。重启后这行消失，账本里可能留一个不可见的悬空归档 id（不影响使用）。
- **挂在别的窗口里、但没有回合在跑的会话也能删**：宿主里那个空闲 Agent 之后的 append 会落空（持久化层降级成 warn），归档门禁也保证它不会自己开新回合。代价是那个窗口里的这份会话失效，重开或刷新即可。
- **正在主视图里打开的会话会在点菜单时被拦下**（提示「先切到别的会话再删」）。这条只看当前这个标签页：另一个标签页开着它时拦不住，属于上一条的代价。
- 会话 id 只接受路径安全字符（字母、数字、`.`、`_`、`-`），因为目录名由 id 直接编码而来；含其它字符的 id 会被拒（`bad-session`）。
- 会话日志根目录取 `sessionPersistence.config.root`，读不到时回落 `<DSH_HOME>/sessions`。自定义了日志根且配置不可读的组合不保证找得到目录。
- **蒸馏记忆不在删除范围**：`~/.dsh/memory-export/`（另一个记忆子系统的会话导出、蒸馏记忆与向量库）会继续保留该会话的副本，需要它自己的清理流程。
- **不删附件**：`~/.dsh/attachments/` 是内容寻址、多会话共享，不能按会话删。
- **不动第三方会话搜索索引**（`~/.dsh/session-search-index.db`）：它不是 dsh 子系统，按日志路径自愈，下次重建就不再包含已删会话。
- 删除不可逆，没有回收站；确认框是唯一的拦截。
- **子会话不会跟着删**：分叉出来的会话、子代理会话是独立会话，删父会话只让它们的 `parentSession` 指向一个不存在的 id；要一起清就逐个再删。
- **不探测别的 dsh 进程**：活跃判定只看本进程挂着的 Agent。同一份 `DSH_HOME` 上另外起一个 dsh 进程正在写这个会话时检测不到，单进程 web 下不涉及。
- `~/.dsh/graceful-inject/running/<id>` 这类别的插件留下的运行标记不清理：它下次启动读到「会话不存在」会自己删掉并打一条 warn。

## 变更日志

见 [CHANGELOG.md](CHANGELOG.md)。
