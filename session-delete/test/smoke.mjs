/**
 * 宿主端冒烟测试：端点门禁 + 删除覆盖面。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真实 ~/.dsh。跑法：node test/smoke.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DELETE_PATH, apply, createDeleteHandler, findSessionDirs
} from '../lib/index.js';

let passed = 0;
const failures = [];

/** 断言并计数。 */
function check(label, condition) {
  if (condition) {
    passed += 1;
    return;
  }
  failures.push(label);
}

/** 断言相等并计数。 */
function checkEqual(label, actual, expected) {
  check(`${label}（实际 ${JSON.stringify(actual)}）`, Object.is(actual, expected));
}

const SESSION = 'session-11111111-2222-3333-4444-555555555555';
const OTHER = 'session-99999999-8888-7777-6666-555555555555';

const home = mkdtempSync(join(tmpdir(), 'session-delete-home-'));
const previousHome = process.env.DSH_HOME;
process.env.DSH_HOME = home;

const sessionsRoot = join(home, 'sessions');
const projectDir = join(sessionsRoot, '--tmp-project--');
const projcacheDir = join(home, 'storages', 'session_projcache', 'sessions');

/** 造一份会话目录与投影缓存。 */
function seedSession(id = SESSION, { legacyDir = false, cache = true } = {}) {
  const name = legacyDir ? id.replace(/^session-/u, '') : id;
  const dir = join(projectDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), 'log');
  writeFileSync(join(dir, 'session.lock'), '');
  if (cache) {
    mkdirSync(projcacheDir, { recursive: true });
    writeFileSync(join(projcacheDir, `${id}.json`), '{}');
  }
  return dir;
}

/** 假 res：记录状态码与 JSON 响应体。 */
function makeRes() {
  return {
    status: 0,
    headers: {},
    body: null,
    headersSent: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(text) {
      this.body = text === undefined ? null : JSON.parse(text);
    }
  };
}

/** 假 req。 */
function makeReq({ method = 'POST', session = SESSION, address = '127.0.0.1' } = {}) {
  const query = session === undefined ? '' : `?session=${encodeURIComponent(session)}`;
  return { method, url: `${DELETE_PATH}${query}`, socket: { remoteAddress: address } };
}

/**
 * 假宿主 ctx。
 * @param options - 归档集合、工作区、活跃状态、信任判定、schedule 服务。
 */
function makeCtx(options = {}) {
  const calls = [];
  const workspaces = options.workspaces ?? [{
    id: 'ws-1',
    sessionIds: [SESSION],
    detachSession: async (id) => { calls.push(['detach', id]); }
  }];
  const schedule = options.schedule ?? {
    catalog: async () => options.schedules ?? [],
    edit: async (request) => { calls.push(['schedule-delete', request.id]); return { id: request.id }; }
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const dispose = fn();
      return () => { if (typeof dispose === 'function') dispose(); };
    },
    get(name) {
      switch (name) {
        case 'connection': return { isTrusted: () => options.trusted !== false };
        case 'sessions': return { get: (id) => options.live === true && id === SESSION ? { id } : undefined };
        case 'agents': return {
          get: (id) => {
            if (id !== SESSION) return undefined;
            if (options.agent === 'running') return { id, status: 'running' };
            if (options.agent === 'idle') return { id, status: 'idle' };
            return undefined;
          }
        };
        case 'sessionPersistence': return { config: { root: options.root ?? sessionsRoot } };
        case 'schedule': return options.schedule === null ? undefined : schedule;
        default: return undefined;
      }
    },
    webServer: {
      register(route) { calls.push(['route', route]); return () => {}; }
    },
    workspaceRegistry: {
      archivedSessionIds: options.archived ?? [SESSION],
      list: () => workspaces,
      unarchiveSession: async (id) => { calls.push(['unarchive', id]); },
      unpinSession: async (id) => { calls.push(['unpin', id]); }
    }
  };
  return { ctx, calls };
}

/** 调一次端点并返回 { status, body }。 */
async function callDelete(ctx, request) {
  const res = makeRes();
  await createDeleteHandler(ctx)(request, res);
  return { status: res.status, body: res.body };
}

// ── 1. 装配面 ────────────────────────────────────────────────────────────────
{
  const { ctx, calls } = makeCtx();
  apply(ctx);
  const route = calls.find(([kind]) => kind === 'route')?.[1];
  check('apply 注册了一条 webServer 路由', route !== undefined);
  checkEqual('路由是 exact', route?.kind, 'exact');
  checkEqual('路由路径', route?.path, DELETE_PATH);
  checkEqual('路由挂在 /session-delete 下', DELETE_PATH.startsWith('/session-delete/'), true);
}

