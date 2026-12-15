// dsh-plugin-what-doing — 宿主端。
//
// 一个跨会话共享的登记表 + 两个工具 + 每个 agent 的常驻提示词：
//   - edit-what-doing：登记 / 更新 / 完成 / 移除本会话正在做的事和文件；
//   - read-what-doing：查看其他会话的登记，决定避让或并行；
//   - 约定挂在每个 agent 自己的 scope 上（agent/created 逐个挂，agent/disposed 释放）；
//   - 自动保底：收到人工或子代理任务消息时自动登记，文件类工具调用自动补文件；
//   - 登记表在 DSH 进程内长期维护，纯内存、不做过期清理，只有 DSH 重启才清空；
//   - 文件修改类工具在 agent 调用过两个 what-doing 工具前会被拦截。
import { defineTool } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import { createRegistry } from './registry.js';
import { CONTEXT_NAME, CONTEXT_ORDER, instructionText } from './convention.js';

const name = 'what-doing';
const inject = ['tools', 'agents', 'systemPrompt'];

const Config = z.object({
  autoDoneOnIdle: z.boolean().default(false),
  autoDoneOnDispose: z.boolean().default(true),
  autoRegister: z.boolean().default(true),
  enforceTools: z.boolean().default(true)
});

function optionsOf(config) {
  return {
    autoDoneOnIdle: config?.autoDoneOnIdle === true,
    autoDoneOnDispose: config?.autoDoneOnDispose !== false,
    autoRegister: config?.autoRegister !== false,
    enforceTools: config?.enforceTools !== false
  };
}

/** 修改文件类工具：在 agent 调用两个 what-doing 工具前拦截。 */
const FILE_TOOLS = new Set(['edit', 'write', 'apply_patch', 'str_replace_editor']);

/** 从 session header 收集展示用身份信息。 */
function identityOfSession(ctx, session, fallbackId) {
  const header = session?.header ?? {};
  const sessionId = session?.id ?? fallbackId;
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('what-doing 工具只能在会话 agent 内调用：拿不到当前会话 id');
  }
  const identity = {
    sessionId,
    workspace: typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined
  };
  if (typeof header.parentSession === 'string' && header.parentSession !== '') identity.parentSessionId = header.parentSession;
  if (typeof header.origin === 'string' && header.origin !== '') identity.origin = header.origin;
  if (typeof header.delegationDepth === 'number') identity.delegationDepth = header.delegationDepth;
  try {
    const snapshot = ctx.get?.('sessionTitle')?.get?.(session);
    if (typeof snapshot?.title === 'string' && snapshot.title !== '') identity.title = snapshot.title;
  } catch {
    // 标题只是锦上添花，拿不到不影响登记。
  }
  return identity;
}

/** 从工具执行上下文取当前 agent 的会话身份。 */
function identityOf(ctx, exec) {
  return identityOfSession(ctx, exec?.agent?.session, exec?.agent?.id);
}

function messageText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/** 从任务消息取一行可展示的任务说明（子代理委派消息会带前缀）。 */
function firstTaskLine(text) {
  const cleaned = String(text ?? '')
    .replace(/^Agent\s+[^\n]+?\s+sent a message:\s*/i, '')
    .trim();
  const line = cleaned.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== '') ?? '';
  return line.length > 200 ? line.slice(0, 200) + '…' : line;
}

/** 从 tool/call 的事件参数里取文件修改类工具涉及的文件路径。 */
function filesFromToolCall(toolName, rawArguments) {
  let args;
  try {
    args = typeof rawArguments === 'string' ? JSON.parse(rawArguments) : rawArguments;
  } catch {
    return [];
  }
  if (args === null || typeof args !== 'object') return [];
  if (toolName === 'edit' || toolName === 'write' || toolName === 'str_replace_editor') {
    const file = args.file_path ?? args.path;
    return typeof file === 'string' && file.trim() !== '' ? [file.trim()] : [];
  }
  if (toolName === 'apply_patch') {
    const patch = typeof args.input === 'string' ? args.input : typeof args.patch === 'string' ? args.patch : '';
    const out = [];
    for (const line of patch.split(/\r?\n/)) {
      const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
      if (match !== null) out.push(match[1].trim());
    }
    return out;
  }
  return [];
}

