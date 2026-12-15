// dsh-plugin-what-doing — 宿主端 smoke 测试。
//
// 用假 ctx / 假 agent 直接跑注册与工具执行，不需要起 dsh web：
// 覆盖登记表纯逻辑、跨会话可见性、提示词挂载/释放、空闲与销毁自动收尾、
// 工具注册面与参数校验。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, inject, name } from '../lib/index.js';
import { createRegistry } from '../lib/registry.js';
import { CONTEXT_NAME, CONTEXT_ORDER } from '../lib/convention.js';

/** 造一个只包含本插件所需面的宿主上下文。 */
function fakeCtx({ agents = [], titles = new Map() } = {}) {
  const listeners = new Map();
  const effects = [];
  const tools = new Map();
  const ctx = {
    effects,
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      }
    },
    agents: { list: () => [...agents] },
    logger: { info() {}, warn() {} },
    get(service) {
      if (service !== 'sessionTitle') return undefined;
      return {
        get: (session) => {
          const title = titles.get(session?.id);
          return title === undefined ? undefined : { title };
        }
      };
    },
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return dispose;
    }
  };
  return {
    ctx,
    tools,
    listeners,
    emit: ctx.emit,
    cleanup() {
      for (const dispose of effects.reverse()) dispose();
      effects.length = 0;
    }
  };
}

/** 造一个假 agent，记录挂在它 scope 上的提示词 context 及释放。 */
function makeAgent(id, meta = {}) {
  const contexts = [];
  const released = [];
  const header = { cwd: meta.cwd ?? '/work/demo' };
  if (meta.parentSession !== undefined) header.parentSession = meta.parentSession;
  if (meta.origin !== undefined) header.origin = meta.origin;
  if (meta.delegationDepth !== undefined) header.delegationDepth = meta.delegationDepth;
  const agent = {
    id,
    session: { id, header },
    contexts,
    released,
    ctx: {
      systemPrompt: {
        context(def) {
          const record = { ...def, active: true };
          contexts.push(record);
          return () => {
            record.active = false;
            released.push(def.name);
          };
        }
      }
    }
  };
  return agent;
}

async function callTool(tool, args, agent) {
  return await tool.execute(args, agent === undefined ? {} : { agent });
}

test('导出面：插件名与 inject 声明', () => {
  assert.equal(name, 'what-doing');
  assert.deepEqual(inject, ['tools', 'agents', 'systemPrompt']);
});

