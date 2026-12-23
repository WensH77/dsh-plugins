// 浏览器端 smoke：在 vm 沙箱加载 lib/client.js，校验入口位置、双语文案与纯函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
let loaded = null;
const sandbox = {
  window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
  document: {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '', appendChild() {} }),
    head: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {}
  },
  console,
  encodeURIComponent,
  setTimeout,
  clearTimeout,
  fetch: async () => ({ json: async () => ({ ok: true }) }),
  Node: function Node() {},
  Element: function Element() {}
};
sandbox.react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value === undefined ? null : value })
};
sandbox.window.__ModuleLoader__ = {
  load: ({ factory }) => {
    loaded = factory((id) => {
      if (id in sandbox) return sandbox[id];
      throw new Error('unexpected require: ' + id);
    });
  }
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);

function createCtx() {
  const captured = { ns: '', dicts: null, slots: [], cleanups: [] };
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') captured.cleanups.push(dispose);
    },
    locale: {
      register(ns, dicts) {
        captured.ns = ns;
        captured.dicts = dicts;
      },
      bind: () => (key) => '[' + key + ']'
    },
    slots: {
      inject(name, fn) {
        return fn();
      },
      register(spec, component) {
        captured.slots.push({ spec, component });
        return () => {};
      }
    }
  };
  loaded.apply(ctx);
  return captured;
}

test('入口：标题栏右侧工具区最左侧的分支按钮 + 浮层，不使用右侧栏', () => {
  const captured = createCtx();
  assert.deepEqual([...loaded.inject], ['slots', 'locale']);
  assert.equal(captured.slots.length, 2);

  const header = captured.slots.find((entry) => entry.spec.name === 'conversation.session.header.utilities');
  assert.ok(header, '注册了会话标题栏入口');
  assert.equal(header.spec.id, 'dsh-plugin-git-watch');
  assert.equal(header.spec.order, -20);
  assert.ok(header.spec.order < -10, '排在内置 session-panel(-10) 等所有工具之前');
  assert.equal(typeof header.component, 'function');
  assert.equal(header.spec.locale, 'gitWatch');
  assert.equal(typeof header.spec.inject, 'function');
  const headerProps = header.spec.inject('sess-1');
  assert.equal(headerProps.sessionId, 'sess-1');
  assert.equal(typeof headerProps.popover.open, 'function');

  const overlay = captured.slots.find((entry) => entry.spec.name === 'shell.overlay');
  assert.ok(overlay, '注册了 shell.overlay 浮层');
  assert.equal(overlay.spec.id, 'dsh-plugin-git-watch.popover');
  assert.equal(typeof overlay.component, 'function');

  assert.ok(!captured.slots.some((entry) => entry.spec.name.startsWith('sidebar.')), '没有注册任何右侧栏槽位');
  assert.ok(!/sidebarRight|sidebar\.right\.pane/.test(code), '客户端不依赖右侧栏服务');
  assert.ok(!/sidebarRight/.test(code), '客户端不依赖 sidebarRightTabs');
});

test('文案：中英文键集一致，所有 t("...") 用到的键都存在', () => {
  const captured = createCtx();
  const zh = Object.keys(captured.dicts.zh).sort();
  const en = Object.keys(captured.dicts.en).sort();
  assert.deepEqual(zh, en);
  const used = new Set([...code.matchAll(/\bt\("([^"]+)"/g)].map((match) => match[1]));
  for (const key of used) {
    assert.ok(key in captured.dicts.zh, '中文缺少键 ' + key);
    assert.ok(key in captured.dicts.en, '英文缺少键 ' + key);
  }
});

test('顶部按钮：分支 fork 图标，点击切换浮层状态', () => {
  const captured = createCtx();
  const header = captured.slots.find((entry) => entry.spec.name === 'conversation.session.header.utilities');
  const t = (key) => key;
  const popover = loaded.createPopoverStore();
  const rendered = header.component({ sessionId: 'sess-1', popover, t });
  assert.equal(rendered.type, 'span');
  const button = rendered.children[0];
  assert.equal(button.type, 'button');
  assert.equal(button.props["data-git-watch-trigger"], true);
  assert.equal(button.props["aria-haspopup"], "dialog");
  assert.equal(button.props["aria-expanded"], false);
  const iconElement = button.children[0];
  assert.equal(typeof iconElement.type, 'function');
  const icon = iconElement.type(iconElement.props);
  assert.equal(icon.type, 'svg');
  assert.equal(icon.children.filter((child) => child.type === 'circle').length, 3, 'fork 图标有三个节点');
  assert.equal(button.props.onClick.length, 1);

  button.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ top: 10, bottom: 38, left: 700, right: 728 }) } });
  assert.equal(popover.get().open, true);
  assert.equal(popover.get().sessionId, 'sess-1');
  assert.equal(popover.get().anchor.bottom, 38);

  const again = header.component({ sessionId: 'sess-1', popover, t });
  assert.equal(again.children[0].props["aria-expanded"], true, '打开后再次渲染应显示为展开');
  popover.close();
  assert.equal(popover.get().open, false);
  const closed = header.component({ sessionId: 'sess-1', popover, t });
  assert.equal(closed.children[0].props["aria-expanded"], false);

  // 关闭时（Esc / 关闭按钮）把焦点还给触发按钮
  let focused = 0;
  const trigger = { focus: () => { focused += 1; }, isConnected: true, getBoundingClientRect: () => ({ top: 10, bottom: 38, left: 700, right: 728 }) };
  closed.children[0].props.onClick({ currentTarget: trigger });
  popover.close({ restoreFocus: true });
  assert.equal(focused, 1);
  assert.equal(popover.get().open, false);
});