// ── 2. 门禁 ──────────────────────────────────────────────────────────────────
{
  const { ctx } = makeCtx();
  const result = await callDelete(ctx, makeReq({ method: 'GET' }));
  checkEqual('GET 被拒', result.status, 405);
  checkEqual('GET 的失败码', result.body?.code, 'method');
}
{
  const { ctx } = makeCtx({ trusted: false });
  const result = await callDelete(ctx, makeReq({ address: '10.0.0.9' }));
  checkEqual('非本部署来源被拒', result.status, 403);
  checkEqual('来源的失败码', result.body?.code, 'remote');
}
{
  const { ctx } = makeCtx();
  const result = await callDelete(ctx, makeReq({ session: '../etc/passwd' }));
  checkEqual('非法会话 id 被拒', result.status, 400);
  checkEqual('非法 id 的失败码', result.body?.code, 'bad-session');
}
{
  const dir = seedSession();
  const { ctx } = makeCtx({ archived: [OTHER] });
  const result = await callDelete(ctx, makeReq());
  checkEqual('未归档会话被拒', result.status, 409);
  checkEqual('未归档的失败码', result.body?.code, 'not-archived');
  check('被拒时目录原样保留', existsSync(dir));
}
{
  // 归档一个正在用的会话后，它仍留在进程内（写租约不释放）——这条不能拒，否则
  // 「刚归档 → 马上删」就走不通。但它还活着时不能取消归档，否则会以「未分组」冒出来。
  const dir = seedSession();
  const cache = join(projcacheDir, `${SESSION}.json`);
  const { ctx, calls } = makeCtx({ live: true });
  const result = await callDelete(ctx, makeReq());
  checkEqual('已加载但空闲的会话可以删', result.status, 200);
  check('已加载会话的目录也删掉了', !existsSync(dir));
  check('已加载会话的投影缓存也删掉了', !existsSync(cache));
  checkEqual('报告 stillLoaded', result.body?.stillLoaded, true);
  check('还活着时**不**取消归档', !calls.some(([kind]) => kind === 'unarchive'));
  check('仍然从工作区摘掉', calls.some(([kind]) => kind === 'detach'));
}
{
  const { ctx } = makeCtx({ agent: 'running' });
  const result = await callDelete(ctx, makeReq());
  checkEqual('有回合在跑的会话被拒', result.status, 409);
  checkEqual('回合在跑的失败码', result.body?.code, 'live');
}
{
  // 会话被某个窗口打开着但空闲（Agent 存在、status=idle）：可以删。
  const dir = seedSession();
  const { ctx, calls } = makeCtx({ agent: 'idle' });
  const result = await callDelete(ctx, makeReq());
  checkEqual('挂着空闲 Agent 的会话可以删', result.status, 200);
  check('空闲 Agent 会话的目录也删掉了', !existsSync(dir));
  check('空闲 Agent 不妨碍取消归档', calls.some(([kind]) => kind === 'unarchive'));
}
{
  const { ctx } = makeCtx();
  const res = makeRes();
  await createDeleteHandler({ ...ctx, workspaceRegistry: undefined })(makeReq(), res);
  checkEqual('没有 workspaceRegistry 时回 503', res.status, 503);
}

// ── 3. 删除覆盖面 ────────────────────────────────────────────────────────────
{
  const dir = seedSession();
  const cache = join(projcacheDir, `${SESSION}.json`);
  check('前置：会话目录存在', existsSync(dir));
  check('前置：投影缓存存在', existsSync(cache));
  const { ctx, calls } = makeCtx({
    schedules: [
      { id: 'sched-target', target: { kind: 'session', sessionId: SESSION } },
      { id: 'sched-other', target: { kind: 'session', sessionId: OTHER } },
      { id: 'sched-new', target: { kind: 'new' } }
    ]
  });
  const result = await callDelete(ctx, makeReq());
  checkEqual('删除成功返回 200', result.status, 200);
  checkEqual('响应 ok', result.body?.ok, true);
  checkEqual('响应带上会话 id', result.body?.sessionId, SESSION);
  checkEqual('找到 1 个会话目录', result.body?.directories?.length, 1);
  check('会话目录已删', !existsSync(dir));
  check('投影缓存已删', !existsSync(cache));
  checkEqual('报告清掉了投影缓存', result.body?.projectionCache, true);
  checkEqual('报告 stillLoaded 为 false', result.body?.stillLoaded, false);
  check('调了 unarchiveSession', calls.some(([kind]) => kind === 'unarchive'));
  check('调了 unpinSession', calls.some(([kind]) => kind === 'unpin'));
  check('调了 detachSession', calls.some(([kind]) => kind === 'detach'));
  checkEqual('只删指向这个会话的定时任务', result.body?.schedules, 1);
  checkEqual('删的是 sched-target', calls.filter(([kind]) => kind === 'schedule-delete').map(([, id]) => id).join(), 'sched-target');
}