test('registry：登记、更新、完成、恢复、移除', () => {
  let at = 1000;
  const registry = createRegistry({ now: () => at });
  const identity = { sessionId: 's1', workspace: '/w/a', title: '标题 A' };

  const created = registry.edit({ identity, task: '  改 A  ', files: [' a.js ', 'a.js', ''] });
  assert.equal(created.action, 'created');
  assert.equal(created.entry.task, '改 A');
  assert.deepEqual(created.entry.files, ['a.js']);
  assert.equal(created.entry.status, 'doing');
  assert.equal(created.entry.startedAt, 1000);
  assert.equal(created.entry.workspace, '/w/a');
  assert.equal(created.entry.title, '标题 A');

  // 默认读其他会话只看到 s1；s1 自己默认看不到自己。
  assert.equal(registry.read({ selfId: 's2' }).length, 1);
  assert.equal(registry.read({ selfId: 's1' }).length, 0);
  assert.equal(registry.read({ selfId: 's1', includeSelf: true }).length, 1);

  // 省略 files 保持原列表；只改更新时间；task 变化重置 startedAt。
  at = 2000;
  const updated = registry.edit({ identity, files: ['b.js', ' c.js '] });
  assert.equal(updated.action, 'updated');
  assert.equal(updated.entry.task, '改 A');
  assert.deepEqual(updated.entry.files, ['b.js', 'c.js']);
  assert.equal(updated.entry.startedAt, 1000);
  assert.equal(updated.entry.updatedAt, 2000);

  const taskChanged = registry.edit({ identity, task: '改 B' });
  assert.equal(taskChanged.entry.task, '改 B');
  assert.deepEqual(taskChanged.entry.files, ['b.js', 'c.js']);
  assert.equal(taskChanged.entry.startedAt, 2000);

  // 空数组清空文件。
  const cleared = registry.edit({ identity, files: [] });
  assert.deepEqual(cleared.entry.files, []);

  // 标记完成：默认也能读到；includeDone=false 只筛进行中。
  at = 3000;
  const done = registry.edit({ identity, status: 'done' });
  assert.equal(done.action, 'done');
  assert.equal(done.entry.status, 'done');
  assert.equal(done.entry.finishedAt, 3000);
  assert.equal(registry.read({ selfId: 's2' }).length, 1);
  assert.equal(registry.read({ selfId: 's2', includeDone: false }).length, 0);
  assert.equal(registry.read({ selfId: 's2', includeDone: true }).length, 1);
  assert.equal(registry.read({ selfId: 's2', includeDone: true })[0].endedReason, undefined);

  at = 3050;
  assert.equal(registry.read({ selfId: 's2', includeDone: true }).length, 1, 'done 不会随时间过期');

  // 完成后重新以 doing 登记 = 恢复；startedAt 重置。
  const revived = registry.edit({ identity, task: '下一件事', status: 'doing' });
  assert.equal(revived.action, 'revived');
  assert.equal(revived.entry.status, 'doing');
  assert.equal(revived.entry.startedAt, 3050);
  assert.equal(revived.entry.finishedAt, undefined);
  const doneAgain = registry.edit({ identity, status: 'done' });
  assert.equal(doneAgain.entry.finishedAt, 3050);
  at = 10 ** 12;
  assert.equal(registry.read({ selfId: 's2', includeDone: true }).length, 1, 'done 条目长期保留到显式移除');

  // 移除。
  const identity2 = { sessionId: 's2' };
  registry.edit({ identity: identity2, task: '待移除' });
  assert.deepEqual(registry.edit({ identity: identity2, remove: true }), { action: 'removed', removed: true, entry: null });
  assert.equal(registry.edit({ identity: identity2, remove: true }).removed, false);

  // 没有登记时标记完成是无操作，不抛错；首次登记必须有 task。
  const identity3 = { sessionId: 's3' };
  assert.equal(registry.edit({ identity: identity3, status: 'done' }).action, 'noop-done');
  assert.throws(() => registry.edit({ identity: identity3 }), /至少提供/);
  assert.throws(() => registry.edit({ identity: identity3, task: '   ' }), /非空的 task/);
  assert.throws(() => registry.edit({ identity: identity3, files: 'a.js' }), /字符串数组/);
  assert.throws(() => registry.edit({ identity: identity3, files: [1] }), /字符串路径/);
  assert.throws(() => registry.edit({ identity: identity3, status: 'paused' }), /doing.*done/);
});

test('registry：无过期清理，销毁收尾不删除条目，只有 remove 才清除', () => {
  let at = 1000;
  const registry = createRegistry({ now: () => at });
  registry.edit({ identity: { sessionId: 'a' }, task: '完成后长期保留' });
  registry.edit({ identity: { sessionId: 'a' }, status: 'done' });
  at = 10 ** 12;
  assert.equal(registry.read({ selfId: 'b', includeDone: true }).length, 1);
  assert.equal(registry.read({ selfId: 'b' }).length, 1, '默认 read 包含 done');
  registry.autoDone('a', 'disposed', at);
  assert.equal(registry.read({ selfId: 'b', includeDone: true }).length, 1, '销毁收尾不删除条目');
  registry.edit({ identity: { sessionId: 'a' }, remove: true });
  assert.equal(registry.read({ selfId: 'b', includeDone: true }).length, 0);
});

