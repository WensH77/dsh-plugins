// Git 操作层测试：真实本地裸仓库，不访问网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkWatch, inspectRepository, resolveRemoteForBranch } from '../lib/git.js';
import { commitFile, gitSync, makeFixture } from './helpers.mjs';

test('inspectRepository：仓库根、当前分支、上游与已跟踪改动', async () => {
  const fx = makeFixture();
  const root = realpathSync(fx.work);
  const sub = join(fx.work, 'sub');
  // 子目录也能解析到同一个仓库根
  mkdirSync(sub, { recursive: true });
  const repo = await inspectRepository(sub);
  assert.equal(repo.ok, true);
  assert.equal(repo.root, root);
  assert.equal(repo.currentBranch, 'main');
  assert.equal(repo.dirty, false);
  const main = repo.branches.find((b) => b.name === 'main');
  assert.deepEqual(main, { name: 'main', remote: 'origin', remoteBranch: 'main', upstream: 'origin/main' });

  writeFileSync(join(fx.work, 'a.txt'), 'changed\n');
  assert.equal((await inspectRepository(fx.work)).dirty, true);
  gitSync(fx.work, ['checkout', '--', 'a.txt']);
  writeFileSync(join(fx.work, 'untracked.txt'), 'x\n');
  assert.equal((await inspectRepository(fx.work)).dirty, false, '未跟踪文件不算 dirty');

  const notGit = await inspectRepository(mkdtempSync(join(tmpdir(), 'git-watch-nogit-')));
  assert.equal(notGit.ok, false);
  assert.equal(notGit.error, 'not-git');
});

test('没有配置 upstream 的本地分支会按同名远程分支推断', async () => {
  const fx = makeFixture();
  gitSync(fx.work, ['checkout', '-q', '-b', 'feature']);
  // 在远端创建同名分支，但本地不设置 upstream
  gitSync(fx.pusher, ['checkout', '-q', '-b', 'feature']);
  commitFile(fx.pusher, 'feature.txt', 'f\n', 'feature commit');
  gitSync(fx.pusher, ['push', '-q', 'origin', 'feature']);
  const repo = await inspectRepository(fx.work);
  const feature = repo.branches.find((b) => b.name === 'feature');
  assert.equal(feature.upstream, null, '本地引用里还没有 origin/feature，列表阶段不猜');
  const resolved = await resolveRemoteForBranch(fx.work, 'feature');
  assert.deepEqual(resolved, { remote: 'origin', remoteBranch: 'feature' });
  const status = await checkWatch(fx.work, { branch: 'feature', mode: 'notify' });
  assert.equal(status.kind, 'behind');
  assert.equal(status.upstream, 'origin/feature');
  assert.equal(status.behind, 1);
  assert.equal(status.newCommits[0].subject, 'feature commit');
});

test('只探测：发现新提交、列出摘要，但不改动本地分支', async () => {
  const fx = makeFixture();
  const before = gitSync(fx.work, ['rev-parse', 'HEAD']);
  fx.pushChange('a.txt', 'two\n', 'remote second');
  const status = await checkWatch(fx.work, { branch: 'main', mode: 'notify' });
  assert.equal(status.ok, true);
  assert.equal(status.kind, 'behind');
  assert.equal(status.behind, 1);
  assert.equal(status.ahead, 0);
  assert.equal(status.autoReason, 'notify');
  assert.equal(status.newCommits.length, 1);
  assert.equal(status.newCommits[0].subject, 'remote second');
  assert.equal(status.newCommits[0].author, 'Test');
  assert.equal(gitSync(fx.work, ['rev-parse', 'HEAD']), before, '只探测不移动本地 HEAD');
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'one\n');
});

test('自动 pull：落后时直接拉取，更新工作区', async () => {
  const fx = makeFixture();
  fx.pushChange('a.txt', 'two\n', 'remote second');
  const status = await checkWatch(fx.work, { branch: 'main', mode: 'pull' });
  assert.equal(status.kind, 'pulled');
  assert.equal(status.pulled, true);
  assert.equal(status.pullMethod, 'merge');
  assert.equal(status.pulledCount, 1);
  assert.equal(status.behind, 0);
  assert.equal(status.ahead, 0);
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'two\n');
  assert.equal(gitSync(fx.work, ['rev-parse', 'main']), gitSync(fx.work, ['rev-parse', 'origin/main']));

  const again = await checkWatch(fx.work, { branch: 'main', mode: 'pull' });
  assert.equal(again.kind, 'up-to-date');
  assert.equal(again.pulled, undefined);
});

test('自动 pull --rebase：保留本地提交并把远端提交垫在下面', async () => {
  const fx = makeFixture();
  commitFile(fx.work, 'local.txt', 'local\n', 'local work');
  fx.pushChange('a.txt', 'remote\n', 'remote work');
  const status = await checkWatch(fx.work, { branch: 'main', mode: 'rebase' });
  assert.equal(status.kind, 'pulled');
  assert.equal(status.pullMethod, 'rebase');
  assert.equal(status.pulledCount, 1);
  assert.equal(status.ahead, 1);
  assert.equal(status.behind, 0);
  const log = gitSync(fx.work, ['log', '--format=%s', '-2']);
  assert.deepEqual(log.split('\n'), ['local work', 'remote work']);
  assert.equal(gitSync(fx.work, ['rev-list', '--count', '--merges', 'main']), '0', 'rebase 不产生 merge commit');
  assert.equal(readFileSync(join(fx.work, 'local.txt'), 'utf8'), 'local\n');
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'remote\n');
});

