// dsh-plugin-what-doing — 跨会话共享的「正在做什么」登记表。
//
// 纯内存，挂在宿主插件实例上：同一 dsh 宿主进程里的所有会话（主会话、子代理）
// 通过同一份工具闭包读写它。每个会话只有一条自己的登记，键是会话 id（agent.id）。

const MAX_TASK_CHARS = 2000;
const MAX_FILES = 200;

/**
 * 规范化文件路径列表：去空白、去空串、去重并保持顺序；传入 undefined 表示不改原列表。
 * @param files - 原始参数。
 * @returns 规范化后的数组，或 undefined。
 */
export function normalizeFiles(files) {
  if (files === undefined) return undefined;
  if (!Array.isArray(files)) throw new Error('files 必须是字符串数组');
  const out = [];
  const seen = new Set();
  for (const raw of files) {
    if (typeof raw !== 'string') throw new Error('files 只能包含字符串路径');
    const item = raw.trim();
    if (item === '' || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

/** 只复制已知字段，避免把 undefined 写进登记。 */
function pickDefined(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function identityFields(identity) {
  return pickDefined({
    workspace: identity.workspace,
    title: identity.title,
    parentSessionId: identity.parentSessionId,
    origin: identity.origin,
    delegationDepth: identity.delegationDepth
  });
}

function cloneEntry(entry) {
  return { ...entry, files: [...entry.files] };
}

function mergeFiles(existing, incoming) {
  const out = [...existing];
  const seen = new Set(out);
  for (const item of incoming) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

/**
 * 创建一张登记表。纯内存、不做过期清理：条目一直保留到显式 remove 或 DSH 重启。
 * @param options.now - 当前时间（毫秒），测试可注入。
 */
export function createRegistry({ now = () => Date.now() } = {}) {
  /** @type {Map<string, object>} sessionId → 登记 */
  const entries = new Map();

  /**
   * 登记 / 更新 / 标记完成 / 移除调用会话自己的条目。
   * @param input.identity - 调用会话身份（至少含 sessionId）。
   * @param input.task - 正在做的事；首次登记必填。
   * @param input.files - 正在修改的文件；undefined 保持原值，[] 清空。
   * @param input.status - doing | done；省略时按 doing 处理。
   * @param input.remove - true 时删除本会话条目。
   * @param at - 本次操作时间。
   * @returns {{ action: string, entry: object | null, removed?: boolean }}
   */
  function edit({ identity, task, files, status, remove }, at = now()) {
    const sessionId = identity?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('缺少会话身份，无法登记');

    if (remove === true) {
      const removed = entries.delete(sessionId);
      return { action: 'removed', removed, entry: null };
    }
    if (task === undefined && files === undefined && status === undefined) {
      throw new Error('至少提供 task、files、status 或 remove 之一');
    }
    if (status !== undefined && status !== 'doing' && status !== 'done') {
      throw new Error('status 只能是 "doing" 或 "done"');
    }
    if (task !== undefined && typeof task !== 'string') throw new Error('task 必须是字符串');

    const nextFiles = normalizeFiles(files);
    const existing = entries.get(sessionId);
    let nextTask = existing?.task;
    if (task !== undefined) {
      const trimmed = task.trim();
      if (trimmed !== '') nextTask = trimmed.slice(0, MAX_TASK_CHARS);
      else if (existing === undefined) throw new Error('首次登记需要提供非空的 task，说明正在做什么');
    }

    const nextStatus = status ?? 'doing';
    if (existing === undefined) {
      if (nextStatus === 'done') return { action: 'noop-done', entry: null };
      if (typeof nextTask !== 'string' || nextTask === '') {
        throw new Error('首次登记需要提供非空的 task，说明正在做什么');
      }
      const entry = {
        sessionId,
        ...identityFields(identity),
        task: nextTask,
        files: nextFiles ?? [],
        status: 'doing',
        source: 'agent',
        startedAt: at,
        updatedAt: at
      };
      entries.set(sessionId, entry);
      return { action: 'created', entry: cloneEntry(entry) };
    }

    const wasDone = existing.status === 'done';
    const taskChanged = nextTask !== existing.task;
    Object.assign(existing, identityFields(identity));
    existing.task = nextTask;
    existing.source = 'agent';
    if (nextFiles !== undefined) existing.files = nextFiles;
    existing.status = nextStatus;
    existing.updatedAt = at;
    if (nextStatus === 'done') {
      existing.finishedAt = existing.finishedAt ?? at;
      delete existing.endedReason;
    } else {
      delete existing.finishedAt;
      delete existing.endedReason;
      if (wasDone || taskChanged) existing.startedAt = at;
    }
    const action = nextStatus === 'done' ? 'done' : wasDone ? 'revived' : 'updated';
    return { action, entry: cloneEntry(existing) };
  }

  /**
   * 收到任务消息（人工输入或子代理委派）时自动建登记。
   * 已有 doing 条目时只刷新身份信息，不覆盖任务与文件，避免打断 agent 的手动登记。
   * @param input.identity - 会话身份（至少含 sessionId）。
   * @param input.task - 从消息里提取的任务文本。
   * @param at - 操作时间。
   */
  function autoStart({ identity, task, replaceAuto = false }, at = now()) {
    const sessionId = identity?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') return { action: 'skipped', entry: null };
    const existing = entries.get(sessionId);
    if (existing !== undefined && existing.status === 'doing') {
      Object.assign(existing, identityFields(identity));
      if (replaceAuto && existing.source === 'auto' && typeof task === 'string' && task.trim() !== '') {
        existing.task = task.trim().slice(0, MAX_TASK_CHARS);
        existing.files = [];
        existing.startedAt = at;
        existing.updatedAt = at;
        return { action: 'auto-updated', entry: cloneEntry(existing) };
      }
      return { action: 'kept', entry: cloneEntry(existing) };
    }
    const trimmed = typeof task === 'string' ? task.trim() : '';
    if (trimmed === '') return { action: 'skipped', entry: null };
    const entry = {
      sessionId,
      ...identityFields(identity),
      task: trimmed.slice(0, MAX_TASK_CHARS),
      files: [],
      status: 'doing',
      source: 'auto',
      startedAt: at,
      updatedAt: at
    };
    entries.set(sessionId, entry);
    return { action: 'auto-created', entry: cloneEntry(entry) };
  }

  /**
   * 会话因代理消息等被唤醒时，把已有的已完成登记重新恢复为 doing（不换 task）。
   * @param sessionId - 会话 id。
   * @param identity - 会话身份。
   * @param at - 操作时间。
   * @returns 恢复后的条目副本，或 null（没有可恢复的登记）。
   */
  function resume(sessionId, identity, at = now()) {
    const entry = entries.get(sessionId);
    if (entry === undefined) return null;
    Object.assign(entry, identityFields(identity ?? {}));
    if (entry.status === 'doing') {
      entry.updatedAt = at;
      return cloneEntry(entry);
    }
    entry.status = 'doing';
    entry.updatedAt = at;
    delete entry.finishedAt;
    delete entry.endedReason;
    return cloneEntry(entry);
  }

  /**
   * 从文件类工具调用自动补充正在修改的文件；只作用于进行中的登记。
   * @param sessionId - 会话 id。
   * @param files - 本次工具调用涉及的文件路径。
   * @param at - 操作时间。
   */
  function addFiles(sessionId, files, at = now()) {
    const entry = entries.get(sessionId);
    if (entry === undefined || entry.status !== 'doing') return null;
    const incoming = normalizeFiles(files) ?? [];
    if (incoming.length === 0) return null;
    const merged = mergeFiles(entry.files, incoming);
    if (merged.length === entry.files.length) return cloneEntry(entry);
    entry.files = merged;
    entry.updatedAt = at;
    return cloneEntry(entry);
  }

  /**
   * agent 空闲或销毁时自动收尾：仍在 doing 的条目改为 done。
   * @param sessionId - 会话 id。
   * @param reason - 'idle' | 'disposed'，只作展示。
   * @param at - 操作时间。
   * @returns 被收尾的条目副本，或 null。
   */
  function autoDone(sessionId, reason, at = now()) {
    const entry = entries.get(sessionId);
    if (entry === undefined || entry.status !== 'doing') return null;
    entry.status = 'done';
    entry.finishedAt = at;
    entry.updatedAt = at;
    entry.endedReason = reason;
    return cloneEntry(entry);
  }

  /**
   * 读取登记，按「doing 在前，再按更新时间倒序」排列。
   * @param options.includeDone - 是否包含已完成条目（默认 true，列表长期保留）。
   * @param options.includeSelf - 是否包含调用会话自己的条目（默认 false）。
   * @param options.selfId - 调用会话 id。
   * @param at - 操作时间。
   */
  function read({ includeDone = true, includeSelf = false, selfId, at = now() } = {}) {
    const list = [];
    for (const entry of entries.values()) {
      if (!includeSelf && entry.sessionId === selfId) continue;
      if (!includeDone && entry.status !== 'doing') continue;
      list.push(cloneEntry(entry));
    }
    list.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'doing' ? -1 : 1;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
    });
    return list;
  }

  return { edit, read, autoStart, resume, addFiles, autoDone, size: () => entries.size };
}