test('registry：autoStart 自动建登记、addFiles 自动补文件、手动登记接管', () => {
  let at = 1000;
  const registry = createRegistry({ now: () => at });
  const identity = { sessionId: 'a', workspace: '/w' };

  const started = registry.autoStart({ identity, task: '  收集攻略  ' });
  assert.equal(started.action, 'auto-created');
  assert.equal(started.entry.task, '收集攻略');
  assert.equal(started.entry.source, 'auto');
  assert.equal(started.entry.status, 'doing');
  assert.deepEqual(started.entry.files, []);
  assert.equal(started.entry.startedAt, 1000);

  // 进行中的登记不被后续任务消息覆盖。
  const kept = registry.autoStart({ identity, task: '别的任务' });
  assert.equal(kept.action, 'kept');
  assert.equal(kept.entry.task, '收集攻略');

  // 自动补文件：去重、合并、只追加新文件。
  at = 2000;
  const added = registry.addFiles('a', ['x.js', 'x.js', ' y.js ', '']);
  assert.deepEqual(added.files, ['x.js', 'y.js']);
  assert.equal(added.updatedAt, 2000);
  assert.deepEqual(registry.addFiles('a', ['y.js']).files, ['x.js', 'y.js']);
  assert.deepEqual(registry.addFiles('a', ['z.js']).files, ['x.js', 'y.js', 'z.js']);

  // 完成后不再自动补文件；新的任务消息覆盖旧 done 条目。
  registry.edit({ identity, status: 'done' }, 2500);
  assert.equal(registry.addFiles('a', ['late.js'], 2600), null);
  at = 3000;
  const restarted = registry.autoStart({ identity, task: '新任务' });
  assert.equal(restarted.action, 'auto-created');
  assert.equal(restarted.entry.task, '新任务');
  assert.deepEqual(restarted.entry.files, []);
  assert.equal(restarted.entry.startedAt, 3000);

  // 手动 edit 接管后 source=agent；后续任务消息不会覆盖它。
  const taken = registry.edit({ identity, files: ['manual.js'] }, 4000);
  assert.equal(taken.entry.source, 'agent');
  assert.deepEqual(taken.entry.files, ['manual.js']);
  assert.equal(registry.autoStart({ identity, task: '不覆盖' }, 5000).action, 'kept');
  assert.equal(registry.read({ selfId: 'b' })[0].task, '新任务');

  // 空任务不建登记；未知会话 addFiles 无操作。
  assert.equal(registry.autoStart({ identity: { sessionId: 'n' }, task: '   ' }).action, 'skipped');
  assert.equal(registry.addFiles('missing', ['a.js']), null);

  // 新回合允许 autoStart 用新任务替换旧的自动 doing 登记，但不动手动登记。
  const autoIdentity = { sessionId: 'auto-turn' };
  registry.autoStart({ identity: autoIdentity, task: '旧自动任务' }, 6000);
  const replaced = registry.autoStart({ identity: autoIdentity, task: '下一轮任务', replaceAuto: true }, 6100);
  assert.equal(replaced.action, 'auto-updated');
  assert.equal(replaced.entry.task, '下一轮任务');
  assert.deepEqual(replaced.entry.files, []);
  assert.equal(replaced.entry.source, 'auto');
  registry.edit({ identity, task: '手动任务', files: ['m.js'] }, 7000);
  const keptManual = registry.autoStart({ identity, task: '不要覆盖', replaceAuto: true }, 8000);
  assert.equal(keptManual.action, 'kept');
  assert.equal(keptManual.entry.task, '手动任务');
});

test('自动保底：任务消息自动登记、文件工具自动补文件、显式 edit 可接管与移除', async () => {
  const harness = fakeCtx();
  apply(harness.ctx);
  const main = makeAgent('main', { cwd: '/w/a' });
  const watcher = makeAgent('watcher', { cwd: '/w/b' });
  for (const agent of [main, watcher]) harness.emit('agent/created', { agent });
  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  // 人工消息 → 自动登记，出现「自动」标记。
  harness.emit('session/event', main.session, {
    type: 'user/message',
    time: 1000,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '收集一份伊苏树海攻略' }] }
  });
  let out = await callTool(read, {}, watcher);
  assert.match(out, /\[doing\|自动\]/);
  assert.match(out, /收集一份伊苏树海攻略/);
  assert.match(out, /（未列出）/);

  // 非任务消息（运行时上下文等）不登记也不覆盖。
  harness.emit('session/event', main.session, {
    type: 'user/message',
    time: 1100,
    data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'runtime context 文本' }] }
  });
  out = await callTool(read, {}, watcher);
  assert.match(out, /收集一份伊苏树海攻略/);
  assert.doesNotMatch(out, /runtime context 文本/);

  // edit / write / apply_patch 调用自动补文件；bash 等不算。
  harness.emit('session/event', main.session, {
    type: 'tool/call',
    time: 2000,
    data: { name: 'edit', arguments: JSON.stringify({ file_path: 'guides/ys-celceta.md' }) }
  });
  harness.emit('session/event', main.session, {
    type: 'tool/call',
    time: 2100,
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'tools/build_guide.py' }) }
  });
  harness.emit('session/event', main.session, {
    type: 'tool/call',
    time: 2200,
    data: { name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: guides/a.md\n*** Add File: guides/b.md\n*** End Patch' }) }
  });
  harness.emit('session/event', main.session, {
    type: 'tool/call',
    time: 2300,
    data: { name: 'bash', arguments: JSON.stringify({ command: 'echo ignored.js > x' }) }
  });
  out = await callTool(read, {}, watcher);
  assert.match(out, /guides\/ys-celceta\.md/);
  assert.match(out, /tools\/build_guide\.py/);
  assert.match(out, /guides\/a\.md/);
  assert.match(out, /guides\/b\.md/);
  assert.doesNotMatch(out, /ignored\.js/);

  // 子代理委派消息（agent-message）也自动登记，并去掉前缀。
  const sub = makeAgent('sub', { cwd: '/w/a', parentSession: 'main', origin: 'subagent', delegationDepth: 1 });
  harness.emit('agent/created', { agent: sub });
  harness.emit('session/event', sub.session, {
    type: 'user/message',
    time: 3000,
    data: {
      source: { kind: 'agent-message' },
      content: [{ type: 'text', text: 'Agent lead sent a message:\n\n调研日文资料\n补充说明' }]
    }
  });
  out = await callTool(read, {}, watcher);
  assert.match(out, /子代理/);
  assert.match(out, /正在做：调研日文资料/);
  assert.doesNotMatch(out, /sent a message/);

  // 显式 edit-what-doing 接管：source 变为 agent，任务与文件按手动的来。
  await callTool(edit, { task: '撰写伊苏树海攻略', files: ['guides/ys-celceta.md'] }, main);
  out = await callTool(read, {}, watcher);
  assert.match(out, /撰写伊苏树海攻略/);
  assert.doesNotMatch(out, /\[doing\|自动\]/);

  // 移除后不再被文件工具调用自动复活，直到新的任务消息到来。
  await callTool(edit, { remove: true }, main);
  harness.emit('session/event', main.session, {
    type: 'tool/call',
    time: 4000,
    data: { name: 'edit', arguments: JSON.stringify({ file_path: 'after-remove.js' }) }
  });
  out = await callTool(read, {}, watcher);
  assert.doesNotMatch(out, /会话 main \|/);
  harness.emit('session/event', main.session, {
    type: 'user/message',
    time: 5000,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '下一个任务' }] }
  });
  out = await callTool(read, {}, watcher);
  assert.match(out, /下一个任务/);
});