function eventTime(event) {
  return typeof event?.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now();
}

/** 从会话历史里找最近一条任务消息：主会话只认人工消息，子代理认委派/人工消息。 */
function lastTaskFromSession(session, isSubagent) {
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined;
  if (!Array.isArray(events)) return '';
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'user/message') continue;
    const kind = event.data?.source?.kind;
    if (kind !== 'user' && !(isSubagent && kind === 'agent-message')) continue;
    const line = firstTaskLine(messageText(event.data?.content));
    if (line !== '') return line;
  }
  return '';
}

function formatTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '未知';
  return new Date(ms).toISOString();
}

function formatEditResult(result) {
  if (result.action === 'removed') {
    return result.removed ? '已移除本会话的登记。' : '本会话当前没有登记可移除。';
  }
  if (result.action === 'noop-done') return '本会话没有登记，无需标记完成。';
  const entry = result.entry;
  const files = entry.files.length > 0 ? entry.files.join(', ') : '（未列出）';
  if (result.action === 'done') {
    return `已标记完成（done）：${entry.task}\n修改的文件：${files}`;
  }
  const prefix = result.action === 'created' ? '已登记' : result.action === 'revived' ? '已重新登记' : '已更新登记';
  return `${prefix}（${entry.status}）：${entry.task}\n修改的文件：${files}`;
}

function kindLabel(entry) {
  switch (entry.origin) {
    case 'subagent':
      return '子代理';
    case 'side':
      return '侧会话';
    case 'rewind':
      return '回退会话';
    default:
      return '主会话';
  }
}

function formatEntry(entry, index) {
  const tags = [entry.status];
  if (entry.origin === 'subagent') tags.push('子代理');
  if (entry.source === 'auto') tags.push('自动');
  const lines = [
    `${index + 1}. [${tags.join('|')}] 会话 ${entry.sessionId} | ${kindLabel(entry)} | 工作区 ${entry.workspace ?? '未知'} | 更新 ${formatTime(entry.updatedAt)}`
  ];
  if (entry.title) lines.push(`   标题：${entry.title}`);
  if (entry.origin === 'subagent' && entry.parentSessionId) lines.push(`   父会话：${entry.parentSessionId}`);
  lines.push(`   正在做：${entry.task}`);
  lines.push(`   修改的文件：${entry.files.length > 0 ? entry.files.join(', ') : '（未列出）'}`);
  if (entry.status === 'done') {
    lines.push(`   完成于：${formatTime(entry.finishedAt)}${entry.endedReason ? '（自动收尾）' : ''}`);
  }
  return lines.join('\n');
}

function formatReadResult(entries, { includeDone, includeSelf, doneCount = 0 }) {
  if (entries.length === 0) {
    if (includeSelf) return '当前没有符合条件的登记。';
    if (!includeDone && doneCount > 0) {
      return `其他会话当前没有进行中的登记；有 ${doneCount} 条已完成登记，可传 includeDone=true（或不传 includeDone=false）查看。`;
    }
    return includeDone
      ? '其他会话当前没有登记。'
      : '其他会话当前没有登记正在做的事（可传 includeSelf=true 查看自己，或 includeDone=true 查看已完成）。';
  }
  const doing = entries.filter((entry) => entry.status === 'doing').length;
  const done = entries.length - doing;
  const scope = includeSelf ? '所有会话' : '其他会话';
  const range = includeDone ? `进行中 ${doing} 条，已完成 ${done} 条` : `进行中 ${doing} 条`;
  const hint = includeDone ? '' : '（默认不含已完成条目，可传 includeDone=true 查看）';
  return [
    `${scope}的登记（${range}）${hint}`,
    '',
    ...entries.map(formatEntry)
  ].join('\n');
}

