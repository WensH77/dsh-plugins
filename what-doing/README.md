# dsh-plugin-what-doing

跨会话共享的「正在做什么」登记表：给每个 agent 注入一句简短说明，并提供两个工具——
`edit-what-doing` 登记 / 更新 / 完成 / 移除本会话正在做的事和正在修改的文件，
`read-what-doing` 查看其他会话的登记，用来决定避让还是并行。

没有单独的界面；所有会话（主会话、子代理、不同工作区）通过同一张表互相可见。

## 工作方式

- **共享表在宿主进程内存里**：插件在宿主上下文里创建一份登记表，两个工具与生命周期监听
  共用它。工具的调用者由宿主自动识别为当前会话 `agent.id`（即会话 id），一个会话只有
  一条自己的登记。
- **提示词常驻注入**：插件在 `agent/created` 时把一句最短的说明 context 挂到**该 agent 自己的
  scope**（`agent.ctx.systemPrompt.context`），插件加载前已存在的 agent 会补挂；`agent/disposed`
  与插件卸载时释放。说明只讲两个工具的用途；调用时机靠工具描述与强制拦截兜底（agent 忘了
  就先失败一次文件修改，按报错补齐调用后重试）。
- **自动保底登记**：只靠提示词约束 agent 不可靠，插件因此额外监听会话事件——
  - 收到人工任务消息（`source.kind = user`）或子代理委派消息（`agent-message`）时，
    自动建一条 `doing` 登记，`task` 取消息第一行（最多 200 字符），来源标为 `自动`；
    同一回合内不覆盖已有登记，新回合（`turn/start` 后的任务消息）会用新任务替换旧的自动登记；
  - 收到 `edit` / `write` / `str_replace_editor` / `apply_patch` 的 `tool/call` 时，
    自动把涉及的文件追加到本会话登记的文件列表；
  - agent 主动调用 `edit-what-doing` 后接管登记（来源变为手动，可覆盖 task / files）；
    主动 `remove: true` 后不再被文件调用自动复活，直到下一条任务消息。
  - 插件热重载时，为所有活会话回放最近一轮任务、手动登记与文件工具调用；明确标 done /
    remove 的历史保持原状态。
- **强制调用**（`enforceTools`，默认开）：本轮还没调用过 `read-what-doing` / `edit-what-doing`
  时，`edit` / `write` / `apply_patch` / `str_replace_editor` 会被 `tools/pre-execute` 拒绝，
  理由里点名还缺哪个工具，agent 补齐调用后重试即可；每次回合开始重新计算。
- **自动收尾**：会话销毁时，若登记仍是 `doing`，插件自动标成 `done`（记录 `endedReason`，
  展示时标注「自动收尾」）。回合结束变为 `idle` 默认**不**自动收尾（`autoDoneOnIdle: false`），
  这样活会话最近的任务会继续出现在 `read-what-doing` 里；需要每轮结束即隐藏时可把该开关设为 `true`。
- **列表长期维护**：登记表纯内存保存在 DSH 进程内，没有过期清理逻辑，条目一直保留到
  DSH 重启；`done` 条目也默认出现在 `read-what-doing` 里。需要删单条时可显式传 `remove: true`。

## 工具

### `edit-what-doing`

| 参数 | 类型 | 说明 |
|---|---|---|
| `task` | string | 正在做的事，一句话说明；首次登记必填，更新时可省略以保留原任务（最多 2000 字符） |
| `files` | string[] | 正在修改的文件路径，建议绝对路径或相对工作区根；传入会替换整个列表，空数组清空，省略保持原列表；自动去空白、去重，最多 200 条 |
| `status` | `"doing"` / `"done"` | 默认 `doing`；`done` 标记完成。已完成后再传 `doing` 会恢复成进行中 |
| `remove` | boolean | `true` 时删除本会话的登记（优先于其他字段） |

每轮开始实质性工作（尤其改文件）时登记，文件范围变化时更新；完成时传
`status: "done"`，或直接 `remove: true`。没有登记时传 `status: "done"` 是无操作，不报错。

### `read-what-doing`

| 参数 | 类型 | 说明 |
|---|---|---|
| `includeDone` | boolean | 是否包含已完成条目，默认 `true`（长期列表）；传 `false` 只看进行中 |
| `includeSelf` | boolean | 是否包含本会话自己的登记，默认 `false` |

输出按「`doing` 在前，再按更新时间倒序」排列，每条包含会话 id、主会话 / 子代理标识（及父
会话 id）、工作区、会话标题（宿主提供 `sessionTitle` 时）、正在做的事、修改的文件和更新时间。
默认显示全部登记（含已完成，按 doing 在前、更新时间倒序）；传 `includeDone: false` 只看进行中。

## 安装

当前仓库是本地目录安装：

```bash
dsh plugin --profile web add ./what-doing
```

或从 GitHub 按子目录安装：

```bash
dsh plugin --profile web add 'git+https://github.com/WensH77/dsh-plugins.git#path:what-doing'
```

安装后重启 `dsh web`（或由宿主热重载对应插件行）生效。

## 配置

在 profile 的 `cordis.patch.yml` 里按行 id `what-doing` 覆盖配置（整行 `config` 替换，不是合并）：

```yaml
- id: what-doing
  config:
    autoDoneOnIdle: false      # 默认关闭；true 时 agent 回合结束变 idle 就自动收尾
    autoDoneOnDispose: true    # agent 销毁时自动标 done（条目仍保留，不删除）
    autoRegister: true         # 任务消息自动登记 + 文件工具自动补文件；关掉后只靠手动 edit-what-doing
    enforceTools: true         # 本轮未调用两个 what-doing 工具前拦截 edit/write/apply_patch 等文件修改
```

两个自动收尾开关都关掉时，只依赖 agent 自己调用 `edit-what-doing` 标记完成 / 移除。

## 测试

```bash
cd what-doing
npm test          # = node --test test/smoke.mjs
```

测试用假 ctx / 假 agent 直接跑注册与工具执行，覆盖：注册表增删改查、自动登记与自动
补文件、新回合替换自动登记、工具调用强制拦截、跨会话可见性（主会话 / 子代理 / 不同工作区）、
提示词挂载与释放、热重载恢复、空闲与销毁自动收尾、工具 schema 与参数校验。

## 已知限制

- 登记表只在**当前宿主进程**内共享，不落盘；宿主重启后清空。多进程部署的多个 dsh 宿主之间
  也互相看不到。
- 一行登记对应一个会话，会话内同时做多件互不相关的事时需要用一段 `task` 文案同时描述。
- 默认只在会话销毁时自动收尾，活会话空闲期间登记保持原状态；若开启 `autoDoneOnIdle`，则回合
  结束会把登记标成 `done`，下一轮按约定重新登记。
- 没有独立 UI 页面；界面展示目前只在 `read-what-doing` 的工具结果里。
- 强制调用只拦 `edit` / `write` / `apply_patch` / `str_replace_editor`，不解析 `bash` 里的文件写入；
  通过 `bash` 改文件的 agent 仍需靠提示词主动登记，文件列表可手动调用 `edit-what-doing` 补充。

## 变更日志

见 [`CHANGELOG.md`](CHANGELOG.md)。
