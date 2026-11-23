/**
 * 浏览器端冒烟测试：vm 加载 lib/client.js，假沙箱（迷你 React + 假 DOM + fetch 桩）。
 *
 * 覆盖：注册面、菜单项落位与可见条件、确认框渲染、成功/失败两条点击链路、Esc 关闭、
 * 错误码→文案映射。跑法：node test/client-smoke.mjs
 */
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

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

/**
 * 迷你 React：够这个插件用（createElement / useState / useEffect / useRef / useCallback）。
 * @returns 支持 mount/render/tree 的小运行时。
 */
function createMiniReact() {
  let component = null;
  let props = null;
  let hooks = [];
  let hookIndex = 0;
  let tree = null;
  let dirty = false;
  let rendering = false;
  let pendingEffects = [];

  /** 取当前渲染序号上的 hook 槽。 */
  function slot() {
    const index = hookIndex;
    hookIndex += 1;
    return { index, get: () => hooks[index], set: (value) => { hooks[index] = value; } };
  }

  /** 渲染一轮，处理渲染期间被 set 的状态。 */
  function render() {
    if (rendering || component === null) return;
    rendering = true;
    let guard = 0;
    do {
      dirty = false;
      hookIndex = 0;
      pendingEffects = [];
      tree = component(props);
      for (const effect of pendingEffects) effect();
      guard += 1;
    } while (dirty && guard < 50);
    rendering = false;
  }

  const React = {
    createElement(type, elementProps, ...children) {
      return { type, props: elementProps ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) };
    },
    useState(initial) {
      const target = slot();
      let current = target.get();
      if (current === undefined) {
        current = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
        target.set(current);
      }
      const state = current;
      const setState = (next) => {
        const value = typeof next === 'function' ? next(state.value) : next;
        if (Object.is(value, state.value)) return;
        state.value = value;
        dirty = true;
        if (!rendering) render();
      };
      return [state.value, setState];
    },
    useEffect(effect, deps) {
      const target = slot();
      let current = target.get();
      if (current === undefined) {
        current = { kind: 'effect', deps: undefined, cleanup: undefined };
        target.set(current);
      }
      const state = current;
      const changed = deps === undefined || state.deps === undefined
        || deps.length !== state.deps.length || deps.some((dep, index) => !Object.is(dep, state.deps[index]));
      state.deps = deps;
      if (!changed) return;
      pendingEffects.push(() => {
        if (typeof state.cleanup === 'function') state.cleanup();
        const cleanup = effect();
        state.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
      });
    },
    useRef(initial) {
      const target = slot();
      let current = target.get();
      if (current === undefined) {
        current = { kind: 'ref', value: { current: initial } };
        target.set(current);
      }
      return current.value;
    },
    useCallback(callback, deps) {
      const target = slot();
      let current = target.get();
      const changed = current === undefined || deps === undefined || current.deps === undefined
        || deps.length !== current.deps.length || deps.some((dep, index) => !Object.is(dep, current.deps[index]));
      if (changed) {
        current = { kind: 'callback', value: callback, deps };
        target.set(current);
      }
      return current.value;
    }
  };

  return {
    React,
    mount(nextComponent, nextProps) {
      component = nextComponent;
      props = nextProps;
      hooks = [];
      hookIndex = 0;
      render();
      return this;
    },
    render,
    get tree() { return tree; }
  };
}

/** 深度优先收集指定标签的元素。 */
function findAll(node, type) {
  const found = [];
  const walk = (current) => {
    if (current === null || current === undefined || typeof current !== 'object') return;
    if (current.type === type) found.push(current);
    for (const child of current.children ?? []) walk(child);
  };
  walk(node);
  return found;
}

/** 元素下所有文本（含子元素）。 */
function textOf(node) {
  if (typeof node === 'string') return node;
  if (node === null || node === undefined || typeof node !== 'object') return '';
  return (node.children ?? []).map(textOf).join('');
}

/** 假 document：记录 keydown 监听，供 Esc 用例手动触发。 */
function makeDocument() {
  const listeners = new Map();
  return {
    listeners,
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '', appendChild() {} }),
    head: { appendChild() {} },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    dispatch(type, event) {
      for (const handler of [...(listeners.get(type) ?? [])]) handler(event);
    }
  };
}

