// 工作区活跃任务探测测试（纯函数 + 假 agents 服务）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspaceActivityProbe, isPathInWorkspace } from '../lib/activity.js';

test('isPathInWorkspace：同目录与子目录命中，前缀相同的其它目录不命中', () => {
  const root = '/tmp/git-watch-ws';
  assert.equal(isPathInWorkspace('/tmp/git-watch-ws', root), true);
  assert.equal(isPathInWorkspace('/tmp/git-watch-ws/sub/deep', root), true);
  assert.equal(isPathInWorkspace('/tmp/git-watch-ws-other', root), false);
  assert.equal(isPathInWorkspace('/tmp', root), false);
  assert.equal(isPathInWorkspace('', root), false);
  assert.equal(isPathInWorkspace(undefined, root), false);
  assert.equal(isPathInWorkspace('/tmp/x', ''), false);
});

test('createWorkspaceActivityProbe：只统计同工作区里 status=running 的会话', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'git-watch-activity-')));
  const repo = join(base, 'repo');
  const sub = join(repo, 'packages', 'sub');
  mkdirSync(sub, { recursive: true });
  const other = join(base, 'repo-other');
  mkdirSync(other);
  const agents = {
    list: () => [
      { id: 'a1', status: 'running', session: { id: 's1', header: { cwd: sub } } },
      { id: 'a2', status: 'idle', session: { id: 's2', header: { cwd: repo } } },
      { id: 'a3', status: 'running', session: { id: 's3', header: { cwd: other } } },
      { id: 'a4', status: 'running', session: { id: 's4', header: { cwd: repo } } },
      { id: 'a5', status: 'running', session: { id: 's5', header: {} } },
      null
    ]
  };
  const probe = createWorkspaceActivityProbe(agents);
  const result = probe(repo);
  assert.equal(result.busy, true);
  assert.equal(result.active, 2);
  assert.deepEqual(result.sessions.map((session) => session.id).sort(), ['s1', 's4']);

  const idle = createWorkspaceActivityProbe({ list: () => [{ status: 'idle', session: { id: 's9', header: { cwd: repo } } }] });
  const none = idle(repo);
  assert.equal(none.busy, false);
  assert.equal(none.active, 0);

  assert.equal(probe('').busy, false);
  assert.equal(createWorkspaceActivityProbe({ list: () => { throw new Error('boom'); } })(repo).busy, false);
});
