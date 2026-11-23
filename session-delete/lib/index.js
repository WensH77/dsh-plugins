/**
 * dsh-plugin-session-delete — 宿主端。
 *
 * 给「已归档会话」的右键菜单提供「删除会话」动作：把该会话的**本机历史**真正删掉，
 * 而不是只从侧边栏隐藏（归档只是把 id 放进 `archivedSessionIds`，日志与 prompt 通道
 * 都还在）。
 *
 * 删除范围（都在本机上，按顺序）：
 *   1. 指向这个会话的定时任务（`schedule` 服务；`session` 型目标不会自愈，留着会反复投递失败）
 *   2. workspace 账本：`archivedSessionIds` / `pinnedSessionIds` / `workspaces[].sessionIds`
 *      —— 只通过 `workspaceRegistry` 的公开方法改，不手写 workspace.json
 *      （手写违反 `validateStoredState` 会在下次启动时让整个注册表起不来）
 *   3. 投影缓存 `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`
 *      （派生数据，没有删除 API，只能删文件）
 *   4. 会话目录本身 `~/.dsh/sessions/<projectKey(cwd)>/<sessionId>/`
 *      —— 整目录删，不能只删当前世代的日志文件（历史日志世代会残留，会话仍被 list 扫出来）
 *
 * 不碰的两样：
 *   - `~/.dsh/attachments/` 是内容寻址、多会话共享，不能按会话删；
 *   - 会话搜索索引不是 dsh 子系统（第三方 memory 插件按日志路径自愈），不去写它的库。
 *
 * 安全门禁：只接受本部署页面发来的 POST；只删**已归档**且**本进程没有活跃会话/Agent**
 * 的会话。运行中会话的日志目录被删会让后续 append 全部 ENOENT、并让 flock 互斥失效，
 * 这条线上不做。
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const name = 'session-delete';
/** `webServer` 提供端点；`workspaceRegistry` 是 workspace 账本的唯一可写入口。 */
const inject = ['webServer', 'workspaceRegistry'];

/** 端点路径（与 `lib/client.js` 的 DELETE_URL 保持一致）。 */
const DELETE_PATH = '/session-delete/delete';

/**
 * 会话 id 只允许路径安全字符。
 *
 * `SessionId` 在宿主里是未校验的品牌字符串，但会把 id 按 `encodeSegment` 变成目录名；
 * 含其它字符的 id 目录名与 id 不再相等，这里的「按目录名找会话」就不再成立，直接拒掉。
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/u;

/**
 * 写一个 JSON 响应。
 * @param res - Node 响应对象。
 * @param status - HTTP 状态码。
 * @param body - 可 JSON 序列化的响应体。
 */
function sendJson(res, status, body) {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store'
  });
  res.end(text);
}

/**
 * 请求是否来自本机回环地址。
 *
 * 只在宿主没有 `connection` 服务时兜底（测试、精简组合）。单看 `remoteAddress` 挡不住
 * 用户浏览器里任意页面向 127.0.0.1 发的请求。
 * @param req - Node 请求对象。
 * @returns 是否为本机回环来源。
 */
function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress;
  if (typeof address !== 'string') return false;
  return address === '::1' || /^127\./u.test(address) || /^::ffff:127\./iu.test(address);
}

/**
 * 请求是否来自本部署信任的页面。
 *
 * 优先用 `connection.isTrusted(req)`——它和 `/api` 同一套判定（Host 必须是本部署、
 * 跨站直接拒、带 Origin 时必须同源）。自定义 `webServer` 路由不经过 api-gateway 鉴权，
 * 所以端点必须自己判。
 * @param ctx - 宿主上下文。
 * @param req - Node 请求对象。
 * @returns 是否放行。
 */
function trustedRequest(ctx, req) {
  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined;
  if (connection !== undefined && typeof connection.isTrusted === 'function') return connection.isTrusted(req) === true;
  return isLoopbackRequest(req);
}

/**
 * 解析 DSH 家目录，与宿主 `dsh-home-paths` 的 `resolveDshHome` 同口径：
 * `DSH_HOME`（空白视为未设置）优先，其次 `~/.dsh`；`~` 前缀展开，最后转绝对路径。
 * @param env - 环境变量映射。
 * @param home - 用户家目录。
 * @returns DSH 家目录绝对路径。
 */
function dshHome(env = process.env, home = homedir()) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (configured !== '') {
    return resolve(configured.startsWith('~') ? join(home, configured.slice(1)) : configured);
  }
  return join(home, '.dsh');
}

