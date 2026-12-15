// dsh-plugin-what-doing — 常驻提示词与工具共用文本。

/** 常驻 context 的名字（同一 scope 内唯一）。 */
export const CONTEXT_NAME = 'what-doing:registry';
/** 常驻 context 的 order：与 todo-tab 约定同档，按名字排序。 */
export const CONTEXT_ORDER = 700;

/** 注入给每个 agent 的约定正文。 */
export function instructionText() {
  return [
    '## 协作登记（what-doing）',
    '',
    '所有会话（含子代理）共用一张「正在做什么」登记表，用两个工具协作：',
    '',
    '- `edit-what-doing`：**开始实质性工作后、第一次改文件前必须调用一次**，传 `task` 说明在做什么、`files` 列出要改的文件路径（建议绝对路径或相对工作区根）；文件范围变化时再次调用更新 `files`（传入会替换整个列表）。完成时传 `status: "done"` 标记完成，或传 `remove: true` 直接移除。',
    '- `read-what-doing`：**第一次改文件前调用**（不要只在最开始看一眼）；查看其他会话正在做的事和正在改的文件（默认列出全部登记含已完成，可传 `includeDone: false` 只看进行中、`includeSelf: true` 包含自己）。若文件范围重叠，自行选择避让（先改别的或等对方完成）或并行，不要静默覆盖别人正在改的文件。',
    '',
    '每个会话只有一条自己的登记，会话 id 由宿主自动识别；不要替其他会话修改。插件会在收到任务消息时自动登记、并从 edit/write/apply_patch 调用自动补充文件列表，但自动信息较粗，仍应主动调用 `edit-what-doing` 写准。若本轮还没调用过这两个工具就尝试修改文件，插件会拒绝该次文件修改并提示补齐调用。任务完成后请主动传 `status: "done"`（保留记录）或 `remove: true`（删除记录）。登记表长期维护，只有 DSH 重启才清空；回合结束默认保留。'
  ].join('\n');
}