/** 加载客户端 bundle，返回其导出面。 */
function loadClient(sandbox) {
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const context = createContext(sandbox);
  runInContext(code, context, { filename: 'lib/client.js' });
  return sandbox.loaded;
}

/** 构造一次完整装配：假 ctx + 记录所有注册。 */
function createHarness({ archivedSessionIds = [], fetchImpl, retainedBy = {} } = {}) {
  const mini = createMiniReact();
  const document = makeDocument();
  const registered = {
    menus: [],
    icons: [],
    overlays: [],
    locales: [],
    notices: [],
    routes: [],
    fetches: [],
    warnings: [],
    refreshes: 0,
    localeNamespace: null
  };
  const sandboxConsole = {
    log: () => {},
    error: () => {},
    warn: (...args) => { registered.warnings.push(args); }
  };
  const sandbox = {
    window: {},
    document,
    console: sandboxConsole,
    fetch: async (url, init) => {
      registered.fetches.push({ url, init });
      if (fetchImpl === undefined) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      return fetchImpl(url, init);
    },
    react: mini.React,
    encodeURIComponent,
    setTimeout,
    clearTimeout
  };
  sandbox.window.__ModuleLoader__ = {
    load({ id, factory }) {
      sandbox.loaded = { id, ...factory((name) => (name === 'react' ? mini.React : sandbox[name])) };
    }
  };
  const loaded = loadClient(sandbox);

  const ctx = {
    effect(fn) {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    locale: {
      register(namespace, dictionaries) {
        registered.localeNamespace = namespace;
        registered.locales.push(dictionaries);
        return () => {};
      },
      bind() {
        return (key, params) => (params === undefined ? key : `${key}${JSON.stringify(params)}`);
      }
    },
    slots: {
      inject(name, register) {
        const result = register();
        // 插槽注册回调可以返回 generator（图标一次性 yield 多条）。
        if (result !== null && typeof result === 'object' && typeof result.next === 'function') {
          for (const entry of result) void entry;
        }
        return () => {};
      },
      register(options, component) {
        if (options.name === 'contextMenu.icon') registered.icons.push({ options, component });
        else if (options.name === 'shell.overlay') registered.overlays.push({ options, component });
        else registered.routes.push({ options, component });
        return () => {};
      }
    },
    contextMenus: {
      register(contribution) { registered.menus.push(contribution); return () => {}; },
      notify(text, success) { registered.notices.push({ text, success }); }
    },
    workspaces: {
      list: { getSnapshot: () => ({ archivedSessionIds }) }
    },
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: Object.fromEntries(
            Object.entries(retainedBy).map(([id, retained]) => [id, { retainedBy: { mainView: retained } }])
          )
        })
      },
      refresh: async () => { registered.refreshes += 1; }
    }
  };
  return { loaded, ctx, registered, mini, document };
}

const SESSION = 'session-11111111-2222-3333-4444-555555555555';

// ── 1. 注册面 ────────────────────────────────────────────────────────────────
{
  const { loaded } = createHarness();
  checkEqual('模块 id 与包名一致', loaded.id, 'dsh-plugin-session-delete');
  check('导出 apply', typeof loaded.apply === 'function');
  checkEqual('inject 声明', JSON.stringify(loaded.inject), JSON.stringify(['slots', 'locale', 'contextMenus', 'workspaces', 'sessions']));
  checkEqual('删除端点常量', loaded.DELETE_URL, '/session-delete/delete');
  checkEqual('图标 key', loaded.MENU_ICON, 'session-delete.trash');
}

