// dsh-plugin-git-watch — Git 操作层。
//
// 只负责调用 git 并把结果整理成结构化数据；不读写插件自己的持久化状态，
// 也不接触 HTTP / 定时器，便于单测。所有命令用 execFile 参数数组传递，
// 不经过 shell；分支名在进入这里前已对照 `git for-each-ref` 的真实分支校验。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 一次探测里最多展示的新提交数量。 */
const MAX_COMMITS = 30;
const DEFAULT_FETCH_TIMEOUT_MS = 20000;
const DEFAULT_PULL_TIMEOUT_MS = 60000;
/** 上游（for-each-ref）无法提供远端时，从这里找同名远程分支。 */
const PREFERRED_REMOTE = 'origin';

const MODES = ['notify', 'pull', 'rebase'];

function isMode(value) {
  return typeof value === 'string' && MODES.includes(value);
}

function tail(text, max = 2000) {
  const value = String(text ?? '').trim();
  return value.length > max ? value.slice(-max) : value;
}

/** 取 git 失败输出里第一行有信息量的文本，供状态消息展示。 */
function errorText(result) {
  if (result === null || result === undefined) return 'unknown error';
  if (result.killed === true) return 'git 命令超时';
  const raw = String(result.stderr ?? '').trim() || String(result.stdout ?? '').trim() || String(result.message ?? '').trim();
  const first = raw.split(/\r?\n/u).map((line) => line.trim()).find((line) => line !== '');
  if (first === undefined) return 'git exited with code ' + String(result.code ?? 1);
  return first.length > 300 ? first.slice(0, 300) + '…' : first;
}

function detailText(result) {
  if (result === null || result === undefined) return 'unknown error';
  if (result.killed === true) return 'git 命令超时';
  const raw = [String(result.stderr ?? ''), String(result.stdout ?? '')].filter((part) => part.trim() !== '').join('\n').trim();
  const text = raw === '' ? String(result.message ?? '') : raw;
  return tail(text, 1500) || 'git exited with code ' + String(result.code ?? 1);
}

/** 统一环境：非交互（不弹凭证提示/编辑器），固定英文输出便于解析。 */
function gitEnv(extra = {}) {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    LC_ALL: 'C',
    ...extra
  };
}

/**
 * 执行一条 git 命令（始终带 `-C cwd`），失败不抛异常，返回统一结果。
 * @param cwd 命令工作目录。
 * @param args git 子命令与参数。
 * @param options.timeoutMs 超时毫秒数。
 * @returns `{ok, stdout, stderr, code, killed, message}`。
 */
async function git(cwd, args, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_FETCH_TIMEOUT_MS;
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: gitEnv(options.env)
    });
    return { ok: true, stdout: String(stdout), stderr: String(stderr), code: 0, killed: false, message: '' };
  } catch (error) {
    const code = typeof error?.code === 'number' ? error.code : 1;
    return {
      ok: false,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? ''),
      code,
      killed: error?.killed === true,
      message: String(error?.message ?? error)
    };
  }
}

function parseUpstreamRef(upstreamRef) {
  const text = String(upstreamRef ?? '').trim();
  if (text === '') return null;
  return text.startsWith('refs/heads/') ? text.slice('refs/heads/'.length) : text;
}

/**
 * 查看一个目录的 Git 概况：仓库根、当前分支、本地分支及其跟踪的远端分支、是否有已跟踪改动。
 *
 * 对没有显式 upstream 的本地分支，按 `origin/<name>`、再按任意 `<remote>/<name>` 推断，
 * 这样常见的新建分支也能直接监控，不必先手工 `git branch --set-upstream-to`。
 *
 * @param cwd 会话工作目录（可以是仓库子目录）。
 * @returns `{ok:true, root, currentBranch, branches, dirty}` 或 `{ok:false, error, message}`。
 */