const EDIT_DESCRIPTION = `登记或更新「本会话正在做什么、正在修改哪些文件」，供其他会话通过 read-what-doing 查看并决定避让或并行。

- 开始实质性工作后、第一次改文件前：调用本工具，传 task 说明正在做的事，files 列出准备修改或正在修改的文件路径。插件虽然会从任务消息和文件工具调用自动保底登记，但自动信息较粗，请主动写准。
- 文件范围变化时再次调用更新 files；省略 files 保持原列表，传空数组清空。省略 task 保持原任务说明。
- 完成时传 status: "done" 标记完成；不想保留记录时传 remove: true 直接移除。
- 每个会话只有一条自己的登记，会话 id 由宿主自动确定，不能替其他会话修改。`;

const READ_DESCRIPTION = `查看其他会话当前在做什么、正在修改哪些文件（跨工作区，包含子代理会话）。

第一次修改或写入文件前调用本工具（不要只在会话最开始看一眼），判断是否与别的会话范围重叠，再自行选择避让或并行。默认显示其他会话的全部登记（含已完成，长期保留到 DSH 重启）；传 includeDone=false 只看进行中，传 includeSelf 把自己也算进去。`;

function apply(ctx, config) {
  const options = optionsOf(config);
  const registry = createRegistry();
  /** sessionId → 本轮是否已调用 read/edit-what-doing（供文件工具拦截检查） */
  const toolState = new Map();
  const markToolCalled = (sessionId, tool) => {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const state = toolState.get(sessionId) ?? { read: false, edit: false };
    state[tool] = true;
    toolState.set(sessionId, state);
  };

  const editTool = defineTool({
    name: 'edit-what-doing',
    description: EDIT_DESCRIPTION,
    parameters: {
      task: {
        type: 'string',
        description: '正在做的事情，一句话说明。首次登记必填；更新时可省略以保留原任务'
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: '正在修改的文件路径列表（建议绝对路径或相对工作区根）；传入会替换整个列表，空数组清空，省略保持不变'
      },
      status: {
        type: 'string',
        enum: ['doing', 'done'],
        description: 'doing=正在做（默认）；done=已完成'
      },
      remove: {
        type: 'boolean',
        description: 'true=直接移除本会话的登记（优先于其他字段）'
      }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }]
    },
    execute(args, exec) {
      const identity = identityOf(ctx, exec);
      const result = formatEditResult(registry.edit({
        identity,
        task: args.task,
        files: args.files,
        status: args.status,
        remove: args.remove
      }));
      markToolCalled(identity.sessionId, 'edit');
      return result;
    }
  });

  const readTool = defineTool({
    name: 'read-what-doing',
    description: READ_DESCRIPTION,
    parameters: {
      includeDone: {
        type: 'boolean',
        description: '是否包含已完成（done）的登记，默认 true（列表长期保留）；传 false 只看进行中'
      },
      includeSelf: {
        type: 'boolean',
        description: '是否包含本会话自己的登记，默认 false'
      }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }]
    },
    execute(args, exec) {
      const selfId = typeof exec?.agent?.id === 'string' ? exec.agent.id : undefined;
      const includeDone = args.includeDone !== false;
      const entries = registry.read({
        includeDone,
        includeSelf: args.includeSelf === true,
        selfId
      });
      let doneCount = 0;
      if (!includeDone && entries.length === 0) {
        doneCount = registry.read({
          includeDone: true,
          includeSelf: args.includeSelf === true,
          selfId
        }).filter((entry) => entry.status === 'done').length;
      }
      markToolCalled(selfId, 'read');
      return formatReadResult(entries, {
        includeDone,
        includeSelf: args.includeSelf === true,
        doneCount
      });
    }
  });

  ctx.effect(() => ctx.tools.register(editTool), 'what-doing: edit tool');
  ctx.effect(() => ctx.tools.register(readTool), 'what-doing: read tool');

  ctx.effect(() => {
    const docked = new Map();
    /** 刚收到 turn/start、尚未见到本轮第一条任务消息的会话。 */
    const pendingTurnStart = new Set();

    const release = (agentId) => {
      const disposers = docked.get(agentId);
      if (disposers === undefined) return;
      docked.delete(agentId);
      for (const dispose of disposers) {
        try {
          dispose();
        } catch (error) {
          ctx.logger?.warn?.('what-doing: 释放 agent 注入失败: ' + String(error?.message ?? error));
        }
      }
    };

    const dock = (agent) => {
      const id = agent?.id;
      if (typeof id !== 'string' || id === '' || docked.has(id)) return;
      const disposers = [];
      docked.set(id, disposers);
      try {
        const dispose = agent.ctx?.systemPrompt?.context?.({
          name: CONTEXT_NAME,
          order: CONTEXT_ORDER,
          text: instructionText()
        });
        if (typeof dispose === 'function') disposers.push(dispose);
        else ctx.logger?.warn?.('what-doing: 约定未挂上（agent scope 上没有 systemPrompt.context）agent=' + id);
      } catch (error) {
        ctx.logger?.warn?.('what-doing: 约定挂载失败 agent=' + id + ': ' + String(error?.message ?? error));
      }
    };

    const offCreated = ctx.on('agent/created', ({ agent }) => {
      dock(agent);
    });
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.id;
      if (typeof id !== 'string') return;
      if (options.autoDoneOnDispose) {
        try {
          registry.autoDone(id, 'disposed');
        } catch (error) {
          ctx.logger?.warn?.('what-doing: 销毁收尾失败: ' + String(error?.message ?? error));
        }
      }
      toolState.delete(id);
      pendingTurnStart.delete(id);
      release(id);
    });
    const offStatus = ctx.on('agent/status', ({ agent, status }) => {
      const id = agent?.id;
      if (typeof id !== 'string') return;
      if (status === 'running') {
        toolState.set(id, { read: false, edit: false });
        return;
      }
      if (status !== 'idle') return;
      toolState.delete(id);
      if (!options.autoDoneOnIdle) return;
      try {
        registry.autoDone(id, 'idle');
      } catch (error) {
        ctx.logger?.warn?.('what-doing: 空闲收尾失败: ' + String(error?.message ?? error));
      }
    });

    const handleEvent = (session, event) => {
      if (!options.autoRegister || event === undefined || event === null) return;
      if (event.type === 'turn/start') {
        if (typeof session?.id === 'string') pendingTurnStart.add(session.id);
        return;
      }
      if (event.type === 'user/message') {
        const replaceAuto = pendingTurnStart.delete(session?.id);
        const kind = event.data?.source?.kind;
        const isSubagent = session?.header?.origin === 'subagent';
        if (kind === 'user' || (kind === 'agent-message' && isSubagent)) {
          const task = firstTaskLine(messageText(event.data?.content));
          if (task === '') return;
          try {
            registry.autoStart({
              identity: identityOfSession(ctx, session),
              task,
              replaceAuto
            }, eventTime(event));
          } catch (error) {
            ctx.logger?.warn?.('what-doing: 自动登记失败: ' + String(error?.message ?? error));
          }
          return;
        }
        if (kind === 'agent-message' && !isSubagent) {
          // 主会话被代理消息唤醒：恢复原任务，不能把「子代理已完成」当成新 task。
          try {
            const identity = identityOfSession(ctx, session);
            const revived = registry.resume(identity.sessionId, identity, eventTime(event));
            if (revived === null) {
              const fallback = lastTaskFromSession(session, false) || identity.title || '';
              if (fallback !== '') registry.autoStart({ identity, task: fallback, replaceAuto }, eventTime(event));
            }
          } catch (error) {
            ctx.logger?.warn?.('what-doing: 恢复任务失败: ' + String(error?.message ?? error));
          }
        }
        return;
      }
      if (event.type === 'tool/call') {
        if (event.data?.name === 'edit-what-doing') return;
        const files = filesFromToolCall(event.data?.name, event.data?.arguments);
        if (files.length === 0) return;
        try {
          registry.addFiles(session?.id, files, eventTime(event));
        } catch (error) {
          ctx.logger?.warn?.('what-doing: 自动补文件失败: ' + String(error?.message ?? error));
        }
      }
    };
    const offSessionEvent = ctx.on('session/event', (session, event) => {
      handleEvent(session, event);
    });

    // 文件修改类工具在 agent 调用两个 what-doing 工具之前直接拒绝，逼出真实调用。
    const offPreExecute = ctx.on('tools/pre-execute', async (exec, next) => {
      if (!options.enforceTools) return next();
      if (!FILE_TOOLS.has(exec?.name)) return next();
      const agentId = exec?.agent?.id;
      if (typeof agentId !== 'string' || agentId === '') return next();
      const state = toolState.get(agentId) ?? { read: false, edit: false };
      const missing = [];
      if (!state.read) missing.push('read-what-doing');
      if (!state.edit) missing.push('edit-what-doing');
      if (missing.length === 0) return next();
      return {
        kind: 'deny',
        reason: `修改文件前请先调用 ${missing.join(' 和 ')}：用 read-what-doing 查看其他会话正在改的文件，用 edit-what-doing 登记本轮 task 与 files，然后重新执行本次文件修改。`,
        info: { name: 'what-doing', code: 'REGISTER_FIRST' }
      };
    });

    /** 插件热重载时，为所有活 agent 恢复最近任务（含历史手动登记 / 文件调用）。 */
    const seedLive = (agent) => {
      if (!options.autoRegister) return;
      const session = agent?.session;
      if (!session || typeof session.snapshotEvents !== 'function') return;
      const events = session.snapshotEvents();
      if (!Array.isArray(events) || events.length === 0) return;
      const lastAt = eventTime(events[events.length - 1]);
      const isSubagent = session.header?.origin === 'subagent';
      const task = lastTaskFromSession(session, isSubagent);
      if (task === '') return;
      const identity = identityOfSession(ctx, session);
      registry.autoStart({ identity, task }, lastAt);
      let turnStart = 0;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index]?.type === 'turn/start') {
          turnStart = index;
          break;
        }
      }
      for (let index = turnStart; index < events.length; index += 1) {
        const event = events[index];
        if (event?.type !== 'tool/call') continue;
        if (event.data?.name === 'edit-what-doing') {
          try {
            const args = typeof event.data.arguments === 'string'
              ? JSON.parse(event.data.arguments)
              : event.data.arguments;
            if (args !== null && typeof args === 'object') {
              registry.edit({
                identity,
                task: args.task,
                files: args.files,
                status: args.status,
                remove: args.remove
              }, eventTime(event));
              markToolCalled(session.id, 'edit');
            }
          } catch {
            // 历史上格式不符的调用忽略，保留自动登记即可。
          }
          continue;
        }
        if (event.data?.name === 'read-what-doing') {
          markToolCalled(session.id, 'read');
          continue;
        }
        const files = filesFromToolCall(event.data?.name, event.data?.arguments);
        if (files.length > 0) registry.addFiles(session.id, files, eventTime(event));
      }
    };

    for (const agent of ctx.agents.list()) {
      dock(agent);
      try {
        seedLive(agent);
      } catch (error) {
        ctx.logger?.warn?.('what-doing: 恢复登记失败: ' + String(error?.message ?? error));
      }
    }
    ctx.logger?.info?.('what-doing: 协作登记已接入（edit-what-doing / read-what-doing）');

    return () => {
      offCreated();
      offDisposed();
      offStatus();
      offSessionEvent();
      offPreExecute();
      for (const id of [...docked.keys()]) release(id);
    };
  }, 'what-doing: convention and lifecycle');
}

export { Config, apply, inject, name };
export default { Config, apply, inject, name };
