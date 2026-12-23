// 监控调度层测试：配置持久化、手动检查、定时轮询与输入校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMonitor } from '../lib/monitor.js';
import { commitFile, gitSync, makeFixture } from './helpers.mjs';

const quiet = { info() {}, warn() {}, debug() {} };

function tempFile(name = 'state.json') {
  return join(mkdtempSync(join(tmpdir(), 'git-watch-state-')), name);
}

async function waitFor(check, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return false;
}

test('configure / describe / checkNow / clear 与配置文件往返', async () => {
  const fx = makeFixture();
  const root = realpathSync(fx.work);
  const file = tempFile();
  const monitor = createMonitor({ filePath: file, intervalMs: 30000, logger: quiet });
  await monitor.ready;

  const initial = await monitor.describe(fx.work);
  assert.equal(initial.repo.ok, true);
  assert.equal(initial.repo.root, root);
  assert.equal(initial.watch, null);
  assert.equal(initial.status, null);
  assert.equal(initial.intervalMs, 30000);

  const configured = await monitor.configure(fx.work, { branch: 'main', mode: 'notify' });
  assert.equal(configured.watch.branch, 'main');
  assert.equal(configured.watch.mode, 'notify');
  assert.equal(configured.status.kind, 'up-to-date');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(stored.version, 1);
  assert.equal(stored.watches[root].branch, 'main');
  assert.equal(stored.watches[root].mode, 'notify');

  fx.pushChange('a.txt', 'two\n', 'remote second');
  const checked = await monitor.checkNow(fx.work);
  assert.equal(checked.status.kind, 'behind');
  assert.equal(checked.status.behind, 1);
  assert.equal(checked.status.newCommits[0].subject, 'remote second');

  const pulled = await monitor.configure(fx.work, { branch: 'main', mode: 'pull' });
  assert.equal(pulled.watch.mode, 'pull');
  assert.equal(pulled.status.kind, 'pulled');
  assert.equal(pulled.status.pullMethod, 'merge');
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'two\n');

  // 新 monitor 从同一份配置启动，仍记得监控设置
  const reopened = createMonitor({ filePath: file, intervalMs: 30000, logger: quiet });
  await reopened.ready;
  const restored = await reopened.describe(fx.work);
  assert.equal(restored.watch.branch, 'main');
  assert.equal(restored.watch.mode, 'pull');

  const cleared = await reopened.clear(fx.work);
  assert.equal(cleared.watch, null);
  assert.equal(cleared.status, null);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).watches, {});
  monitor.stop();
  reopened.stop();
});

test('定时器按 intervalMs 自动探测新提交', async () => {
  const fx = makeFixture();
  const root = realpathSync(fx.work);
  const file = tempFile();
  const monitor = createMonitor({ filePath: file, intervalMs: 80, logger: quiet });
  await monitor.ready;
  await monitor.configure(fx.work, { branch: 'main', mode: 'notify' });
  assert.equal(monitor.statusOf(root).kind, 'up-to-date');

  fx.pushChange('a.txt', 'two\n', 'remote second');
  monitor.start();
  try {
    const seen = await waitFor(() => monitor.statusOf(root)?.kind === 'behind', 5000);
    assert.equal(seen, true, '定时器应在数个间隔内发现新提交');
    assert.equal(monitor.statusOf(root).behind, 1);
    assert.equal(monitor.statusOf(root).newCommits[0].subject, 'remote second');
  } finally {
    monitor.stop();
  }
});

test('configure 校验：非 Git、无效模式、缺失分支、无远端', async () => {
  const fx = makeFixture();
  const monitor = createMonitor({ filePath: tempFile(), intervalMs: 30000, logger: quiet });
  await monitor.ready;

  await assert.rejects(monitor.configure(mkdtempSync(join(tmpdir(), 'git-watch-nogit-')), { branch: 'main', mode: 'notify' }), (error) => error.code === 'not-git');
  await assert.rejects(monitor.configure(fx.work, { branch: 'main', mode: 'auto' }), (error) => error.code === 'bad-mode');
  await assert.rejects(monitor.configure(fx.work, { branch: 'ghost', mode: 'notify' }), (error) => error.code === 'branch-missing');
  await assert.rejects(monitor.configure(fx.work, { branch: '', mode: 'notify' }), (error) => error.code === 'branch-missing');

  gitSync(fx.work, ['checkout', '-q', '-b', 'localonly']);
  commitFile(fx.work, 'l.txt', 'l\n', 'local only');
  await assert.rejects(monitor.configure(fx.work, { branch: 'localonly', mode: 'notify' }), (error) => error.code === 'no-remote');
  monitor.stop();
});

test('checkNow / clear 在未配置的工作区返回明确错误', async () => {
  const fx = makeFixture();
  const monitor = createMonitor({ filePath: tempFile(), intervalMs: 30000, logger: quiet });
  await monitor.ready;
  await assert.rejects(monitor.checkNow(fx.work), (error) => error.code === 'not-configured');
  const cleared = await monitor.clear(fx.work);
  assert.equal(cleared.watch, null);
  monitor.stop();
});

test('新远端分支：本地没有上游记录也能配置并探测', async () => {
  const fx = makeFixture();
  gitSync(fx.work, ['checkout', '-q', '-b', 'feature']);
  gitSync(fx.pusher, ['checkout', '-q', '-b', 'feature']);
  commitFile(fx.pusher, 'feature.txt', 'f\n', 'feature work');
  gitSync(fx.pusher, ['push', '-q', 'origin', 'feature']);
  const monitor = createMonitor({ filePath: tempFile(), intervalMs: 30000, logger: quiet });
  await monitor.ready;
  const state = await monitor.configure(fx.work, { branch: 'feature', mode: 'notify' });
  assert.equal(state.watch.branch, 'feature');
  assert.equal(state.status.kind, 'behind');
  assert.equal(state.status.upstream, 'origin/feature');
  assert.equal(state.status.behind, 1);
  monitor.stop();
});

test('monitor：自动拉取前检查 workspaceActivity，忙时等待、空闲后拉取', async () => {
  const fx = makeFixture();
  let busy = true;
  let calls = 0;
  const monitor = createMonitor({
    filePath: tempFile(),
    intervalMs: 30000,
    logger: quiet,
    workspaceActivity: () => {
      calls += 1;
      return { busy, active: busy ? 1 : 0 };
    }
  });
  await monitor.ready;
  const initial = await monitor.configure(fx.work, { branch: 'main', mode: 'pull' });
  assert.equal(initial.status.kind, 'up-to-date');
  assert.equal(calls, 0, '没有新提交时不需要检查工作区任务（up-to-date 提前返回）');

  fx.pushChange('a.txt', 'two\n', 'remote second');
  const waiting = await monitor.configure(fx.work, { branch: 'main', mode: 'pull' });
  assert.equal(waiting.status.kind, 'behind');
  assert.equal(waiting.status.autoReason, 'workspace-busy');
  assert.equal(waiting.status.activeTasks, 1);
  assert.ok(calls >= 1);
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'one\n', '任务运行中不拉取');

  busy = false;
  const pulled = await monitor.checkNow(fx.work);
  assert.equal(pulled.status.kind, 'pulled');
  assert.equal(pulled.status.pullMethod, 'merge');
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'two\n');
  monitor.stop();
});
