// dsh-plugin-git-watch — 监控调度层。
//
// 一个 Monitor 持有一份配置和每个仓库最近一次探测状态：
//   - 定时器每 intervalMs（默认 30 秒）把所有已配置仓库串行探测一遍；
//   - configure / clear / checkNow 与定时器共用一条串行队列，避免同一仓库同时跑 git；
//   - 状态只在内存里，配置才写入 <DSH_HOME>/git-watch/state.json。
import { basename } from 'node:path';
import { checkWatch, inspectRepository, isMode, resolveRemoteForBranch } from './git.js';
import { loadStore, saveStore, stateFilePath } from './store.js';

const DEFAULT_INTERVAL_MS = 30000;

/** 带稳定错误码的可见错误，端点把它转成 4xx 与提示文案。 */
class MonitorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MonitorError';
    this.code = code;
  }
}

function emptyLogger() {
  return { info() {}, warn() {}, debug() {} };
}

function pendingStatus(watch, repo) {
  return {
    ok: true,
    kind: 'pending',
    message: '',
    checkedAt: null,
    repoRoot: repo?.root ?? null,
    branch: watch.branch,
    mode: watch.mode,
    upstream: null,
    remote: null,
    remoteBranch: null,
    currentBranch: repo?.currentBranch ?? null,
    dirty: repo?.dirty === true,
    ahead: 0,
    behind: 0,
    newCommits: []
  };
}

function internalErrorStatus(root, watch, error) {
  const message = String(error?.message ?? error);
  return {
    ok: false,
    kind: 'error',
    errorCode: 'internal',
    detail: message,
    message: '内部错误：' + message,
    checkedAt: Date.now(),
    repoRoot: root,
    branch: watch?.branch ?? null,
    mode: watch?.mode ?? 'notify',
    upstream: null,
    remote: null,
    remoteBranch: null,
    currentBranch: null,
    dirty: false,
    ahead: 0,
    behind: 0,
    newCommits: []
  };
}

/**
 * 创建监控器（尚未启动定时器，调用方需再调用 start()）。
 * @param options.filePath 配置文件路径。
 * @param options.intervalMs 轮询间隔，默认 30000。
 * @param options.logger 至少含 info/warn 的日志器。
 * @param options.check 探测实现，测试可替换。
 * @param options.inspect 仓库检查实现，测试可替换。
 * @param options.workspaceActivity 可选；返回 `{busy, active}` 的探测器，默认视为空闲。
 */
