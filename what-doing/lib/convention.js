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
    '改文件前用 `read-what-doing` 看其他会话在改哪些文件，用 `edit-what-doing` 登记本会话的 task 与 files；完成后传 `status: "done"` 或 `remove: true`。'
  ].join('\n');
}