test('自动保底可关闭：autoRegister=false 时不从消息建登记也不自动补文件', async () => {
  const harness = fakeCtx();
  apply(harness.ctx, { autoRegister: false });
  const main = makeAgent('main');
  const watcher = makeAgent('watcher');
  for (const agent of [main, watcher]) harness.emit('agent/created', { agent });
  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  harness.emit('session/event', main.session, {
    type: 'user/message',
    time: 1000,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '任务消息' }] }
  });
  harness.emit('session/event', main.session, {
    type: 'tool/call',
    time: 1100,
    data: { name: 'edit', arguments: JSON.stringify({ file_path: 'a.js' }) }
  });
  assert.match(await callTool(read, {}, watcher), /没有登记/);

  // 手动工具仍然可用。
  await callTool(edit, { task: '手动登记', files: ['a.js'] }, main);
  const out = await callTool(read, {}, watcher);
  assert.match(out, /手动登记/);
  assert.match(out, /a\.js/);
});

test('新回合任务消息更新旧的自动登记，不覆盖手动登记', async () => {
  const harness = fakeCtx();
  apply(harness.ctx);
  const main = makeAgent('main');
  const watcher = makeAgent('watcher');
  for (const agent of [main, watcher]) harness.emit('agent/created', { agent });
  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  harness.emit('session/event', main.session, { type: 'turn/start', time: 100 });
  harness.emit('session/event', main.session, {
    type: 'user/message',
    time: 101,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧任务' }] }
  });
  assert.match(await callTool(read, {}, watcher), /旧任务/);

  // 下一回合：自动登记换成新任务。
  harness.emit('session/event', main.session, { type: 'turn/start', time: 200 });
  harness.emit('session/event', main.session, {
    type: 'user/message',
    time: 201,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '新任务' }] }
  });
  let out = await callTool(read, {}, watcher);
  assert.match(out, /新任务/);
  assert.doesNotMatch(out, /旧任务/);

  // 手动登记由 agent 自己维护，新回合消息不覆盖。
  await callTool(edit, { task: '手动长任务' }, main);
  harness.emit('session/event', main.session, { type: 'turn/start', time: 300 });
  harness.emit('session/event', main.session, {
    type: 'user/message',
    time: 301,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '用户新问题' }] }
  });
  out = await callTool(read, {}, watcher);
  assert.match(out, /手动长任务/);
  assert.doesNotMatch(out, /用户新问题/);
});

