# dsh-plugin-git-watch

在 DSH 的会话工作区里指定一个 Git 分支，**每 30 秒探测一次远端是否有新提交**，并可选：

- **只探测**：显示新提交，不修改本地代码；
- **自动 pull**：发现新提交时自动执行 `git pull`；
- **自动 pull --rebase**：发现新提交时自动执行 `git pull --rebase`。

## 入口与使用

入口在**会话标题栏右侧工具区的最左侧**，是一个分支 / fork 图标（排在 Todo、监工等所有工具按钮之前）。

点击图标后在按钮下方打开浮层：

1. **监控分支**：从当前仓库的本地分支里选一个，默认选中当前分支；括号里标出它跟踪的远端分支。没有本地上游记录的分支也可以选，开始监控时会在远端查找同名分支（`origin` 优先）。
2. **有新提交时**：选「只探测 / 自动 pull / 自动 pull --rebase」。
3. 点「开始监控」。之后可以随时「立即检查」（仍按当前模式探测；配置了自动拉取时，发现新提交也会拉取）、改分支或模式后「保存设置」、或「停止监控」。

浮层打开时每 3 秒刷新一次显示的状态；后台宿主始终按 `intervalMs`（默认 30000 毫秒）探测，浮层关着也照常探测和自动拉取。状态与配置按**仓库根目录**保存，所以同一仓库的不同会话看到同一份设置。

## 行为与边界

每次探测（及可选拉取）的顺序：

1. 用 `git -C <repo> fetch --quiet <remote> <remote-branch>` 更新远程跟踪引用。**不会 checkout、不会改写本地分支、不会 prune**。
2. 比较本地分支与远端跟踪分支：`git rev-list --left-right --count <local>...<remote>` 得到领先 / 落后数量；落后时用 `git log` 取最多 30 条新提交摘要（短哈希、标题、作者）。
3. 只有**落后数量大于 0**、模式不是「只探测」、**当前工作区没有运行中的任务**、**当前分支就是被监控分支**、且**没有已跟踪文件的未提交改动**时，才执行：
   - 自动 pull：`git pull --no-rebase --no-edit <remote> <remote-branch>`
   - 自动 pull --rebase：`git pull --rebase <remote> <remote-branch>`
4. 自动拉取失败（冲突、网络、超时等）时保留 git 的原样错误到状态里，**不会自动 abort** 进行中的 merge / rebase，也不会丢弃本地提交；下一次轮询会再尝试。

**自动拉取会等当前工作区任务结束**：在执行 `git pull` / `git pull --rebase` 之前，插件检查同一仓库根目录（含其子目录）里是否还有运行中的会话或子代理（`agent.status === 'running'`）。有的话只报告新提交并显示「等任务结束后再自动拉取」，不会动工作区；后台继续每 30 秒探测，等这些任务全部结束后，下一次探测才真正拉取。`立即检查` 也遵守这个等待规则；「只探测」模式不受影响。这里不算后台 shell 作业和定时提醒；它们留下的未提交改动仍由上面的未提交改动检查拦住。其它工作区的运行中任务不会阻塞本仓库。

未跟踪文件不算「有未提交改动」；如果远端新增的路径正好与本地未跟踪文件冲突，git 会安全拒绝，错误会显示在浮层里。

其它约定：

- 一次探测最多列出 30 个新提交；「还有 N 个提交未列出」会提示剩余数量。
- `git fetch` 超时 20 秒，`git pull` 超时 60 秒（实现常量，暂不开放配置）。
- 所有 git 子进程设置 `GIT_TERMINAL_PROMPT=0`、`GIT_EDITOR=true`、`LC_ALL=C`，不会弹出凭证提示或编辑器，也不会挂住会话。
- 每个仓库根目录只保存一个监控分支。无远端（或远端没有同名分支）的本地分支会在开始监控时被拒绝，并给出原因。
- 配置保存在 `<DSH_HOME>/git-watch/state.json`（权限 0600，原子写入）；探测状态只在内存里，宿主重启后会在第一次轮询时重新算出（启动时会立刻探一次）。

## 配置

`profile` 的 `cordis.patch.yml` 可覆盖探测间隔：

```yaml
- insert:
    - id: git-watch
      name: dsh-plugin-git-watch
      config:
        intervalMs: 30000
```

`intervalMs` 单位毫秒，默认 30000；小于 100 或非数字会回落到默认值。

## 端点

宿主插件向浏览器暴露四个端点，均由会话 id 推出工作目录，客户端不能直接传路径：

| 方法与路径 | 请求 | 作用 |
|---|---|---|
| `GET /git-watch/state?session=<id>` | — | 仓库概况（根目录、当前分支、分支列表、是否有改动）+ 监控配置 + 最近状态 |
| `POST /git-watch/watch` | `{session, branch, mode}` | 设置/修改监控并立即探测一次；`mode` 为 `notify`、`pull` 或 `rebase` |
| `POST /git-watch/check` | `{session}` | 立即探测一次（仍按配置的模式自动拉取） |
| `POST /git-watch/clear` | `{session}` | 停止监控该工作区 |

写端点检查 `Sec-Fetch-Site` 与 `Origin` 同源（同源 POST 才放行）；会话在本机内存找不到时会查持久化的会话 header，所以重启后留在界面上的旧会话也能用。

## 安装

```bash
dsh plugin --profile web add 'git+https://github.com/WensH77/dsh-plugins.git#path:git-watch'
# 或本地路径
dsh plugin --profile web add ./git-watch
```

装完重启 `dsh web`（或让 profile 组合重新加载插件）。卸载：

```bash
dsh plugin --profile web remove dsh-plugin-git-watch
```

## 开发与测试

```bash
cd git-watch
npm test
```

测试在临时目录里建真实的裸远程仓库和本地克隆，覆盖：只探测、自动 pull、自动 pull --rebase（保留本地提交且无 merge commit）、未提交改动/不在目标分支时的保护、非 Git/无远端/fetch 失败、配置持久化、定时器轮询、四个端点的成功与失败响应、同源校验，以及浏览器端的槽位与文案烟测。

代码结构：

- `lib/git.js`：git 调用与状态计算（不碰 HTTP / 定时器）。
- `lib/store.js`：`<DSH_HOME>/git-watch/state.json` 的读取与原子写入。
- `lib/monitor.js`：串行队列、30 秒定时器、配置校验、`describe / configure / checkNow / clear`。
- `lib/index.js`：宿主插件 `apply`、Config、会话目录解析与四个端点。
- `lib/client.js`：标题栏分支按钮 + `shell.overlay` 锚定浮层（React 组件，不使用右侧栏页签）。
- `locale/`、`icon.svg`：插件管理页的标题、说明与图标。
