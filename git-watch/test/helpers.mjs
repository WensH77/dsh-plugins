// 测试辅助：在临时目录里搭一个裸远程 + 本地工作仓库 + 另一个推送用的克隆。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function gitSync(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_EDITOR: 'true' }
  }).trim();
}

function commitFile(repo, filename, text, message) {
  writeFileSync(join(repo, filename), text);
  gitSync(repo, ['add', '--', filename]);
  gitSync(repo, ['commit', '-qm', message]);
}

function makeFixture(prefix = 'git-watch-test-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const remote = join(base, 'remote.git');
  gitSync(base, ['init', '--bare', '-q', remote]);
  gitSync(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const work = join(base, 'work');
  gitSync(base, ['init', '-q', work]);
  gitSync(work, ['config', 'user.email', 'test@example.com']);
  gitSync(work, ['config', 'user.name', 'Test']);
  gitSync(work, ['checkout', '-q', '-b', 'main']);
  writeFileSync(join(work, 'a.txt'), 'one\n');
  gitSync(work, ['add', '--', 'a.txt']);
  gitSync(work, ['commit', '-qm', 'initial']);
  gitSync(work, ['remote', 'add', 'origin', remote]);
  gitSync(work, ['push', '-q', '-u', 'origin', 'main']);
  const pusher = join(base, 'pusher');
  gitSync(base, ['clone', '-q', remote, pusher]);
  gitSync(pusher, ['config', 'user.email', 'test@example.com']);
  gitSync(pusher, ['config', 'user.name', 'Test']);
  return {
    base,
    remote,
    work,
    pusher,
    /** 在推送克隆里提交并推送到远端 → 模拟「远端有新提交」。 */
    pushChange(filename, text, message, branch = 'main') {
      commitFile(pusher, filename, text, message);
      gitSync(pusher, ['push', '-q', 'origin', branch]);
    }
  };
}

export { commitFile, gitSync, makeFixture };