// ── 4. 老布局（裸 uuid 目录）也要删掉 ────────────────────────────────────────
{
  const dir = seedSession(SESSION, { legacyDir: true });
  const result = await callDelete(makeCtx().ctx, makeReq());
  checkEqual('老布局也返回 200', result.status, 200);
  check('裸 uuid 目录已删', !existsSync(dir));
}

// ── 5. 日志目录已不存在：清账本但不算失败 ────────────────────────────────────
{
  const { ctx, calls } = makeCtx();
  const result = await callDelete(ctx, makeReq());
  checkEqual('没有目录时仍返回 200', result.status, 200);
  checkEqual('目录列表为空', result.body?.directories?.length, 0);
  check('仍清工作区账本', calls.some(([kind]) => kind === 'unarchive') && calls.some(([kind]) => kind === 'detach'));
}

// ── 5.5 归档记录还在、磁盘已空：允许再调一次把账本收干净（幂等重试）──────────
{
  const { ctx, calls } = makeCtx({ archived: [] });
  const result = await callDelete(ctx, makeReq());
  checkEqual('没有目录时不再要求已归档', result.status, 200);
  checkEqual('目录列表为空', result.body?.directories?.length, 0);
  check('重试也会清账本', calls.some(([kind]) => kind === 'detach'));
}

// ── 5.6 读目录失败：500，且账本一个都没动（可原样重试）──────────────────────
{
  const brokenRoot = join(home, 'sessions-broken');
  writeFileSync(brokenRoot, 'not a directory');
  const { ctx, calls } = makeCtx({ root: brokenRoot });
  const result = await callDelete(ctx, makeReq());
  checkEqual('读目录失败回 500', result.status, 500);
  checkEqual('失败码', result.body?.code, 'internal');
  check('失败时没动 unarchive', !calls.some(([kind]) => kind === 'unarchive'));
  check('失败时没动 detach', !calls.some(([kind]) => kind === 'detach'));
}

// ── 6. schedule 服务不存在时跳过清理 ────────────────────────────────────────
{
  const dir = seedSession();
  const { ctx } = makeCtx({ schedule: null });
  const result = await callDelete(ctx, makeReq());
  checkEqual('没有 schedule 服务也能删', result.status, 200);
  checkEqual('定时任务计数为 0', result.body?.schedules, 0);
  check('会话目录已删', !existsSync(dir));
}

// ── 7. findSessionDirs 只看会话目录 ─────────────────────────────────────────
{
  const root = mkdtempSync(join(tmpdir(), 'session-delete-scan-'));
  mkdirSync(join(root, '--a--', SESSION), { recursive: true });
  mkdirSync(join(root, '--b--', SESSION.replace(/^session-/u, '')), { recursive: true });
  mkdirSync(join(root, '--c--', OTHER), { recursive: true });
  const dirs = await findSessionDirs(root, SESSION);
  checkEqual('两个项目下各找到一份', dirs.length, 2);
  check('不把别的会话算进来', dirs.every((dir) => dir.includes(SESSION) || dir.endsWith(SESSION.replace(/^session-/u, ''))));
  checkEqual('不存在的根返回空', (await findSessionDirs(join(root, 'missing'), SESSION)).length, 0);
  rmSync(root, { recursive: true, force: true });
}

// ── 收尾 ────────────────────────────────────────────────────────────────────
if (previousHome === undefined) delete process.env.DSH_HOME;
else process.env.DSH_HOME = previousHome;
rmSync(home, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`\n${failures.length} 项失败：`);
  for (const label of failures) console.error(`  FAIL ${label}`);
  console.error(`\n共 ${passed + failures.length} 项，通过 ${passed} 项`);
  process.exit(1);
}
console.log(`共 ${passed} 项，全部通过`);
