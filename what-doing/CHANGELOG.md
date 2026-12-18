# Changelog

## 0.7.0

- 精简常驻注入的提示词：只保留一句说明（改文件前用 `read-what-doing` 看其他会话、用
  `edit-what-doing` 登记 task 与 files，完成后标 done / remove），去掉避让并行策略、
  自动保底、长期保留等长篇说明；工具描述同步压缩，详细约束由工具参数与强制拦截报错承载。

## 0.6.0

- 去掉 `doneRetentionMinutes` 配置与所有过期清理逻辑：登记表纯内存保存，条目一直保留到
  DSH 重启（或显式 `remove: true`），不再有保留期概念。
- `read-what-doing` 默认仍显示全部登记（含 done），`includeDone: false` 可只看进行中。

## 0.5.0

- 登记表改为长期维护：默认 `doneRetentionMinutes = 0`（永不清理），只有显式 `remove: true`
  或 DSH 重启才删除 / 清空；`autoDoneOnDispose` 只把状态改为 `done`，不删除条目。
- `read-what-doing` 默认包含已完成条目（`includeDone` 默认 `true`），列表不会再因为会话
  完成 / 离场而看起来清空；需要只看进行中可传 `includeDone: false`。
- 插件重载时所有活会话都恢复最近任务（不再按保留期过滤旧会话）。
- 提示词同步说明「列表长期维护，只有 DSH 重启才清空」。

## 0.4.0

- 默认不再在 agent 回合结束（idle）时自动收尾：`autoDoneOnIdle` 默认改为 `false`，
  避免每轮结束就把登记隐藏、导致 `read-what-doing` 经常为空。任务完成仍由 agent 主动
  `status: "done"` / `remove: true`，会话销毁时 `autoDoneOnDispose` 仍默认自动 done。
- 新回合（`turn/start` 后的任务消息）会用新任务替换旧的自动登记（手动登记不覆盖）。
- `read-what-doing` 没有进行中条目但存在已完成条目时，提示最近有多少条已完成，可传 `includeDone=true` 查看。
- 插件热重载恢复范围从「运行中的 agent」扩到「所有活会话」，并回放最近一轮的手动登记与文件调用；
  历史上明确标 done / remove 的保持 done / 已移除；非运行中且最后活动超过保留期的旧会话跳过。
- 提示词同步改为「回合结束默认保留登记，会话销毁时才自动收尾」。

## 0.3.0

- 新增工具调用强制（`enforceTools`，默认开）：本轮在调用过 `read-what-doing` 与
  `edit-what-doing` 之前，`edit` / `write` / `apply_patch` / `str_replace_editor` 会被
  `tools/pre-execute` 拒绝，并返回「先调用哪个工具、再重试」的明确理由；每次 agent 新回合重新计算。
- 插件重载恢复时同时回放本轮已调用过的 `read-what-doing` / `edit-what-doing`，避免刚调用完就被要求重复调用。
- 修正主会话被代理消息（子代理结果 / 其他 agent 消息）唤醒时把消息正文当成新任务的问题：
  改为恢复原任务，没有历史任务时回落到原标题。
- 提示词补充强制拦截说明。

## 0.2.0

- 新增自动保底登记（`autoRegister`，默认开）：收到人工消息或子代理委派消息时自动建一条
  `doing` 登记（标 `自动`），从 `edit` / `write` / `str_replace_editor` / `apply_patch`
  工具调用自动补充正在修改的文件列表；agent 忘了调 `edit-what-doing` 也能被其他会话看到。
- 显式调用 `edit-what-doing` 会接管自动登记（写准 task/files，`source` 变为 `agent`）；
  显式 `remove: true` 后不会被后续文件工具调用自动复活，下一条任务消息才重新建登记。
- 插件热重载时从正在运行 agent 的当前轮次事件恢复登记（含历史手动登记与文件工具调用）。
- 提示词加强「第一次改文件前必须调用一次」与「不要只在最开始看一次 read-what-doing」。

## 0.1.0

- 新增 `edit-what-doing` / `read-what-doing` 工具与宿主进程内跨会话共享登记表。
- 每个 agent 的 scope 常驻注入协作约定（已有 agent 补挂，销毁与卸载时释放）。
- agent 回合结束变为 `idle` 或 agent 销毁时自动把仍为 `doing` 的登记标成 `done`。
- `done` 条目默认隐藏、可 `includeDone` 查看，并按 `doneRetentionMinutes`（默认 30 分钟）清理。
- 支持配置 `autoDoneOnIdle` / `autoDoneOnDispose` / `doneRetentionMinutes`。