// ── 2. 装配：四种注册都到位 ─────────────────────────────────────────────────
{
  const { loaded, ctx, registered } = createHarness();
  loaded.apply(ctx);
  checkEqual('locale 命名空间', registered.localeNamespace, 'sessionDelete');
  checkEqual('注册了一次字典', registered.locales.length, 1);
  check('字典里有中文', registered.locales[0]?.zh !== undefined);
  check('字典里有英文', registered.locales[0]?.en !== undefined);
  checkEqual('中英字典键集一致', JSON.stringify(Object.keys(registered.locales[0]?.zh ?? {}).sort()), JSON.stringify(Object.keys(registered.locales[0]?.en ?? {}).sort()));
  checkEqual('注册了菜单图标', registered.icons.length, 1);
  checkEqual('图标 key 与菜单一致', registered.icons[0].options.key, 'session-delete.trash');
  checkEqual('注册了一个菜单贡献', registered.menus.length, 1);
  checkEqual('注册了一个确认框', registered.overlays.length, 1);
  checkEqual('确认框 id', registered.overlays[0].options.id, 'session-delete.confirm');
  checkEqual('确认框走 shell.overlay', registered.overlays[0].options.name, 'shell.overlay');
  check('确认框带 locale', registered.overlays[0].options.locale === 'sessionDelete');
}

// ── 3. 菜单落位与可见条件 ───────────────────────────────────────────────────
{
  const { loaded, ctx, registered } = createHarness({ archivedSessionIds: [SESSION] });
  loaded.apply(ctx);
  const menu = registered.menus[0];
  checkEqual('菜单 target', menu.target, 'session');
  checkEqual('菜单 order 在归档项(600)之后', menu.order, 700);
  const actions = menu.resolve({ sessionId: SESSION, displayTitle: '旧会话' });
  checkEqual('已归档会话上出现一项', actions.length, 1);
  checkEqual('动作 id', actions[0].id, 'delete');
  checkEqual('动作文案', actions[0].label, 'menu.deleteSession');
  checkEqual('动作是危险色', actions[0].danger, true);
  checkEqual('带前置分隔线', actions[0].separatorBefore, true);
  checkEqual('排在 footer 组（与归档项同组）', actions[0].afterContent, true);
  checkEqual('图标 key', actions[0].icon?.key, 'session-delete.trash');
  checkEqual('失败文案', actions[0].failureLabel, 'menu.failure');
  check('动作带 run', typeof actions[0].run === 'function');
}
{
  const { loaded, ctx, registered } = createHarness({ archivedSessionIds: [] });
  loaded.apply(ctx);
  const actions = registered.menus[0].resolve({ sessionId: SESSION, displayTitle: '在用的会话' });
  checkEqual('未归档会话上没有这一项', actions.length, 0);
}

// ── 4. 点击菜单项 → 确认框状态 ──────────────────────────────────────────────
{
  const { loaded, ctx, registered } = createHarness({ archivedSessionIds: [SESSION] });
  loaded.apply(ctx);
  const store = registered.overlays[0].options.inject().hooks.sessionDelete;
  checkEqual('初始没有待确认会话', store.getSnapshot(), null);
  registered.menus[0].resolve({ sessionId: SESSION, displayTitle: '旧会话' })[0].run();
  checkEqual('点菜单后进入待确认', store.getSnapshot()?.sessionId, SESSION);
  checkEqual('带上了会话标题', store.getSnapshot()?.displayTitle, '旧会话');
}

{
  // 正在主视图里打开的会话先拦下，不弹确认框。
  const { loaded, ctx, registered } = createHarness({ archivedSessionIds: [SESSION], retainedBy: { [SESSION]: 1 } });
  loaded.apply(ctx);
  const store = registered.overlays[0].options.inject().hooks.sessionDelete;
  registered.menus[0].resolve({ sessionId: SESSION, displayTitle: '开着的会话' })[0].run();
  checkEqual('正在打开的会话不进入待确认', store.getSnapshot(), null);
  checkEqual('给出提示条', registered.notices.length, 1);
  checkEqual('提示文案', registered.notices[0].text, 'menu.openElsewhere');
}