async function inspectRepository(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { ok: false, error: 'no-workspace', message: '缺少工作区目录' };
  }
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) {
    return { ok: false, error: 'not-git', message: errorText(top) };
  }
  const root = top.stdout.trim();
  if (root === '') return { ok: false, error: 'not-git', message: '无法确定 Git 仓库根目录' };

  const head = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const currentBranch = head.ok && head.stdout.trim() !== '' ? head.stdout.trim() : null;

  const branchResult = await git(root, [
    'for-each-ref',
    '--format=%(refname:short)%00%(upstream:remotename)%00%(upstream:remoteref)',
    'refs/heads'
  ]);
  if (!branchResult.ok) {
    return { ok: false, error: 'git-error', message: errorText(branchResult) };
  }
  const remoteResult = await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes']);
  const remoteRefs = remoteResult.ok
    ? remoteResult.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== '' && !line.endsWith('/HEAD'))
    : [];

  const branches = branchResult.stdout
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const parts = line.split('\0');
      const name = parts[0];
      let remote = parts[1] || null;
      let remoteBranch = parseUpstreamRef(parts[2]);
      // `branch.<name>.remote = .` 是本地分支跟踪，不是可以 fetch 的远端。
      if (remote === '.' || remote === '') remote = null;
      if (remote === null) {
        const preferred = PREFERRED_REMOTE + '/' + name;
        if (remoteRefs.includes(preferred)) {
          remote = PREFERRED_REMOTE;
          remoteBranch = name;
        } else {
          const found = remoteRefs.find((ref) => ref.endsWith('/' + name));
          if (found !== undefined) {
            const slash = found.indexOf('/');
            remote = found.slice(0, slash);
            remoteBranch = found.slice(slash + 1);
          }
        }
      }
      if (remote === null || remoteBranch === null || remoteBranch === '') {
        remote = null;
        remoteBranch = null;
      }
      return {
        name,
        remote,
        remoteBranch,
        upstream: remote === null ? null : remote + '/' + remoteBranch
      };
    });

  // 只把已跟踪文件的改动算作「不干净」：未跟踪文件通常不会妨碍 pull，真撞上同名路径时
  // git 自己会安全拒绝，因此不用它们来禁止自动拉取。
  const statusResult = await git(root, ['status', '--porcelain', '--untracked-files=no']);
  const dirty = statusResult.ok ? statusResult.stdout.trim() !== '' : false;

  return { ok: true, root, currentBranch, branches, dirty };
}

async function currentBranchOf(root) {
  const result = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return result.ok && result.stdout.trim() !== '' ? result.stdout.trim() : null;
}

async function isDirty(root) {
  const result = await git(root, ['status', '--porcelain', '--untracked-files=no']);
  return result.ok ? result.stdout.trim() !== '' : false;
}

async function listCommits(root, range, limit = MAX_COMMITS) {
  const result = await git(root, ['log', '-n', String(limit), '--format=%h%x00%s%x00%an', range]);
  if (!result.ok) return [];
  return result.stdout
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [hash, subject, author] = line.split('\0');
      return { hash: hash ?? '', subject: subject ?? '', author: author ?? '' };
    });
}

async function countAheadBehind(root, localRef, targetRef) {
  const result = await git(root, ['rev-list', '--left-right', '--count', `${localRef}...${targetRef}`]);
  if (!result.ok) return { ok: false, error: errorText(result) };
  const [aheadText, behindText] = result.stdout.trim().split(/\s+/u);
  const ahead = Number.parseInt(aheadText, 10);
  const behind = Number.parseInt(behindText, 10);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) {
    return { ok: false, error: '无法解析 git rev-list 输出：' + result.stdout.trim() };
  }
  return { ok: true, ahead, behind };
}

/**
 * 为没有本地 upstream 记录的分支查找远端同名分支。
 *
 * 先用 `git config` 读 `branch.<name>.remote/merge`；没有就按 `git remote`（origin 优先）
 * 逐个 `git ls-remote --heads` 查 `refs/heads/<name>`。只在本地引用还找不到上游时调用；
 * 远端确实没有同名分支时返回 null。
 */
async function resolveRemoteForBranch(cwd, branch, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const remoteConfig = await git(cwd, ['config', '--get', 'branch.' + branch + '.remote']);
  const mergeConfig = await git(cwd, ['config', '--get', 'branch.' + branch + '.merge']);
  const configuredRemote = remoteConfig.ok ? remoteConfig.stdout.trim() : '';
  const configuredMerge = mergeConfig.ok ? mergeConfig.stdout.trim() : '';
  if (configuredRemote !== '' && configuredRemote !== '.' && configuredMerge.startsWith('refs/heads/')) {
    return { remote: configuredRemote, remoteBranch: configuredMerge.slice('refs/heads/'.length) };
  }
  const remotesResult = await git(cwd, ['remote']);
  if (!remotesResult.ok) return null;
  const remotes = remotesResult.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  remotes.sort((a, b) => {
    if (a === b) return 0;
    if (a === PREFERRED_REMOTE) return -1;
    if (b === PREFERRED_REMOTE) return 1;
    return a.localeCompare(b);
  });
  for (const remote of remotes) {
    const listed = await git(cwd, ['ls-remote', '--heads', remote, 'refs/heads/' + branch], { timeoutMs });
    if (!listed.ok) continue;
    const found = listed.stdout
      .split(/\r?\n/u)
      .some((line) => line.trim().endsWith('\trefs/heads/' + branch));
    if (found) return { remote, remoteBranch: branch };
  }
  return null;
}

