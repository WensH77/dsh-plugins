// dsh-plugin-git-watch — 宿主端。
//
// 后台每 30 秒（可配置 intervalMs）探测每个工作区指定分支的远端新提交：
//   - 只提示：发现新提交只更新状态；
//   - 自动 pull / 自动 pull --rebase：条件满足时自动执行；
//   - 只有「当前分支就是被监控分支」且「没有已跟踪文件的未提交改动」才自动拉取，
//     不会自动 checkout、不会在冲突时自动 abort。
//
// 浏览器端通过四个端点读写：
//   GET  /git-watch/state?session=<id>   → 仓库概况 + 监控配置 + 最近状态
//   POST /git-watch/watch                → {session, branch, mode} 开始/修改监控并立即探测
//   POST /git-watch/check                → {session} 立即探测一次
//   POST /git-watch/clear                → {session} 停止监控该工作区
//
// 路径一律由会话 id 推出，客户端不能直接传路径。
import z from '@deepseek-ai/schemastery';
import { createMonitor, DEFAULT_INTERVAL_MS, MonitorError } from './monitor.js';
import { createWorkspaceActivityProbe } from './activity.js';

const name = 'git-watch';
const inject = ['webServer', 'sessions', 'agents'];
const SESSION_ID = /^[A-Za-z0-9_-]+$/;
const BODY_LIMIT = 64 * 1024;

const Config = z.object({
  intervalMs: z.number().default(DEFAULT_INTERVAL_MS)
});

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(body));
}

/** 会话 id → 该会话的工作目录；内存活跃会话优先，冷会话查落盘 header。 */
async function sessionCwd(ctx, sessionId) {
  const live = ctx.sessions.get(sessionId);
  if (live !== undefined && live !== null) return live.header?.cwd;
  const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined;
  if (persistence === undefined) return null;
  const stored = await persistence.stat(sessionId);
  return stored === undefined || stored === null ? null : stored.header?.cwd;
}

async function resolveCwd(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new HttpError(400, 'bad-session', 'missing or malformed session id');
  }
  const cwd = await sessionCwd(ctx, sessionId);
  if (cwd === null || cwd === undefined) {
    throw new HttpError(404, 'no-session', 'unknown session id ' + sessionId);
  }
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new HttpError(409, 'no-workspace', 'session has no cwd to derive a workspace from');
  }
  return cwd;
}

/**
 * 写操作同源检查：有副作用（尤其 check 可能触发 pull）的端点不能接受跨站页面请求。
 * 浏览器发 POST 会带 Origin；带 Sec-Fetch-Site: cross-site 的直接拒绝。
 */
function isTrustedRequest(req) {
  const headers = req.headers ?? {};
  const site = String(headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site === 'cross-site') return false;
  const origin = headers.origin;
  if (typeof origin === 'string' && origin !== '') {
    let originHost;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return false;
    }
    const host = String(headers['x-forwarded-host'] ?? headers.host ?? '').split(',')[0].trim().toLowerCase();
    if (host === '' || originHost !== host) return false;
  }
  return true;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > BODY_LIMIT) {
        done = true;
        reject(new HttpError(413, 'payload-too-large', 'request body is too large'));
        return;
      }
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new HttpError(400, 'bad-json', 'request body must be valid JSON'));
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new HttpError(400, 'bad-json', 'request body must be a JSON object'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

function failureResponse(ctx, res, error) {
  if (error instanceof MonitorError) {
    const status = error.code === 'not-configured' || error.code === 'branch-missing' || error.code === 'no-remote' || error.code === 'not-git' ? 409 : 400;
    sendJson(res, status, { ok: false, code: error.code, message: error.message });
    return;
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, { ok: false, code: error.code, message: error.message });
    return;
  }
  ctx.logger.warn('git-watch: 请求处理失败：' + String(error?.stack ?? error));
  sendJson(res, 500, { ok: false, code: 'internal', message: String(error?.message ?? error) });
}

/**
 * 注册四个端点。拆出来便于测试直接用假 ctx / monitor 调用。
 * @param ctx 宿主上下文（需要 webServer、sessions，可选 sessionPersistence）。
 * @param monitor createMonitor 返回的监控器。
 */
function registerRoutes(ctx, monitor) {
  const disposers = [];

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/git-watch/state',
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { ok: false, code: 'method', message: 'only GET is allowed' });
          return;
        }
        const url = new URL(req.url ?? '/', 'http://x');
        const cwd = await resolveCwd(ctx, url.searchParams.get('session') ?? '');
        const state = await monitor.describe(cwd);
        sendJson(res, 200, { ok: true, ...state });
      } catch (error) {
        failureResponse(ctx, res, error);
      }
    }
  }));

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/git-watch/watch',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method', message: 'only POST is allowed' });
          return;
        }
        if (!isTrustedRequest(req)) {
          sendJson(res, 403, { ok: false, code: 'untrusted', message: 'only same-origin requests are accepted' });
          return;
        }
        const body = await readJsonBody(req);
        const cwd = await resolveCwd(ctx, body.session);
        const state = await monitor.configure(cwd, { branch: body.branch, mode: body.mode });
        sendJson(res, 200, { ok: true, state });
      } catch (error) {
        failureResponse(ctx, res, error);
      }
    }
  }));

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/git-watch/check',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method', message: 'only POST is allowed' });
          return;
        }
        if (!isTrustedRequest(req)) {
          sendJson(res, 403, { ok: false, code: 'untrusted', message: 'only same-origin requests are accepted' });
          return;
        }
        const body = await readJsonBody(req);
        const cwd = await resolveCwd(ctx, body.session);
        const state = await monitor.checkNow(cwd);
        sendJson(res, 200, { ok: true, state });
      } catch (error) {
        failureResponse(ctx, res, error);
      }
    }
  }));

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/git-watch/clear',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method', message: 'only POST is allowed' });
          return;
        }
        if (!isTrustedRequest(req)) {
          sendJson(res, 403, { ok: false, code: 'untrusted', message: 'only same-origin requests are accepted' });
          return;
        }
        const body = await readJsonBody(req);
        const cwd = await resolveCwd(ctx, body.session);
        const state = await monitor.clear(cwd);
        sendJson(res, 200, { ok: true, state });
      } catch (error) {
        failureResponse(ctx, res, error);
      }
    }
  }));

  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 单个路由的清理失败不影响其余路由的回收。
      }
    }
  };
}

function apply(ctx, config) {
  const requested = Number(config?.intervalMs);
  const intervalMs = Number.isFinite(requested) && requested >= 100 ? Math.floor(requested) : DEFAULT_INTERVAL_MS;
  // 自动拉取前检查同一仓库根目录（含子目录）里是否还有运行中的会话/子代理。
  const workspaceActivity = createWorkspaceActivityProbe(ctx.agents);
  const monitor = createMonitor({ intervalMs, logger: ctx.logger, workspaceActivity });
  ctx.effect(() => {
    monitor.start();
    return () => monitor.stop();
  }, 'git-watch: poller');
  ctx.effect(() => registerRoutes(ctx, monitor), 'git-watch: routes');
  ctx.logger.info(`git-watch: 每 ${Math.round(intervalMs / 1000)} 秒探测一次（配置文件 ${monitor.filePath}）`);
}

export { Config, apply, inject, name, isTrustedRequest, readJsonBody, resolveCwd, registerRoutes, sessionCwd, sendJson };
export default { Config, apply, inject, name };