test('插件热重载：为所有活 agent 恢复最近任务登记', async () => {
  const running = makeAgent('running');
  running.status = 'running';
  running.session.snapshotEvents = () => [
    { type: 'turn/start', seq: 4, time: 500, data: { turn: 1 } },
    { type: 'user/message', seq: 8, time: 510, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '执行一个任务' }] } },
    { type: 'tool/call', seq: 19, time: 520, data: { name: 'edit', arguments: JSON.stringify({ file_path: 'auto.js' }) } },
    { type: 'tool/call', seq: 20, time: 530, data: { name: 'edit-what-doing', arguments: JSON.stringify({ task: '手动恢复的任务', files: ['manual.js'] }) } }
  ];
  const autoOnly = makeAgent('auto-only');
  autoOnly.status = 'running';
  autoOnly.session.snapshotEvents = () => [
    { type: 'turn/start', seq: 4, time: 600, data: { turn: 1 } },
    { type: 'user/message', seq: 8, time: 610, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '只靠自动登记' }] } },
    { type: 'tool/call', seq: 19, time: 620, data: { name: 'write', arguments: JSON.stringify({ file_path: 'written.md' }) } }
  ];
  const idle = makeAgent('idle');
  idle.status = 'idle';
  const recentIdle = Date.now() - 10000;
  idle.session.snapshotEvents = () => [
    { type: 'turn/start', seq: 4, time: recentIdle, data: { turn: 1 } },
    { type: 'user/message', seq: 8, time: recentIdle + 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '已结束的任务' }] } }
  ];
  const oldIdle = makeAgent('old-idle');
  oldIdle.status = 'idle';
  oldIdle.session.snapshotEvents = () => [
    { type: 'turn/start', seq: 4, time: 700, data: { turn: 1 } },
    { type: 'user/message', seq: 8, time: 710, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '很久以前的任务' }] } }
  ];
  const finished = makeAgent('finished');
  finished.status = 'idle';
  const recent = Date.now() - 5000;
  finished.session.snapshotEvents = () => [
    { type: 'turn/start', seq: 4, time: recent, data: { turn: 1 } },
    { type: 'user/message', seq: 8, time: recent + 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '明确完成的任务' }] } },
    { type: 'tool/call', seq: 9, time: recent + 20, data: { name: 'edit-what-doing', arguments: JSON.stringify({ task: '明确完成的任务', status: 'done' }) } }
  ];

  const harness = fakeCtx({ agents: [running, autoOnly, idle, finished, oldIdle] });
  apply(harness.ctx);
  const watcher = makeAgent('watcher');
  harness.emit('agent/created', { agent: watcher });
  const read = harness.tools.get('read-what-doing');

  let out = await callTool(read, {}, watcher);
  assert.match(out, /手动恢复的任务/);
  assert.match(out, /manual\.js/);
  assert.match(out, /已结束的任务/, 'idle 的 agent 也恢复最近任务');
  assert.match(out, /很久以前的任务/, '长期列表里旧活会话也恢复');
  assert.match(out, /\[done[^\]]*\][\s\S]*明确完成的任务/, '历史上明确标 done 的保持 done');
  out = await callTool(read, {}, watcher);
  assert.match(out, /只靠自动登记/);
  assert.match(out, /written\.md/);
  assert.match(out, /\[doing\|自动\]/);
  out = await callTool(read, { includeDone: false }, watcher);
  assert.doesNotMatch(out, /明确完成的任务/, 'includeDone=false 时隐藏已完成');
  out = await callTool(read, { includeDone: true }, watcher);
  assert.match(out, /明确完成的任务/);
});

test('强制调用：修改文件前必须先用过 read-what-doing 与 edit-what-doing', async () => {
  const harness = fakeCtx();
  apply(harness.ctx);
  const agent = makeAgent('agent');
  harness.emit('agent/created', { agent });
  harness.emit('agent/status', { agent, status: 'running' });
  const pre = harness.listeners.get('tools/pre-execute')[0];
  const allow = () => Promise.resolve({ kind: 'allow' });
  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  // 两个都没调用：改文件被拒，理由点名两个工具。
  let decision = await pre({ name: 'edit', agent }, allow);
  assert.equal(decision.kind, 'deny');
  assert.match(decision.reason, /read-what-doing/);
  assert.match(decision.reason, /edit-what-doing/);
  // 非文件工具不受影响。
  assert.equal((await pre({ name: 'bash', agent }, allow)).kind, 'allow');
  assert.equal((await pre({ name: 'read', agent }, allow)).kind, 'allow');

  // 只调 read：还缺 edit。
  await callTool(read, {}, agent);
  decision = await pre({ name: 'write', agent }, allow);
  assert.equal(decision.kind, 'deny');
  assert.match(decision.reason, /请先调用 edit-what-doing/);
  assert.doesNotMatch(decision.reason, /read-what-doing 和 edit-what-doing/);

  // 补齐 edit 后放行 edit / write / apply_patch / str_replace_editor。
  await callTool(edit, { task: '改文件' }, agent);
  for (const name of ['edit', 'write', 'apply_patch', 'str_replace_editor']) {
    assert.equal((await pre({ name, agent }, allow)).kind, 'allow', name + ' 放行');
  }

  // 新一轮 running 重置调用状态。
  harness.emit('agent/status', { agent, status: 'running' });
  decision = await pre({ name: 'edit', agent }, allow);
  assert.equal(decision.kind, 'deny');
  assert.match(decision.reason, /read-what-doing/);
  assert.match(decision.reason, /edit-what-doing/);
});