function createMonitor(options = {}) {
  const filePath = options.filePath ?? stateFilePath();
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : DEFAULT_INTERVAL_MS;
  const logger = options.logger ?? emptyLogger();
  const check = options.check ?? checkWatch;
  const inspect = options.inspect ?? inspectRepository;
  const workspaceActivity = typeof options.workspaceActivity === 'function' ? options.workspaceActivity : null;

  const store = { version: 1, watches: {} };
  /** 仓库根 → 最近一次探测状态（仅内存）。 */
  const statuses = new Map();
  /** 仓库根 → 上一次已告警的错误签名，避免每 30 秒重复刷同一错误。 */
  const lastErrorSignature = new Map();
  let chain = Promise.resolve();
  let timer = null;
  let disposed = false;
  let ticking = false;

  const ready = (async () => {
    try {
      const loaded = await loadStore(filePath);
      store.version = loaded.version;
      store.watches = loaded.watches;
    } catch (error) {
      logger.warn('git-watch: 读取监控配置失败，按空配置继续：' + String(error?.message ?? error));
    }
  })();

  /** 串行执行：所有读改写配置和 git 探测走这一条链。 */
  function serial(task) {
    const run = chain.then(task);
    chain = run.then(() => undefined, () => undefined);
    return run;
  }

  function reportStatus(root, watch, status) {
    statuses.set(root, status);
    const failing = status.kind === 'error' || status.kind === 'pull-failed';
    if (!failing) {
      lastErrorSignature.delete(root);
      if (status.kind === 'pulled') {
        logger.info(`git-watch: ${root} 分支 ${watch.branch} 已自动拉取 ${status.pulledCount} 个提交（${status.pullMethod === 'rebase' ? 'pull --rebase' : 'pull'}）`);
      }
      return;
    }
    const signature = [status.kind, status.errorCode ?? '', status.detail ?? ''].join('|').slice(0, 180);
    if (lastErrorSignature.get(root) === signature) return;
    lastErrorSignature.set(root, signature);
    logger.warn(`git-watch: ${root} 分支 ${watch.branch} ${status.kind === 'pull-failed' ? '自动拉取失败' : '探测失败'}：${status.detail ?? status.message ?? status.errorCode ?? 'unknown'}`);
  }

  async function runWorkspace(root) {
    const watch = store.watches[root];
    if (watch === undefined) return null;
    let status;
    try {
      const checkOptions = {};
      if (workspaceActivity !== null) {
        checkOptions.workspaceActivity = async () => {
          try {
            return await workspaceActivity(root);
          } catch (error) {
            logger.warn(`git-watch: 读取工作区活跃任务失败（按空闲处理）：${String(error?.message ?? error)}`);
            return null;
          }
        };
      }
      status = await check(root, watch, checkOptions);
    } catch (error) {
      status = internalErrorStatus(root, watch, error);
    }
    reportStatus(root, watch, status);
    return status;
  }

  /** 探一遍所有已配置仓库；上一轮未结束时跳过，不堆积。 */
  function tick() {
    if (disposed || ticking) return Promise.resolve();
    ticking = true;
    return serial(async () => {
      await ready;
      for (const root of Object.keys(store.watches)) {
        if (disposed) break;
        await runWorkspace(root);
      }
    })
      .catch((error) => {
        logger.warn('git-watch: 轮询出错：' + String(error?.message ?? error));
      })
      .finally(() => {
        ticking = false;
      });
  }

  /** 启动 30 秒定时器并立刻探测一次。 */
  function start() {
    if (disposed || timer !== null) return;
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    ready.then(() => {
      if (!disposed) void tick();
    });
  }

  function stop() {
    disposed = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  /** 组装给 UI 的完整视图：仓库概况 + 监控配置 + 最近状态。 */
  async function describe(cwd) {
    await ready;
    const repo = await inspect(cwd);
    const base = {
      intervalMs,
      watch: null,
      status: null
    };
    if (!repo.ok) {
      return { ...base, repo: { ok: false, error: repo.error ?? 'not-git', message: repo.message ?? '' } };
    }
    const watch = store.watches[repo.root] ?? null;
    return {
      ...base,
      repo: {
        ok: true,
        root: repo.root,
        name: basename(repo.root),
        currentBranch: repo.currentBranch,
        dirty: repo.dirty,
        branches: repo.branches
      },
      watch: watch === null ? null : { ...watch, repoRoot: repo.root },
      status: watch === null ? null : statuses.get(repo.root) ?? pendingStatus(watch, repo)
    };
  }

  /** 设置（或修改）工作区的监控分支与自动操作模式，并立即探测一次。 */
  async function configure(cwd, input) {
    const repo = await inspect(cwd);
    if (!repo.ok) throw new MonitorError(repo.error ?? 'not-git', repo.message ?? '不是 Git 仓库');
    const branch = typeof input?.branch === 'string' ? input.branch.trim() : '';
    const mode = input?.mode;
    if (branch === '') throw new MonitorError('branch-missing', '请选择要监控的分支');
    if (!isMode(mode)) throw new MonitorError('bad-mode', 'mode 必须是 notify、pull 或 rebase');
    const info = repo.branches.find((item) => item.name === branch);
    if (info === undefined) throw new MonitorError('branch-missing', '找不到本地分支 ' + branch);
    if (info.remote === null) {
      // 本地还没记录上游时，到远端查同名分支（origin 优先）；找不到才拒绝。
      const resolved = await resolveRemoteForBranch(repo.root, branch);
      if (resolved === null) {
        throw new MonitorError('no-remote', '分支 ' + branch + ' 没有可跟踪的远程分支，无法探测远端提交');
      }
    }
    return serial(async () => {
      await ready;
      const watch = { branch, mode, updatedAt: Date.now() };
      store.watches[repo.root] = watch;
      await saveStore(store, filePath);
      statuses.set(repo.root, pendingStatus(watch, repo));
      logger.info(`git-watch: 开始监控 ${repo.root} 分支 ${branch}（模式 ${mode}）`);
      await runWorkspace(repo.root);
      return describe(cwd);
    });
  }

  /** 停止监控一个工作区；保留其它仓库的记录。 */
  async function clear(cwd) {
    const repo = await inspect(cwd);
    if (!repo.ok) throw new MonitorError(repo.error ?? 'not-git', repo.message ?? '不是 Git 仓库');
    return serial(async () => {
      await ready;
      if (store.watches[repo.root] !== undefined) {
        delete store.watches[repo.root];
        await saveStore(store, filePath);
        logger.info(`git-watch: 停止监控 ${repo.root}`);
      }
      statuses.delete(repo.root);
      lastErrorSignature.delete(repo.root);
      return describe(cwd);
    });
  }

  /** 手动立即探测一次（仍按配置的自动模式执行拉取）。 */
  async function checkNow(cwd) {
    const repo = await inspect(cwd);
    if (!repo.ok) throw new MonitorError(repo.error ?? 'not-git', repo.message ?? '不是 Git 仓库');
    return serial(async () => {
      await ready;
      const watch = store.watches[repo.root];
      if (watch === undefined) throw new MonitorError('not-configured', '这个工作区还没有配置监控分支');
      await runWorkspace(repo.root);
      return describe(cwd);
    });
  }

  return {
    configure,
    clear,
    checkNow,
    describe,
    start,
    stop,
    intervalMs,
    filePath,
    /** 测试用：当前内存里的状态对象副本。 */
    statusOf(root) {
      const status = statuses.get(root);
      return status === undefined ? null : { ...status };
    },
    get ready() {
      return ready;
    }
  };
}

export { DEFAULT_INTERVAL_MS, MonitorError, createMonitor, pendingStatus };
