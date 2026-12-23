// 宿主端测试：经真实 apply + 假 ctx 调用四个端点，验证配置/探测/拉取/清除与安全校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { makeFixture } from './helpers.mjs';

const home = mkdtempSync(join(tmpdir(), 'git-watch-home-'));
process.env.DSH_HOME = home;
const { apply } = await import('../lib/index.js');

function createHost(fx, options = {}) {
  const routes = new Map();
  const agents = options.agents ?? [];
  const cleanups = [];
  const logs = [];
  const ctx = {
    logger: {
      info: (...args) => logs.push(args.join(' ')),
      warn: (...args) => logs.push(args.join(' ')),
      debug() {}
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      }
    },
    sessions: {
      get(id) {
        return id === 'sess-live' ? { header: { cwd: fx.work } } : undefined;
      }
    },
    agents: {
      list: () => agents
    },
    get(name) {
      if (name !== 'sessionPersistence') return undefined;
      return {
        async stat(id) {
          return id === 'sess-cold' ? { header: { cwd: fx.work } } : undefined;
        }
      };
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return dispose;
    }
  };
  apply(ctx, { intervalMs: 30000 });
  return {
    routes,
    logs,
    agents,
    stop() {
      for (const dispose of cleanups.reverse()) dispose();
    }
  };
}

async function call(handler, options = {}) {
  const method = options.method ?? 'GET';
  const url = options.url ?? '/';
  const body = options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body))];
  const req = Readable.from(body);
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:3080', ...(options.headers ?? {}) };
  const res = {
    status: 0,
    body: null,
    writeHead(code) {
      this.status = code;
    },
    end(text) {
      this.body = JSON.parse(text);
    }
  };
  await handler(req, res);
  return res;
}

test('GET /git-watch/state：活跃/冷会话、未知与畸形 id', async () => {
  const fx = makeFixture();
  const host = createHost(fx);
  try {
    assert.equal(host.routes.size, 4);
    const state = host.routes.get('/git-watch/state');

    const live = await call(state, { url: '/git-watch/state?session=sess-live' });
    assert.equal(live.status, 200);
    assert.equal(live.body.ok, true);
    assert.equal(live.body.repo.ok, true);
    assert.equal(live.body.repo.currentBranch, 'main');
    assert.equal(live.body.watch, null);
    assert.equal(live.body.status, null);
    assert.equal(live.body.intervalMs, 30000);
    assert.equal(live.body.repo.branches[0].upstream, 'origin/main');

    const cold = await call(state, { url: '/git-watch/state?session=sess-cold' });
    assert.equal(cold.status, 200);
    assert.equal(cold.body.repo.ok, true);

    const unknown = await call(state, { url: '/git-watch/state?session=sess-nope' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, 'no-session');

    const malformed = await call(state, { url: '/git-watch/state?session=..%2Fetc' });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.code, 'bad-session');

    const post = await call(state, { method: 'POST', url: '/git-watch/state?session=sess-live' });
    assert.equal(post.status, 405);
  } finally {
    host.stop();
  }
});