test('强制作风可关闭：enforceTools=false 时文件工具直接放行', async () => {
  const harness = fakeCtx();
  apply(harness.ctx, { enforceTools: false });
  const agent = makeAgent('agent');
  harness.emit('agent/created', { agent });
  harness.emit('agent/status', { agent, status: 'running' });
  const pre = harness.listeners.get('tools/pre-execute')[0];
  const decision = await pre({ name: 'edit', agent }, () => Promise.resolve({ kind: 'allow' }));
  assert.equal(decision.kind, 'allow');
});

test('主会话收到代理消息：恢复原任务，不把「子代理已完成」当新 task', async () => {
  const titles = new Map([['root2', '原标题任务']]);
  const harness = fakeCtx({ titles });
  apply(harness.ctx, { autoDoneOnIdle: true });
  const main = makeAgent('main');
  const watcher = makeAgent('watcher');
  const root2 = makeAgent('root2');
  for (const agent of [main, watcher, root2]) harness.emit('agent/created', { agent });
  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  // 主会话原有任务完成后，被子代理结果消息唤醒：恢复原任务。
  await callTool(edit, { task: '编写完整攻略', files: ['guide.md'] }, main);
  harness.emit('agent/status', { agent: main, status: 'idle' });
  harness.emit('session/event', main.session, {
    type: 'user/message',
    time: 2000,
    data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'Agent sub sent a message: 已完成，笔记在 /tmp/x.md' }] }
  });
  let out = await callTool(read, {}, watcher);
  assert.match(out, /编写完整攻略/);
  assert.doesNotMatch(out, /已完成，笔记/);

  // 没有历史登记的主会话被代理消息唤醒：回落到原标题，而不是消息正文。
  harness.emit('session/event', root2.session, {
    type: 'user/message',
    time: 3000,
    data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'Agent sub sent a message: 已完成' }] }
  });
  out = await callTool(read, {}, watcher);
  assert.match(out, /原标题任务/);
  assert.doesNotMatch(out, /Agent sub/);
});

test('工具注册面与提示词注入：已有 agent 补挂、新 agent 挂一次、释放可回收', () => {
  const existing = makeAgent('existing');
  const harness = fakeCtx({ agents: [existing] });
  apply(harness.ctx);

  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');
  assert.ok(edit, '注册 edit-what-doing');
  assert.ok(read, '注册 read-what-doing');
  assert.match(edit.description, /read-what-doing/);
  assert.match(read.description, /edit-what-doing|其他会话/);
  assert.deepEqual(edit.parameters.properties.status.enum, ['doing', 'done']);
  assert.equal(edit.parameters.properties.files.type, 'array');
  assert.equal(edit.parameters.properties.files.items.type, 'string');
  assert.equal(edit.parameters.properties.remove.type, 'boolean');
  assert.equal(read.parameters.properties.includeDone.type, 'boolean');
  assert.equal(read.parameters.properties.includeSelf.type, 'boolean');

  assert.equal(existing.contexts.length, 1, '已有活 agent 被补挂');
  const injected = existing.contexts[0];
  assert.equal(injected.name, CONTEXT_NAME);
  assert.equal(injected.order, CONTEXT_ORDER);
  assert.match(injected.text, /edit-what-doing/);
  assert.match(injected.text, /read-what-doing/);
  assert.match(injected.text, /status: "done"/);
  assert.match(injected.text, /remove: true/);
  assert.match(injected.text, /避让.*并行/);

  const fresh = makeAgent('fresh');
  harness.emit('agent/created', { agent: fresh });
  harness.emit('agent/created', { agent: fresh });
  assert.equal(fresh.contexts.length, 1, '同一 agent 重复 created 只挂一次');

  harness.emit('agent/disposed', { agent: fresh });
  assert.equal(fresh.contexts[0].active, false, 'agent 销毁时释放注入');

  harness.cleanup();
  assert.equal(existing.contexts[0].active, false, '插件卸载时释放全部注入');
  assert.equal(harness.tools.size, 0, '插件卸载时注销工具');
});