// ── 5. 确认框渲染 ───────────────────────────────────────────────────────────
/** 挂载确认框；返回 mini 运行时与注入面。 */
function mountDialog(harness, storeValue) {
  const overlay = harness.registered.overlays[0];
  const store = overlay.options.inject().hooks.sessionDelete;
  store.set(storeValue);
  const props = {
    useSessionDelete: (selector) => selector(store.getSnapshot()),
    t: (key, params) => (params === undefined ? key : `${key}${JSON.stringify(params)}`)
  };
  harness.mini.mount(overlay.component, props);
  return { store, props };
}
{
  const harness = createHarness({ archivedSessionIds: [SESSION] });
  harness.loaded.apply(harness.ctx);
  const { mini } = harness;
  mountDialog(harness, { sessionId: SESSION, displayTitle: '旧会话' });
  const tree = mini.tree;
  check('弹窗有对话框节点', findAll(tree, 'div').some((node) => node.props.role === 'dialog'));
  const title = findAll(tree, 'h2')[0];
  checkEqual('标题文案', textOf(title), 'dialog.title');
  const description = findAll(tree, 'p')[0];
  check('描述里带会话标题', textOf(description).includes('"title":"旧会话"'));
  const buttons = findAll(tree, 'button');
  checkEqual('两个按钮', buttons.length, 2);
  checkEqual('取消按钮文案', textOf(buttons[0]), 'dialog.cancel');
  checkEqual('删除按钮文案', textOf(buttons[1]), 'dialog.confirm');
  checkEqual('删除按钮是危险色', buttons[1].props['data-variant'], 'danger');
}
{
  const harness = createHarness({ archivedSessionIds: [SESSION] });
  harness.loaded.apply(harness.ctx);
  mountDialog(harness, null);
  checkEqual('没有待确认会话时不渲染任何东西', harness.mini.tree, null);
}

{
  const harness = createHarness({ archivedSessionIds: [SESSION] });
  harness.loaded.apply(harness.ctx);
  const { mini } = harness;
  mountDialog(harness, { sessionId: SESSION, displayTitle: '' });
  const description = findAll(mini.tree, 'p')[0];
  check('空标题回落到「未命名会话」', textOf(description).includes('"title":"dialog.untitled"'));
}

// ── 6. 确认删除成功链路 ─────────────────────────────────────────────────────
{
  const harness = createHarness({ archivedSessionIds: [SESSION] });
  harness.loaded.apply(harness.ctx);
  const { mini, registered } = harness;
  const { store } = mountDialog(harness, { sessionId: SESSION, displayTitle: '旧会话' });
  const confirm = findAll(mini.tree, 'button')[1];
  await confirm.props.onClick();
  checkEqual('发了一次请求', registered.fetches.length, 1);
  checkEqual('请求是 POST', registered.fetches[0].init.method, 'POST');
  checkEqual('请求路径带会话 id', registered.fetches[0].url, `/session-delete/delete?session=${SESSION}`);
  checkEqual('成功后关掉确认框', store.getSnapshot(), null);
  checkEqual('成功后弹提示条', registered.notices.length, 1);
  checkEqual('提示条是成功样式', registered.notices[0].success, true);
  check('提示条带会话标题', registered.notices[0].text.includes('"title":"旧会话"'));
  checkEqual('刷新了会话列表', registered.refreshes, 1);
  mini.render();
  checkEqual('重渲染后不再显示确认框', mini.tree, null);
}

// ── 6.5 会话还挂在进程里：提示要重启才从列表消失 ───────────────────────────
{
  const harness = createHarness({
    archivedSessionIds: [SESSION],
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, stillLoaded: true }) })
  });
  harness.loaded.apply(harness.ctx);
  const { mini, registered } = harness;
  mountDialog(harness, { sessionId: SESSION, displayTitle: '旧会话' });
  await findAll(mini.tree, 'button')[1].props.onClick();
  checkEqual('stillLoaded 时用另一条提示', registered.notices[0]?.text.startsWith('toast.deletedLoaded'), true);
  check('提示里带会话标题', registered.notices[0].text.includes('"title":"旧会话"'));
}