function baseStatus(watch, repo, info) {
  return {
    ok: true,
    kind: 'pending',
    message: '',
    checkedAt: Date.now(),
    repoRoot: repo?.root ?? null,
    branch: watch?.branch ?? null,
    mode: watch?.mode ?? 'notify',
    upstream: info?.upstream ?? null,
    remote: info?.remote ?? null,
    remoteBranch: info?.remoteBranch ?? null,
    currentBranch: repo?.currentBranch ?? null,
    dirty: repo?.dirty === true,
    ahead: 0,
    behind: 0,
    newCommits: []
  };
}

function failedStatus(watch, repo, info, errorCode, detail) {
  return {
    ...baseStatus(watch, repo, info),
    ok: false,
    kind: 'error',
    errorCode,
    detail: detail === undefined ? undefined : String(detail),
    message: detail === undefined ? errorCode : errorCode + ': ' + String(detail)
  };
}

/**
 * 探测并（可选）自动拉取一个被监控分支。
 *
 * 顺序：读取仓库概况 → `git fetch <remote> <branch>` 更新远程跟踪引用 → 比较本地分支与
 * 远程跟踪分支 → 有新提交且模式允许时，仅当当前分支就是被监控分支且没有已跟踪改动，
 * 才执行 `git pull --no-rebase --no-edit` 或 `git pull --rebase`。
 *
 * 探测不会 checkout、修改本地分支或跳过工作区改动；自动拉取失败时原样返回 git 的错误，
 * 不自动 abort 进行中的 merge/rebase。
 *
 * @param cwd 仓库工作目录（会被解析为仓库根目录）。
 * @param watch `{branch, mode}`：工作区里配置的监控目标。
 * @param options.auto 是否允许自动拉取（默认 true）；false 时只探测。
 * @param options.workspaceActivity 可选异步函数；返回 `{busy, active}`。`busy` 为 true 时
 *   即使满足其它拉取条件也只报告新提交，等工作区任务结束后由下一次探测再拉取。
 * @returns 结构化状态对象（见 baseStatus 字段）。
 */