test('跨会话可见性：主会话 / 子代理 / 其他工作区共享同一张表', async () => {
  const titles = new Map([['main', '主会话标题'], ['sub', '子任务标题']]);
  const harness = fakeCtx({ titles });
  apply(harness.ctx);
  const main = makeAgent('main', { cwd: '/w/a' });
  const sub = makeAgent('sub', { cwd: '/w/a', parentSession: 'main', origin: 'subagent', delegationDepth: 1 });
  const other = makeAgent('other', { cwd: '/w/b' });
  for (const agent of [main, sub, other]) harness.emit('agent/created', { agent });

  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  const created = await callTool(edit, { task: '重构登记表', files: ['what-doing/lib/registry.js'] }, main);
  assert.match(created, /已登记（doing）/);
  assert.match(created, /重构登记表/);
  assert.match(created, /what-doing\/lib\/registry\.js/);

  let out = await callTool(read, {}, other);
  assert.match(out, /main/);
  assert.match(out, /主会话/);
  assert.match(out, /主会话标题/);
  assert.match(out, /\/w\/a/);
  assert.match(out, /重构登记表/);
  assert.match(out, /what-doing\/lib\/registry\.js/);

  // 自己默认看不到自己；includeSelf 可以看到。
  out = await callTool(read, {}, main);
  assert.match(out, /没有登记/);
  out = await callTool(read, { includeSelf: true }, main);
  assert.match(out, /main/);
  assert.match(out, /重构登记表/);

  // 子代理也能登记，其他会话能看到父会话与标题。
  await callTool(edit, { task: '写 smoke 测试', files: ['what-doing/test/smoke.mjs'] }, sub);
  out = await callTool(read, {}, other);
  assert.match(out, /sub/);
  assert.match(out, /子代理/);
  assert.match(out, /父会话：main/);
  assert.match(out, /子任务标题/);
  assert.match(out, /写 smoke 测试/);
  assert.match(out, /what-doing\/test\/smoke\.mjs/);

  // 并发登记：第三个会话登场，看到前面两个会话的全部登记。
  const third = makeAgent('third', { cwd: '/w/c' });
  harness.emit('agent/created', { agent: third });
  await callTool(edit, { task: '修另一个 bug', files: ['other.js'] }, third);
  out = await callTool(read, {}, main);
  assert.match(out, /sub/);
  assert.match(out, /third/);
  assert.match(out, /修另一个 bug/);
  assert.doesNotMatch(out, /refactor/i);

  // 文件列表替换、省略保持、空数组清空。
  let updated = await callTool(edit, { files: ['a.js', 'b.js'] }, third);
  assert.match(updated, /已更新登记/);
  assert.match(updated, /a\.js, b\.js/);
  updated = await callTool(edit, { task: '修另一个 bug（范围扩大）' }, third);
  assert.match(updated, /修另一个 bug（范围扩大）/);
  assert.match(updated, /a\.js, b\.js/);
  updated = await callTool(edit, { files: [] }, third);
  assert.match(updated, /（未列出）/);
});