test('自动拉取等待工作区任务结束：busy 时只报告，空闲后再拉取', async () => {
  const fx = makeFixture();
  fx.pushChange('a.txt', 'two\n', 'remote second');
  const before = gitSync(fx.work, ['rev-parse', 'HEAD']);
  let activity = { busy: true, active: 2 };
  const waiting = await checkWatch(fx.work, { branch: 'main', mode: 'pull' }, { workspaceActivity: async () => activity });
  assert.equal(waiting.kind, 'behind');
  assert.equal(waiting.autoReason, 'workspace-busy');
  assert.equal(waiting.activeTasks, 2);
  assert.equal(waiting.behind, 1);
  assert.equal(waiting.newCommits[0].subject, 'remote second');
  assert.equal(gitSync(fx.work, ['rev-parse', 'HEAD']), before, '有运行中任务时不拉取');
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'one\n');

  activity = { busy: false, active: 0 };
  const pulled = await checkWatch(fx.work, { branch: 'main', mode: 'pull' }, { workspaceActivity: async () => activity });
  assert.equal(pulled.kind, 'pulled');
  assert.equal(pulled.pullMethod, 'merge');
  assert.equal(pulled.pulledCount, 1);
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'two\n');
});

test('自动 pull --rebase 同样等待工作区任务结束', async () => {
  const fx = makeFixture();
  fx.pushChange('a.txt', 'two\n', 'remote second');
  const before = gitSync(fx.work, ['rev-parse', 'HEAD']);
  const waiting = await checkWatch(fx.work, { branch: 'main', mode: 'rebase' }, { workspaceActivity: async () => ({ busy: true, active: 1 }) });
  assert.equal(waiting.kind, 'behind');
  assert.equal(waiting.autoReason, 'workspace-busy');
  assert.equal(gitSync(fx.work, ['rev-parse', 'HEAD']), before);
  const pulled = await checkWatch(fx.work, { branch: 'main', mode: 'rebase' }, { workspaceActivity: async () => ({ busy: false, active: 0 }) });
  assert.equal(pulled.kind, 'pulled');
  assert.equal(pulled.pullMethod, 'rebase');
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'two\n');
});

test('自动拉取安全闸：工作区有未提交改动时只报告', async () => {
  const fx = makeFixture();
  writeFileSync(join(fx.work, 'a.txt'), 'dirty\n');
  fx.pushChange('a.txt', 'remote\n', 'remote change');
  const before = gitSync(fx.work, ['rev-parse', 'HEAD']);
  const status = await checkWatch(fx.work, { branch: 'main', mode: 'pull' });
  assert.equal(status.kind, 'behind');
  assert.equal(status.autoReason, 'dirty');
  assert.equal(status.behind, 1);
  assert.equal(gitSync(fx.work, ['rev-parse', 'HEAD']), before);
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'dirty\n');
});

test('自动拉取安全闸：当前不在被监控分支时不拉取', async () => {
  const fx = makeFixture();
  gitSync(fx.work, ['checkout', '-q', '-b', 'feature']);
  const mainBefore = gitSync(fx.work, ['rev-parse', 'main']);
  fx.pushChange('a.txt', 'remote\n', 'remote change');
  const status = await checkWatch(fx.work, { branch: 'main', mode: 'rebase' });
  assert.equal(status.kind, 'behind');
  assert.equal(status.autoReason, 'not-current-branch');
  assert.equal(status.currentBranch, 'feature');
  assert.equal(gitSync(fx.work, ['rev-parse', 'main']), mainBefore);
  assert.equal(readFileSync(join(fx.work, 'a.txt'), 'utf8'), 'one\n');
});

test('错误：非 Git 目录、无远端分支、fetch 失败', async () => {
  const fx = makeFixture();
  const noGit = await checkWatch(mkdtempSync(join(tmpdir(), 'git-watch-x-')), { branch: 'main', mode: 'notify' });
  assert.equal(noGit.kind, 'error');
  assert.equal(noGit.errorCode, 'not-git');

  gitSync(fx.work, ['checkout', '-q', '-b', 'localonly']);
  commitFile(fx.work, 'l.txt', 'l\n', 'local only');
  const noRemote = await checkWatch(fx.work, { branch: 'localonly', mode: 'notify' });
  assert.equal(noRemote.kind, 'error');
  assert.equal(noRemote.errorCode, 'no-remote');

  const missing = await checkWatch(fx.work, { branch: 'nope', mode: 'notify' });
  assert.equal(missing.errorCode, 'branch-missing');

  gitSync(fx.work, ['remote', 'set-url', 'origin', join(fx.base, 'does-not-exist.git')]);
  const failed = await checkWatch(fx.work, { branch: 'main', mode: 'notify' });
  assert.equal(failed.kind, 'error');
  assert.equal(failed.errorCode, 'fetch-failed');
  assert.ok(failed.detail && failed.detail.length > 0);
});

test('本地领先时 up-to-date，不触发拉取', async () => {
  const fx = makeFixture();
  commitFile(fx.work, 'local.txt', 'l\n', 'local ahead');
  const status = await checkWatch(fx.work, { branch: 'main', mode: 'pull' });
  assert.equal(status.kind, 'up-to-date');
  assert.equal(status.ahead, 1);
  assert.equal(status.behind, 0);
});
