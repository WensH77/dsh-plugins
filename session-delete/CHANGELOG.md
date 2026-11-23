# 变更日志

## 0.1.1

- 修正删除顺序：改成「先删目录与投影缓存，再删定时任务，最后动账本」，账本未改就能原样重试。0.1.0 先清账本再删盘，一次失败会留下「已移出工作区、文件还在」的中间态。
- 修正「删完变成未分组、再归档又能删」的循环：会话还活在本进程里时保持归档、不调 `unarchiveSession`。宿主 `sessionQuery.listSessions()` 会列出活着的会话，取消归档会让它重新出现在分组里。
- 新增幂等重试：磁盘上已经没有目录时，不再要求「已归档」也能调用，用来收拾上一次删到一半的账本。
- 新增响应字段 `stillLoaded`；浏览器端据此提示「重启后从列表消失」（新增文案 `toast.deletedLoaded`）。
- 测试：宿主端 58 项、浏览器端 76 项。

## 0.1.0

- 新增：已归档会话的右键菜单在「取消归档」下面增加「删除会话」（`target: 'session'`、`order: 700`、`afterContent: true`、`danger`），只在 `archivedSessionIds` 包含该会话时出现。
- 新增：`POST /session-delete/delete?session=<id>`。删除顺序为「定时任务 → workspace 账本三处 id → 投影缓存 → 会话日志目录」；门禁为本部署来源（`connection.isTrusted`）+ 已归档 + 本进程无活跃 Session/Agent。
- 新增：确认框（`shell.overlay`，`order: 100`），带会话标题、不可逆提示、Esc 关闭与忙碌态；宿主错误码映射成本地化文案。
- 新增：删除成功后 `ctx.sessions.refresh()`，并用菜单提示条报告结果。
- 确认框按原生 Modal 的行为处理焦点：打开前记住焦点、聚焦主按钮、Tab 在弹窗内循环、关闭后归还焦点、Esc 关闭；忙碌态用 `role="status"` 播报。
- 失败反馈不泄漏宿主细节：未映射的错误码与网络错误一律显示本地化文案，细节只进 console；宿主 500 的 message 固定。
- 「会话仍被占用」（`live`）与「已不在归档列表」（`not-archived`）的文案改成用户真能执行的下一步；`not-archived` 时顺手刷新会话列表。
- 空标题回落到「未命名会话」；`ctx.sessions.refresh()` 的 rejection 不再裸奔。
- 遮罩改为 `position: fixed` + `z-index: 1000` + `--dsw-mask-blur`，危险按钮改成原生「删除工作区」同款 outline + 红字。
- 待确认状态从模块级挪进 `apply`，插件重载不再残留。
- 修正活跃判定：不再把「会话在本进程里加载过」当作拒绝条件。归档一个正在用的会话后，它的写租约仍挂在 dsh web 进程上（`lsof` 可见 `session.lock`），按「加载过」判定会让「刚归档 → 马上删」永远失败（`code: 'live'`）。
- 再收窄到核心同口径：只有 `agent.status === 'running'`（有回合在写）才拒。挂着一个 `idle` Agent（会话被某个窗口打开着但没在跑）也允许删——归档门禁保证它不会自开新回合，残留 append 只是 warn。
- 新增：正在主视图里打开的会话在点菜单时被拦下，提示先切到别的会话。
- 测试：宿主端 44 项、浏览器端 74 项（`node test/smoke.mjs`、`node test/client-smoke.mjs`）。
