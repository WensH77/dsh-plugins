// dsh-plugin-git-watch — 工作区活跃任务探测。
//
// 自动拉取前要确认当前工作区没有正在运行的会话任务，避免 `git pull` 在别的会话
// 改文件改到一半时动工作区。这里把「任务」定义为：agent.status === 'running' 的
// 活跃会话（含子代理），且该会话的 cwd 位于被监控仓库根目录（或其子目录）内。
// 空闲会话、等待用户输入的已结束会话不算；后台 shell 作业与定时提醒不算在这里，
// 它们留下的未提交改动仍由 dirty 检查挡住。
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

/** 规范化为绝对真实路径；目录不存在时回退到 resolve 后的绝对路径。 */
function canonicalPath(path) {
  if (typeof path !== 'string' || path.trim() === '') return null;
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** cwd 是否就是仓库根目录或在其子目录内。 */
function isPathInWorkspace(cwd, workspaceRoot) {
  const target = canonicalPath(cwd);
  const root = canonicalPath(workspaceRoot);
  if (target === null || root === null) return false;
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target.startsWith(prefix);
}

/**
 * 创建工作区活动探测器。
 * @param agents DSH 的 agents 服务（只用到 `list()`）。
 * @returns `(workspaceRoot) => {busy, active, sessions}`；sessions 仅供宿主日志/调试，不会发给浏览器。
 */
function createWorkspaceActivityProbe(agents) {
  return function probeWorkspaceActivity(workspaceRoot) {
    const root = canonicalPath(workspaceRoot);
    if (root === null) return { busy: false, active: 0, sessions: [] };
    let activeAgents = [];
    try {
      activeAgents = typeof agents?.list === 'function' ? agents.list() : Array.isArray(agents) ? agents : [];
      if (!Array.isArray(activeAgents)) activeAgents = [];
    } catch {
      activeAgents = [];
    }
    const sessions = [];
    for (const agent of activeAgents) {
      if (agent === null || agent === undefined) continue;
      if (agent.status !== 'running') continue;
      const session = agent.session;
      const cwd = session?.header?.cwd;
      if (!isPathInWorkspace(cwd, root)) continue;
      sessions.push({
        id: typeof session?.id === 'string' ? session.id : typeof agent.id === 'string' ? agent.id : '',
        cwd
      });
    }
    return { busy: sessions.length > 0, active: sessions.length, sessions };
  };
}

export { canonicalPath, createWorkspaceActivityProbe, isPathInWorkspace };