test('状态文案与颜色映射', () => {
  const captured = createCtx();
  const t = (key, params) => key + (params ? JSON.stringify(params) : '');
  assert.equal(loaded.statusText(t, { kind: 'pending' }), 'status.pending');
  assert.equal(loaded.statusText(t, { kind: 'up-to-date' }), 'status.upToDate');
  assert.ok(loaded.statusText(t, { kind: 'behind', behind: 2, autoReason: 'notify' }).startsWith('status.behindNotify{"n":2}'));
  assert.ok(loaded.statusText(t, { kind: 'behind', behind: 2, autoReason: 'dirty' }).startsWith('status.behindDirty{"n":2}'));
  assert.ok(loaded.statusText(t, { kind: 'behind', behind: 2, autoReason: 'workspace-busy', activeTasks: 3 }).startsWith('status.behindWorkspaceBusy{"n":2,"active":3}'));
  assert.ok(loaded.statusText(t, { kind: 'behind', behind: 2, autoReason: 'workspace-busy' }).startsWith('status.behindWorkspaceBusyNoCount{"n":2,"active":0}'));
  assert.ok(loaded.statusText(t, { kind: 'behind', behind: 2, autoReason: 'not-current-branch', currentBranch: 'dev', branch: 'main' }).includes('dev'));
  assert.ok(loaded.statusText(t, { kind: 'pulled', pullMethod: 'rebase', pulledCount: 3 }).startsWith('status.pulledRebase{"n":3}'));
  assert.ok(loaded.statusText(t, { kind: 'pulled', pullMethod: 'merge', pulledCount: 1 }).startsWith('status.pulled{"n":1}'));
  assert.equal(loaded.statusText(t, { kind: 'pull-failed' }), 'status.pullFailed');
  assert.equal(loaded.statusText(t, { kind: 'error', errorCode: 'fetch-failed' }), 'status.error.fetchFailed');
  assert.equal(loaded.statusText(t, { kind: 'error', errorCode: 'internal' }), 'status.error.generic');
  assert.equal(loaded.toneOf({ kind: 'up-to-date' }), 'ok');
  assert.equal(loaded.toneOf({ kind: 'pulled' }), 'ok');
  assert.equal(loaded.toneOf({ kind: 'behind' }), 'warn');
  assert.equal(loaded.toneOf({ kind: 'pull-failed' }), 'error');
  assert.equal(loaded.toneOf({ kind: 'error' }), 'error');
  assert.equal(loaded.toneOf({ kind: 'pending' }), 'idle');

  // 宿主错误码 → 当前语言文案（英文界面不再回显宿主的中文 message）
  const keyOnly = (key) => key;
  assert.equal(loaded.failureText(keyOnly, { code: 'not-git', message: '不是仓库' }, 409), 'request.notGit');
  assert.equal(loaded.failureText(keyOnly, { code: 'no-remote', message: '没有远程分支' }, 409), 'request.noRemote');
  assert.equal(loaded.failureText(keyOnly, { code: 'not-configured', message: '未配置' }, 409), 'request.notConfigured');
  assert.equal(loaded.failureText(keyOnly, { code: 'untrusted', message: '只接受同源' }, 403), 'request.untrusted');
  assert.equal(loaded.failureText(keyOnly, { code: 'no-session' }, 404), 'staleSession');
  assert.equal(loaded.failureText(keyOnly, { code: 'other', message: 'raw detail' }, 400), 'raw detail');
  assert.equal(loaded.failureText(keyOnly, null, 500), 'HTTP 500');
});

test('默认分支与端点地址', () => {
  const repo = {
    currentBranch: 'dev',
    branches: [
      { name: 'main', upstream: 'origin/main' },
      { name: 'dev', upstream: 'origin/dev' },
      { name: 'local', upstream: null }
    ]
  };
  assert.equal(loaded.defaultBranchOf(repo), 'dev');
  assert.equal(loaded.defaultBranchOf({ currentBranch: 'local', branches: repo.branches }), 'local');
  assert.equal(loaded.defaultBranchOf({ currentBranch: 'x', branches: [{ name: 'main', upstream: 'origin/main' }, { name: 'other', upstream: null }] }), 'main');
  assert.equal(loaded.defaultBranchOf({ currentBranch: 'x', branches: [{ name: 'local', upstream: null }] }), 'local');
  assert.equal(loaded.defaultBranchOf({ branches: [] }), '');
  assert.equal(loaded.stateUrl('sess 1'), '/git-watch/state?session=sess%201');
  assert.ok(capturedHasIcon());
});

function capturedHasIcon() {
  // 图标由按钮渲染测试覆盖；这里只确认导出的图标函数存在。
  return typeof loaded.BranchGlyph === 'function';
}