async function checkWatch(cwd, watch, options = {}) {
  const auto = options.auto !== false;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const pullTimeoutMs = options.pullTimeoutMs ?? DEFAULT_PULL_TIMEOUT_MS;
  const emptyRepo = { root: null, currentBranch: null, dirty: false };
  const emptyInfo = { upstream: null, remote: null, remoteBranch: null };

  if (watch === null || typeof watch !== 'object' || typeof watch.branch !== 'string' || !isMode(watch.mode)) {
    return failedStatus(watch, emptyRepo, emptyInfo, 'bad-watch', '监控配置无效');
  }

  let repo;
  try {
    repo = await inspectRepository(cwd);
  } catch (error) {
    return failedStatus(watch, emptyRepo, emptyInfo, 'internal', String(error?.message ?? error));
  }
  if (!repo.ok) return failedStatus(watch, emptyRepo, emptyInfo, 'not-git', repo.message);

  let info = repo.branches.find((branch) => branch.name === watch.branch) ?? null;
  if (info === null) {
    return failedStatus(watch, repo, emptyInfo, 'branch-missing', '找不到本地分支 ' + watch.branch);
  }
  if (info.remote === null || info.remoteBranch === null) {
    // 本地 refs/remotes 里还没有上游引用时，去远端查一次同名分支（例如别人刚建的分支）。
    const resolved = await resolveRemoteForBranch(repo.root, watch.branch, { timeoutMs: fetchTimeoutMs });
    if (resolved !== null) {
      info = { ...info, remote: resolved.remote, remoteBranch: resolved.remoteBranch, upstream: resolved.remote + '/' + resolved.remoteBranch };
    }
  }
  if (info.remote === null || info.remoteBranch === null) {
    return failedStatus(watch, repo, info, 'no-remote', '分支 ' + watch.branch + ' 没有可跟踪的远程分支');
  }

  const localRef = 'refs/heads/' + watch.branch;
  const remoteRef = 'refs/remotes/' + info.remote + '/' + info.remoteBranch;

  const fetched = await git(repo.root, ['fetch', '--quiet', info.remote, info.remoteBranch], { timeoutMs: fetchTimeoutMs });
  if (!fetched.ok) {
    return failedStatus(watch, repo, info, 'fetch-failed', errorText(fetched));
  }

  let targetRef = remoteRef;
  let remoteShaResult = await git(repo.root, ['rev-parse', '--verify', '--quiet', remoteRef]);
  if (!remoteShaResult.ok) {
    // 少数自定义 fetch refspec 只写 FETCH_HEAD；仍然可以比较。
    remoteShaResult = await git(repo.root, ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD']);
    targetRef = 'FETCH_HEAD';
  }
  if (!remoteShaResult.ok) {
    return failedStatus(watch, repo, info, 'fetch-failed', '抓取后找不到远程分支引用 ' + info.upstream);
  }

  const counts = await countAheadBehind(repo.root, localRef, targetRef);
  if (!counts.ok) return failedStatus(watch, repo, info, 'git-error', counts.error);

  const currentBranch = await currentBranchOf(repo.root);
  const dirty = await isDirty(repo.root);
  const status = {
    ...baseStatus(watch, { ...repo, currentBranch, dirty }, info),
    ok: true,
    kind: counts.behind > 0 ? 'behind' : 'up-to-date',
    ahead: counts.ahead,
    behind: counts.behind,
    remoteSha: remoteShaResult.stdout.trim().split(/\r?\n/u)[0] ?? '',
    checkedAt: Date.now()
  };

  if (counts.behind > 0) {
    status.newCommits = await listCommits(repo.root, `${localRef}..${targetRef}`);
    status.message = `发现 ${counts.behind} 个新提交`;
  } else {
    status.message = '已是最新';
  }

  if (counts.behind === 0 || !auto || watch.mode === 'notify') {
    if (counts.behind > 0) status.autoReason = watch.mode === 'notify' ? 'notify' : 'manual';
    return status;
  }

  // 自动拉取要等工作区里的运行中任务全部结束：任务可能正在改文件，此时 pull 会打断或
  // 覆盖它的工作。这里只探测、报告，等下一次轮询再判断（任务结束后就能拉取）。
  let activity = null;
  if (typeof options.workspaceActivity === 'function') {
    try {
      activity = await options.workspaceActivity();
    } catch {
      activity = null; // 探测失败不误伤自动拉取；pull 前的 dirty/current-branch 检查仍然生效。
    }
  }
  if (activity !== null && activity !== undefined && activity.busy === true) {
    const active = Number.isFinite(activity.active) ? activity.active : 0;
    status.autoReason = 'workspace-busy';
    status.activeTasks = active;
    status.message = '发现 ' + counts.behind + ' 个新提交，但当前工作区还有运行中的任务，等待任务结束后再自动拉取';
    return status;
  }

  if (currentBranch !== watch.branch) {
    status.autoReason = 'not-current-branch';
    status.message = `发现 ${counts.behind} 个新提交，但当前不在分支 ${watch.branch}（当前：${currentBranch ?? '游离 HEAD'}），未自动拉取`;
    return status;
  }
  if (dirty) {
    status.autoReason = 'dirty';
    status.message = `发现 ${counts.behind} 个新提交，但工作区有未提交的改动，未自动拉取`;
    return status;
  }

  const pullArgs = watch.mode === 'rebase'
    ? ['pull', '--rebase', info.remote, info.remoteBranch]
    : ['pull', '--no-rebase', '--no-edit', info.remote, info.remoteBranch];
  const pulled = await git(repo.root, pullArgs, { timeoutMs: pullTimeoutMs });
  if (!pulled.ok) {
    return {
      ...status,
      ok: false,
      kind: 'pull-failed',
      detail: detailText(pulled),
      message: '自动拉取失败：' + errorText(pulled)
    };
  }

  const afterCounts = await countAheadBehind(repo.root, localRef, targetRef);
  if (!afterCounts.ok) {
    return {
      ...status,
      kind: 'pulled',
      pulled: true,
      pulledCount: counts.behind,
      pullMethod: watch.mode === 'rebase' ? 'rebase' : 'merge',
      message: '已自动拉取 ' + counts.behind + ' 个提交（拉取后统计失败：' + afterCounts.error + '）'
    };
  }
  return {
    ...status,
    ok: true,
    kind: 'pulled',
    pulled: true,
    pulledCount: counts.behind,
    pullMethod: watch.mode === 'rebase' ? 'rebase' : 'merge',
    ahead: afterCounts.ahead,
    behind: afterCounts.behind,
    newCommits: [],
    checkedAt: Date.now(),
    message: watch.mode === 'rebase'
      ? `已自动 pull --rebase，拉取 ${counts.behind} 个新提交`
      : `已自动 pull，拉取 ${counts.behind} 个新提交`
  };
}

export {
  MODES,
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_PULL_TIMEOUT_MS,
  MAX_COMMITS,
  checkWatch,
  countAheadBehind,
  currentBranchOf,
  detailText,
  errorText,
  git,
  inspectRepository,
  isDirty,
  resolveRemoteForBranch,
  isMode,
  listCommits
};