// ── 7. 失败链路：宿主错误码 → 本地化文案，确认框留着 ───────────────────────
{
  const harness = createHarness({
    archivedSessionIds: [SESSION],
    fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ ok: false, code: 'live', message: 'an agent is still attached' }) })
  });
  harness.loaded.apply(harness.ctx);
  const { mini, registered } = harness;
  const { store } = mountDialog(harness, { sessionId: SESSION, displayTitle: '旧会话' });
  await findAll(mini.tree, 'button')[1].props.onClick();
  const alerts = findAll(mini.tree, 'p').filter((node) => node.props.role === 'alert');
  checkEqual('显示一条错误', alerts.length, 1);
  checkEqual('错误按宿主 code 本地化', textOf(alerts[0]), 'dialog.live');
  check('失败不会关掉确认框', store.getSnapshot() !== null);
  checkEqual('失败不弹成功提示', registered.notices.length, 0);
  checkEqual('失败不刷新列表', registered.refreshes, 0);
  const buttons = findAll(mini.tree, 'button');
  checkEqual('失败后按钮恢复可点', buttons[1].props.disabled, false);
}
{
  const harness = createHarness({
    archivedSessionIds: [SESSION],
    fetchImpl: async () => { throw new Error('network down'); }
  });
  harness.loaded.apply(harness.ctx);
  const { mini, registered } = harness;
  mountDialog(harness, { sessionId: SESSION, displayTitle: '旧会话' });
  await findAll(mini.tree, 'button')[1].props.onClick();
  const alerts = findAll(mini.tree, 'p').filter((node) => node.props.role === 'alert');
  checkEqual('网络错误只显示本地化文案', textOf(alerts[0]), 'dialog.failed');
  checkEqual('网络错误不弹成功提示', registered.notices.length, 0);
  checkEqual('网络错误细节进 console', registered.warnings.length, 1);
}

// ── 7.5 已不在归档列表（not-archived）：刷新列表 + 说明可能已删 ─────────────
{
  const harness = createHarness({
    archivedSessionIds: [SESSION],
    fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ ok: false, code: 'not-archived', message: 'only archived sessions can be deleted' }) })
  });
  harness.loaded.apply(harness.ctx);
  const { mini, registered } = harness;
  mountDialog(harness, { sessionId: SESSION, displayTitle: '旧会话' });
  await findAll(mini.tree, 'button')[1].props.onClick();
  const alerts = findAll(mini.tree, 'p').filter((node) => node.props.role === 'alert');
  checkEqual('not-archived 的文案', textOf(alerts[0]), 'dialog.notArchived');
  checkEqual('not-archived 也刷新列表', registered.refreshes, 1);
}

// ── 8. Esc 关闭 ─────────────────────────────────────────────────────────────
{
  const harness = createHarness({ archivedSessionIds: [SESSION] });
  harness.loaded.apply(harness.ctx);
  const { store } = mountDialog(harness, { sessionId: SESSION, displayTitle: '旧会话' });
  harness.document.dispatch('keydown', { key: 'Escape', stopPropagation() {} });
  checkEqual('Esc 关掉确认框', store.getSnapshot(), null);
}

// ── 9. 错误码映射 ───────────────────────────────────────────────────────────
{
  const { loaded } = createHarness();
  const t = (key) => key;
  checkEqual('not-archived', loaded.failureText({ code: 'not-archived' }, t), 'dialog.notArchived');
  checkEqual('live', loaded.failureText({ code: 'live' }, t), 'dialog.live');
  checkEqual('remote', loaded.failureText({ code: 'remote' }, t), 'dialog.remote');
  checkEqual('bad-session', loaded.failureText({ code: 'bad-session' }, t), 'dialog.badSession');
  checkEqual('未知 code 一律本地化（不泄漏宿主 message）', loaded.failureText({ code: 'internal', message: 'ENOENT: /Users/x/.dsh/sessions/y' }, t), 'dialog.failed');
  checkEqual('什么都没有时回落通用文案', loaded.failureText(null, t), 'dialog.failed');
}

// ── 10. 自带的 store 语义 ───────────────────────────────────────────────────
{
  const { loaded } = createHarness();
  const store = loaded.createStore(null);
  let notified = 0;
  const unsubscribe = store.subscribe(() => { notified += 1; });
  const first = store.getSnapshot();
  store.set(null);
  checkEqual('相同值不通知', notified, 0);
  store.set({ sessionId: 'x' });
  check('引用变化后通知', store.getSnapshot() !== first && notified === 1);
  unsubscribe();
  store.set(null);
  checkEqual('退订后不再通知', notified, 1);
}

// ── 结果 ────────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`\n${failures.length} 项失败：`);
  for (const label of failures) console.error(`  FAIL ${label}`);
  console.error(`\n共 ${passed + failures.length} 项，通过 ${passed} 项`);
  process.exit(1);
}
console.log(`共 ${passed} 项，全部通过`);