/**
 * 会话日志根目录。
 *
 * 默认是 `<DSH_HOME>/sessions`（dsh-base 的 `session-persistence-jsonl.root`）。宿主实际
 * 组合可能改过这个根，所以先读持久化服务实例上的配置，读不到才回落默认值。
 * @param ctx - 宿主上下文。
 * @returns 日志根目录绝对路径。
 */
function sessionsRoot(ctx) {
  const persistence = typeof ctx?.get === 'function' ? ctx.get('sessionPersistence') : undefined;
  const configured = persistence?.config?.root;
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured);
  return join(dshHome(), 'sessions');
}

/**
 * 这个会话在磁盘上对应的目录（可能 0、1 或 2 个）。
 *
 * 目录名就是 `encodeSegment(sessionId)`：对路径安全 id 而言与 id 相同。老版本布局把
 * `session-` 前缀去掉、只用裸 uuid 做目录名，所以两种名字都找。
 * @param root - 会话日志根目录。
 * @param sessionId - 会话 id。
 * @returns 存在的会话目录绝对路径列表。
 */
async function findSessionDirs(root, sessionId) {
  const names = [...new Set([sessionId, sessionId.replace(/^session-/u, '')])].filter(candidate => candidate !== '');
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const found = [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    for (const candidate of names) {
      const dir = join(root, project.name, candidate);
      try {
        if ((await stat(dir)).isDirectory()) found.push(dir);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
  return found;
}

/**
 * 删掉这个会话的投影缓存文件（派生数据，删掉只会让下次打开时重建）。
 * @param home - DSH 家目录。
 * @param sessionId - 会话 id。
 * @returns 是否真的删掉了一个文件。
 */
async function removeProjectionCache(home, sessionId) {
  const directory = join(home, 'storages', 'session_projcache', 'sessions');
  const names = [...new Set([sessionId, sessionId.replace(/^session-/u, '')])].filter(candidate => candidate !== '');
  let removed = false;
  for (const candidate of names) {
    const file = join(directory, `${candidate}.json`);
    try {
      await stat(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      continue;
    }
    await rm(file, { force: true });
    removed = true;
  }
  return removed;
}

/**
 * 从 workspace 账本里摘掉这个会话（幂等）。
 *
 * 必须先 detach 再删目录：`Workspace.sessionIds` 的 getter 会用「注册时记住的路径」
 * 过滤失联 id，目录删掉后账本不会自己变小。
 * @param registry - `workspaceRegistry` 服务。
 * @param sessionId - 会话 id。
 * @returns 实际改动过的工作区 id 列表。
 */
async function detachFromWorkspaces(registry, sessionId) {
  const touched = [];
  for (const workspace of registry.list()) {
    if (!workspace.sessionIds.includes(sessionId)) continue;
    await workspace.detachSession(sessionId);
    touched.push(String(workspace.id));
  }
  return touched;
}

/**
 * 删掉指向这个会话的定时任务。
 *
 * `session` 型目标一旦会话消失不会自愈（每次投递都失败），所以在删会话前先清掉。
 * 没有 `schedule` 服务的组合直接跳过。
 * @param ctx - 宿主上下文。
 * @param sessionId - 会话 id。
 * @returns 删掉的任务数。
 */
async function removeSchedules(ctx, sessionId) {
  const schedule = typeof ctx?.get === 'function' ? ctx.get('schedule') : undefined;
  if (schedule === undefined) return 0;
  const entries = await schedule.catalog();
  let removed = 0;
  for (const entry of entries) {
    if (entry?.target?.kind !== 'session' || entry.target.sessionId !== sessionId) continue;
    try {
      await schedule.edit({ id: entry.id, action: 'delete' });
      removed += 1;
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: 删除定时任务 '${entry.id}' 失败：${String(error)}`);
    }
  }
  return removed;
}

/**
 * 判定会话是否还有**正在跑**的回合。
 *
 * 与核心同口径：`agent.status === 'running'`（`dsh-agent/src/archive-admission.ts:28`
 * 判断「归档要不要先停工作」用的就是这一条）。其余两种情况都不算占用：
 *
 *   - `sessions.get(id)` 里有：归档一个正在用的会话后它会一直留在进程内（读句柄、写租约都在，
 *     `lsof` 能看到 `session.lock` 还被 dsh web 持有）。按「加载过」拒绝会堵死最常见的
 *     「刚归档 → 马上删」。
 *   - Agent 存在但 `idle`：会话被某个窗口打开着，但没有回合在写。删掉日志目录只让那个残留
 *     对象之后的 append 落空（持久化层降级成 warn）；归档门禁也保证它不会自己开新回合。
 *
 * 也别用 `sessionPersistence.open(id,'write')` 去探测租约：目录不存在时它会顺手 mkdir。
 * @param ctx - 宿主上下文。
 * @param sessionId - 会话 id。
 * @returns 占用原因，或 undefined 表示可以删。
 */
function liveOccupation(ctx, sessionId) {
  if (typeof ctx?.get !== 'function') return undefined;
  if (ctx.get('agents')?.get?.(sessionId)?.status === 'running') return 'the session has a turn in progress';
  return undefined;
}

/**
 * `POST /session-delete/delete?session=<id>`：删除一个已归档会话的本机历史。
 * @param ctx - 宿主上下文。
 * @returns webServer handler。
 */
function createDeleteHandler(ctx) {
  return async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, code: 'method', message: 'only POST is allowed' });
      return;
    }
    if (!trustedRequest(ctx, req)) {
      sendJson(res, 403, { ok: false, code: 'remote', message: 'only requests from this deployment are accepted' });
      return;
    }
    let sessionId;
    try {
      sessionId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('session') ?? '';
    } catch {
      sendJson(res, 400, { ok: false, code: 'bad-request', message: 'unreadable request URL' });
      return;
    }
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      sendJson(res, 400, { ok: false, code: 'bad-session', message: 'the session id contains unsupported characters' });
      return;
    }
    const registry = ctx.workspaceRegistry;
    if (registry === undefined) {
      sendJson(res, 503, { ok: false, code: 'registry-unavailable', message: 'the workspace registry is not available' });
      return;
    }

    let directories;
    try {
      directories = await findSessionDirs(sessionsRoot(ctx), sessionId);
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: 查找会话目录失败（${sessionId}）：${String(error)}`);
      sendJson(res, 500, { ok: false, code: 'internal', message: 'the session history could not be deleted' });
      return;
    }

    // 已归档才删。例外：磁盘上已经没有这个会话的目录——那是上一次删到一半留下的现场，
    // 允许再调一次把账本收干净（幂等重试）。
    if (!registry.archivedSessionIds.includes(sessionId) && directories.length > 0) {
      sendJson(res, 409, { ok: false, code: 'not-archived', message: 'only archived sessions can be deleted' });
      return;
    }
    const occupation = liveOccupation(ctx, sessionId);
    if (occupation !== undefined) {
      sendJson(res, 409, { ok: false, code: 'live', message: occupation });
      return;
    }
    try {
      // 先删不可逆的东西，再动账本：只要账本还没改，中途失败就还能原样重试。
      for (const directory of directories) await rm(directory, { recursive: true, force: true });
      const projectionCache = await removeProjectionCache(dshHome(), sessionId);
      const schedules = await removeSchedules(ctx, sessionId);
      await registry.unpinSession(sessionId);
      const workspaces = await detachFromWorkspaces(registry, sessionId);
      // 「还活在本进程里」时不能取消归档：sessionQuery 会把活着的会话列进 session.list，
      // 取消归档会让它以「未分组」的活会话重新出现（0.1.0 的 bug）。保持归档，它被归组
      // 过滤排除，只在「已归档」筛选里留一行；重启后自动消失。
      const stillLoaded = typeof ctx.get === 'function' && ctx.get('sessions')?.get?.(sessionId) !== undefined;
      if (!stillLoaded) await registry.unarchiveSession(sessionId);
      sendJson(res, 200, {
        ok: true,
        sessionId,
        directories,
        projectionCache,
        workspaces,
        schedules,
        stillLoaded
      });
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: 删除会话 '${sessionId}' 失败：${String(error)}`);
      // 失败细节（可能含绝对路径）只进宿主日志，浏览器端一律按 code 换成自己的文案。
      sendJson(res, 500, { ok: false, code: 'internal', message: 'the session history could not be deleted' });
    }
  };
}

/**
 * 注册端点。
 * @param ctx - 宿主上下文。
 */
function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DELETE_PATH,
    handler: createDeleteHandler(ctx)
  }), 'session-delete: delete endpoint');
  ctx.logger?.info?.(`session-delete: 已注册 POST ${DELETE_PATH}`);
}

export { DELETE_PATH, apply, createDeleteHandler, findSessionDirs, inject, name };
export default { apply, inject, name };