test('POST 写端点：同源校验、配置→检查→自动 pull→清除', async () => {
  const fx = makeFixture();
  const host = createHost(fx);
  try {
    const watch = host.routes.get('/git-watch/watch');
    const check = host.routes.get('/git-watch/check');
    const clear = host.routes.get('/git-watch/clear');
    const state = host.routes.get('/git-watch/state');
    const sameOrigin = { origin: 'http://127.0.0.1:3080' };

    const crossSite = await call(watch, { method: 'POST', body: { session: 'sess-live', branch: 'main', mode: 'notify' }, headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.body.code, 'untrusted');

    const wrongOrigin = await call(watch, { method: 'POST', body: { session: 'sess-live', branch: 'main', mode: 'notify' }, headers: { origin: 'http://evil.example' } });
    assert.equal(wrongOrigin.status, 403);

    const getOnly = await call(check, { method: 'GET', url: '/git-watch/check?session=sess-live' });
    assert.equal(getOnly.status, 405);

    const notConfigured = await call(check, { method: 'POST', body: { session: 'sess-live' }, headers: sameOrigin });
    assert.equal(notConfigured.status, 409);
    assert.equal(notConfigured.body.code, 'not-configured');

    const badBranch = await call(watch, { method: 'POST', body: { session: 'sess-live', branch: 'ghost', mode: 'notify' }, headers: sameOrigin });
    assert.equal(badBranch.status, 409);
    assert.equal(badBranch.body.code, 'branch-missing');

    const configured = await call(watch, { method: 'POST', body: { session: 'sess-live', branch: 'main', mode: 'notify' }, headers: sameOrigin });
    assert.equal(configured.status, 200);
    assert.equal(configured.body.state.watch.branch, 'main');
    assert.equal(configured.body.state.status.kind, 'up-to-date');

    fx.pushChange('a.txt', 'two\n', 'remote second');
    const checked = await call(check, { method: 'POST', body: { session: 'sess-live' }, headers: sameOrigin });
    assert.equal(checked.status, 200);
    assert.equal(checked.body.state.status.kind, 'behind');
    assert.equal(checked.body.state.status.behind, 1);

    const autoPull = await call(watch, { method: 'POST', body: { session: 'sess-live', branch: 'main', mode: 'pull' }, headers: sameOrigin });
    assert.equal(autoPull.status, 200);
    assert.equal(autoPull.body.state.watch.mode, 'pull');
    assert.equal(autoPull.body.state.status.kind, 'pulled');
    assert.equal(autoPull.body.state.status.pullMethod, 'merge');
    assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'two\n');

    const viaState = await call(state, { url: '/git-watch/state?session=sess-live' });
    assert.equal(viaState.body.watch.mode, 'pull');
    assert.equal(viaState.body.status.kind, 'pulled');

    const cleared = await call(clear, { method: 'POST', body: { session: 'sess-live' }, headers: sameOrigin });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.state.watch, null);
    assert.equal(cleared.body.state.status, null);
  } finally {
    host.stop();
  }
});

test('包清单与展示资源完整', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'dsh-plugin-git-watch');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.ok(pkg.files.includes('locale'));
  assert.ok(pkg.files.includes('icon.svg'));
  const zh = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'));
  assert.ok(zh.meta.title && zh.meta.description);
  assert.ok(en.meta.title && en.meta.description);
  assert.equal(zh.meta.title, '分支监控');
});

test('POST check：同工作区运行中的任务会推迟自动 pull，任务结束后再拉取', async () => {
  const fx = makeFixture();
  const agent = { id: 'agent-1', status: 'running', session: { id: 'sess-other', header: { cwd: fx.work } } };
  const host = createHost(fx, { agents: [agent] });
  try {
    const watch = host.routes.get('/git-watch/watch');
    const check = host.routes.get('/git-watch/check');
    const sameOrigin = { origin: 'http://127.0.0.1:3080' };

    const configured = await call(watch, { method: 'POST', body: { session: 'sess-live', branch: 'main', mode: 'pull' }, headers: sameOrigin });
    assert.equal(configured.status, 200);
    assert.equal(configured.body.state.status.kind, 'up-to-date');

    fx.pushChange('a.txt', 'two\n', 'remote second');
    const waiting = await call(check, { method: 'POST', body: { session: 'sess-live' }, headers: sameOrigin });
    assert.equal(waiting.status, 200);
    assert.equal(waiting.body.state.status.kind, 'behind');
    assert.equal(waiting.body.state.status.autoReason, 'workspace-busy');
    assert.equal(waiting.body.state.status.activeTasks, 1);
    assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'one\n', '运行中的任务未结束时不得拉取');

    agent.status = 'idle';
    const pulled = await call(check, { method: 'POST', body: { session: 'sess-live' }, headers: sameOrigin });
    assert.equal(pulled.status, 200);
    assert.equal(pulled.body.state.status.kind, 'pulled');
    assert.equal(pulled.body.state.status.pullMethod, 'merge');
    assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'two\n', '任务结束后下一次检查应拉取');
  } finally {
    host.stop();
  }
});

test('POST check：其它工作区的运行中任务不会阻塞本仓库拉取', async () => {
  const fx = makeFixture();
  const other = { id: 'agent-2', status: 'running', session: { id: 'sess-x', header: { cwd: '/tmp/some-other-workspace' } } };
  const host = createHost(fx, { agents: [other] });
  try {
    const watch = host.routes.get('/git-watch/watch');
    const check = host.routes.get('/git-watch/check');
    const sameOrigin = { origin: 'http://127.0.0.1:3080' };
    await call(watch, { method: 'POST', body: { session: 'sess-live', branch: 'main', mode: 'pull' }, headers: sameOrigin });
    fx.pushChange('a.txt', 'two\n', 'remote second');
    const pulled = await call(check, { method: 'POST', body: { session: 'sess-live' }, headers: sameOrigin });
    assert.equal(pulled.body.state.status.kind, 'pulled');
    assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'two\n');
  } finally {
    host.stop();
  }
});