test('完成与移除：默认列表保留 done 并显示状态，includeDone=false 只看进行中，remove 直接删除', async () => {
  const harness = fakeCtx();
  apply(harness.ctx);
  const one = makeAgent('one');
  const two = makeAgent('two');
  for (const agent of [one, two]) harness.emit('agent/created', { agent });
  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  await callTool(edit, { task: '做事', files: ['x.js'] }, one);
  const done = await callTool(edit, { status: 'done' }, one);
  assert.match(done, /已标记完成/);

  let out = await callTool(read, {}, two);
  assert.match(out, /\[done/);
  assert.match(out, /做事/);
  assert.match(out, /已完成 1 条/);
  out = await callTool(read, { includeDone: false }, two);
  assert.match(out, /没有进行中的登记/);
  assert.match(out, /includeDone=true/);

  // 完成后再登记会复活成 doing。
  const revived = await callTool(edit, { task: '再做事', status: 'doing' }, one);
  assert.match(revived, /已重新登记（doing）/);
  out = await callTool(read, {}, two);
  assert.match(out, /再做事/);

  // 直接移除。
  const removed = await callTool(edit, { remove: true }, one);
  assert.match(removed, /已移除/);
  out = await callTool(read, { includeDone: true }, two);
  assert.match(out, /没有登记/);
  assert.match(await callTool(edit, { remove: true }, one), /没有登记可移除/);
  assert.match(await callTool(edit, { status: 'done' }, two), /没有登记，无需标记完成/);
});

test('自动收尾：默认空闲保留登记，开启 autoDoneOnIdle 后空闲收尾；销毁时自动 done', async () => {
  const defaultHarness = fakeCtx();
  apply(defaultHarness.ctx);
  const idleAgent = makeAgent('idle-agent');
  const watcher0 = makeAgent('watcher0');
  for (const agent of [idleAgent, watcher0]) defaultHarness.emit('agent/created', { agent });
  const edit0 = defaultHarness.tools.get('edit-what-doing');
  const read0 = defaultHarness.tools.get('read-what-doing');
  await callTool(edit0, { task: '回合结束但仍保留' }, idleAgent);
  defaultHarness.emit('agent/status', { agent: idleAgent, status: 'idle' });
  const out0 = await callTool(read0, {}, watcher0);
  assert.match(out0, /回合结束但仍保留/, '默认空闲不自动收尾');
  assert.match(out0, /\[doing/);

  const harness = fakeCtx();
  apply(harness.ctx, { autoDoneOnIdle: true });
  const worker = makeAgent('worker');
  const watcher = makeAgent('watcher');
  for (const agent of [worker, watcher]) harness.emit('agent/created', { agent });
  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  await callTool(edit, { task: '改一批文件', files: ['a.js'] }, worker);
  assert.match(await callTool(read, {}, watcher), /改一批文件/);

  await callTool(edit, { task: '改另一批文件', files: ['b.js'] }, watcher);
  // worker 回合结束变为 idle → 自动 done，但 includeDone 仍可看到。
  harness.emit('agent/status', { agent: worker, status: 'idle' });
  let out = await callTool(read, { includeDone: false }, watcher);
  assert.doesNotMatch(out, /改一批文件/);
  out = await callTool(read, { includeDone: true }, watcher);
  assert.match(out, /改一批文件/);
  assert.match(out, /自动收尾/);

  // 非 idle 的状态变化不触发收尾。
  await callTool(edit, { task: '继续改', status: 'doing' }, worker);
  harness.emit('agent/status', { agent: worker, status: 'running' });
  out = await callTool(read, {}, watcher);
  assert.match(out, /继续改/);

  // agent 销毁 → 自动 done 并释放注入。
  harness.emit('agent/disposed', { agent: worker });
  out = await callTool(read, { includeDone: true }, watcher);
  assert.match(out, /继续改/);
  assert.match(out, /worker/);
  assert.equal(worker.contexts[0].active, false);

  // 配置关闭 autoDoneOnIdle / autoDoneOnDispose 时保留 doing。
  harness.cleanup();
  const offHarness = fakeCtx();
  apply(offHarness.ctx, { autoDoneOnIdle: false, autoDoneOnDispose: false });
  const a = makeAgent('a');
  const b = makeAgent('b');
  for (const agent of [a, b]) offHarness.emit('agent/created', { agent });
  const edit2 = offHarness.tools.get('edit-what-doing');
  const read2 = offHarness.tools.get('read-what-doing');
  await callTool(edit2, { task: '不自动收尾' }, a);
  offHarness.emit('agent/status', { agent: a, status: 'idle' });
  offHarness.emit('agent/disposed', { agent: a });
  const stillDoing = await callTool(read2, {}, b);
  assert.match(stillDoing, /不自动收尾/);
  assert.match(stillDoing, /\[doing\]/);
});

test('参数校验：没有会话身份不能登记，空操作与非法参数报错，read 可独立使用', async () => {
  const harness = fakeCtx();
  apply(harness.ctx);
  const agent = makeAgent('a');
  harness.emit('agent/created', { agent });
  const edit = harness.tools.get('edit-what-doing');
  const read = harness.tools.get('read-what-doing');

  await assert.rejects(() => callTool(edit, { task: '无身份' }, undefined), /会话 agent/);
  await assert.rejects(() => callTool(edit, {}, agent), /至少提供/);
  await assert.rejects(() => callTool(edit, { status: 'paused' }, agent));
  await assert.rejects(() => callTool(edit, { task: 'x', files: 'a.js' }, agent));
  await assert.rejects(() => callTool(edit, { task: 'x', files: [1] }, agent));
  assert.match(await callTool(edit, { status: 'done' }, agent), /没有登记/);

  // 没挂任何会话也能读（返回空表），不抛错。
  const out = await callTool(read, {}, undefined);
  assert.match(out, /没有登记/);
});
