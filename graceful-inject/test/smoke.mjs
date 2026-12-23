// graceful-inject 宿主端 smoke：用假 ctx 驱动两个功能模块，不起宿主进程。
//
// 覆盖：
//   1) 功能一 resume：最后一条 turn/end 的读取、恢复时的判定、运行中跳过、去重、超时放弃；
//      运行标记（turn/start、turn/end）与启动扫描（读磁盘日志确认未收尾 → 后台接管）；
//   2) 功能二 progress：每 N 个 step/end 用 steer 注入一次进度汇报请求，不 cancel、不 followup；
//      计数清零、跨会话隔离、子代理跳过、异常只记 warn；<system-reminder> 正文；
//      user/message 提交后才计步，提交后下一步没写出可见文字时补发（最多 2 次）；
//      turn/end 作废排队注入、progressEvery 1/2 下补发不被新周期覆盖、未提交超时放弃；
//   3) 两个消息构造器的正文与来源标记；
//   4) 配置 schema 的默认值，以及 apply 的装配面（注册哪些监听，不再有按钮端点）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, Config } from '../lib/index.js';
import {
  BODY,
  BOOT_SCAN_DELAY_MS,
  continueMessage,
  createMarkerStore,
  createResumeController,
  dshHomePath,
  hasOpenTurn,
  isDisposedTurnEnd,
  isProcessAlive,
  lastTurnEndReason,
  lastTurnEndedByDispose,
  MARKER_DIR,
  markerDirectory,
  scanLeftoverMarkers,
  TEXT as RESUME_TEXT
} from '../lib/resume.js';
import {
  createProgressController,
  DEFAULT_PROGRESS_EVERY,
  mountProgress,
  MAX_RETRIES,
  normalizeProgressEvery,
  normalizeProgressText,
  PROGRESS_REQUIREMENT,
  PROGRESS_TEXT,
  progressMessage,
  progressRetryMessage,
  RETRY_AFTER_STEPS
} from '../lib/progress.js';
import { NOTICE_PREFIX, SOURCE_KIND } from '../lib/source.js';

// 运行标记会写到 <DSH_HOME>/graceful-inject/running：整个 smoke 用临时目录隔离真实 ~/.dsh。
const markerHome = mkdtempSync(join(tmpdir(), 'graceful-inject-smoke-'));
process.env.DSH_HOME = markerHome;

let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log('ok   ' + name);
  } else {
    failed += 1;
    console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail));
  }
}

/** 假 ctx：可控的 agents 表、记录、以及手动推进的 timer 队列。 */
function makeCtx(services = {}) {
  const seen = { followups: [], steers: [], cancels: [], flushes: 0, warns: [], infos: [], order: [] };
  const timers = [];
  const agents = new Map();
  const ctx = {
    logger: {
      warn: (text) => seen.warns.push(text),
      info: (text) => seen.infos.push(text)
    },
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    sessions: {
      flush: async () => {
        seen.flushes += 1;
        return true;
      }
    },
    timeout: (fn, _ms) => {
      timers.push(fn);
      return () => {};
    },
    get: (name) => services[name]
  };
  return { ctx, seen, timers, agents };
}

/** 假 req/res：handler 只用到 method / url / socket.remoteAddress 与 writeHead / end。 */
function makeExchange(method, url, remoteAddress = '127.0.0.1') {
  const out = { status: 0, headers: null, body: null };
  const res = {
    writeHead(status, headers) {
      out.status = status;
      out.headers = headers;
    },
    end(text) {
      out.body = JSON.parse(text);
    }
  };
  return { req: { method, url, socket: { remoteAddress } }, res, out };
}

/** 推进 timer 队列（模拟时间流逝），逐个执行到队列空或达到上限。 */
function drain(timers, rounds = 50) {
  for (let i = 0; i < rounds; i += 1) {
    const next = timers.shift();
    if (next === undefined) return i;
    next();
  }
  return rounds;
}

/** 事件构造简写。 */
const start = (turn) => ({ type: 'turn/start', data: { turn } });
const end = (turn, kind) => ({ type: 'turn/end', data: { turn, reason: { kind } } });
/** 正常重启时宿主 dispose 整棵树给这一轮补的收尾。 */
const endDisposed = (turn) => ({ type: 'turn/end', data: { turn, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } });
/** 一个还在跑的工具调用（有 call、没 result）：打断它才有「半路的工作」。 */
const pendingCall = (id = 'call-1') => ({ type: 'tool/call', data: { turn: 1, step: 1, callId: id } });
/** 一个已经有结果的工具调用。 */
const settledCall = (id = 'call-1') => [
  pendingCall(id),
  { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: id } } }
];

/** 假 session：带上要断言的事件序列。 */
function makeSession(events, header = {}) {
  return { id: 'fake-session', header, ownEvents: () => events };
}

/** 让 scheduleResume 的后台任务跑完（它挂在 whenIdle 的 then 上）。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 假 agent：followup / steer / cancel 分开记录，断言「用错了入口」时不会被掩盖。 */
function makeAgent({ events = [], header = {}, status = 'idle', seen } = {}) {
  return {
    id: 's1',
    status,
    whenIdle: () => Promise.resolve(),
    session: makeSession(events, header),
    followup: (message) => {
      seen?.followups.push(message);
      seen?.order.push('followup');
    },
    steer: (message) => {
      seen?.steers.push(message);
      seen?.order.push('steer');
    },
    cancel: (cause, options) => {
      seen?.cancels.push({ cause, options });
      seen?.order.push('cancel');
    }
  };
}

// ── 0. 配置 schema 默认值 ───────────────────────────────────────────────────
{
  const value = Config({});
  check('config 默认两个功能都开', value.resume === true && value.progress === true, JSON.stringify(value));
  check('config 默认每 12 步汇报', value.progressEvery === 12 && DEFAULT_PROGRESS_EVERY === 12, JSON.stringify(value.progressEvery));
  check('config 默认进度文本是那句', value.progressText === PROGRESS_TEXT, JSON.stringify(value.progressText));
  const off = Config({ resume: false, progress: false });
  check('config 可以各自关掉', off.resume === false && off.progress === false, JSON.stringify(off));
  const custom = Config({ progressText: '自定义进度', progressEvery: 5 });
  check('config 接受运行时自定义进度文本', custom.progressText === '自定义进度', JSON.stringify(custom.progressText));
  check('config 接受运行时自定义步数', custom.progressEvery === 5, JSON.stringify(custom.progressEvery));
  check('非法步数回落 12', normalizeProgressEvery(0) === 12 && normalizeProgressEvery(-3) === 12 && normalizeProgressEvery(1.5) === 12 && normalizeProgressEvery('12') === 12);
  check('空文本回落默认', normalizeProgressText('') === PROGRESS_TEXT && normalizeProgressText('   ') === PROGRESS_TEXT && normalizeProgressText(undefined) === PROGRESS_TEXT);
}

// ── 1. resume · lastTurnEndReason ───────────────────────────────────────────
{
  check('正常结束 → completed', lastTurnEndReason(makeSession([start(1), end(1, 'completed')])) === 'completed');
  check('崩溃恢复 → interrupted', lastTurnEndReason(makeSession([start(1), end(1, 'completed'), start(2), end(2, 'interrupted')])) === 'interrupted');
  check('人为停止 → aborted', lastTurnEndReason(makeSession([start(1), end(1, 'aborted')])) === 'aborted');
  check('最后一轮未结束 → undefined', lastTurnEndReason(makeSession([start(1), end(1, 'completed'), start(2)])) === undefined);
  check('空日志 → undefined', lastTurnEndReason(makeSession([])) === undefined);
  check('没有 ownEvents → undefined', lastTurnEndReason({}) === undefined);
  check('空会话不炸', lastTurnEndReason(undefined) === undefined);
}

// ── 2. 两个功能的文本与来源标记 ─────────────────────────────────────────────
{
  const resume = continueMessage();
  check('续跑正文与进度汇报共用同一句来源前缀', resume?.content?.[0]?.text === BODY && BODY === NOTICE_PREFIX + RESUME_TEXT, JSON.stringify(resume?.content));
  check('续跑正文以来源说明开头', resume?.content?.[0]?.text?.startsWith('这条通知来自插件「优雅注入」'), JSON.stringify(resume?.content?.[0]?.text));
  check('续跑正文说明服务中断', RESUME_TEXT.startsWith('因为服务中断') && BODY === NOTICE_PREFIX + RESUME_TEXT, JSON.stringify(BODY));
  check('续跑正文点名子代理唤起方式', RESUME_TEXT.includes('list_agents') && RESUME_TEXT.includes('send_message'), JSON.stringify(RESUME_TEXT));
  check('续跑来源是 graceful-inject 而不是 user', resume?.source?.kind === SOURCE_KIND && SOURCE_KIND === 'graceful-inject', JSON.stringify(resume?.source));
  // 正文变长后宿主会把摘要截断成前缀 + 省略号，所以这里断言「是正文的前缀」而不是全等。
  check('续跑带 notice 摘要', resume?.source?.form === 'notice'
    && typeof resume?.source?.summary === 'string'
    && resume.source.summary.startsWith('这条通知来自插件「优雅注入」')
    && BODY.startsWith(resume.source.summary.replace(/…$/u, '')));

  const progress = progressMessage();
  const progressBody = progress?.content?.[0]?.text ?? '';
  check('进度汇报正文逐字匹配',
    progressBody === '<system-reminder>\n' + NOTICE_PREFIX + PROGRESS_TEXT + '\n' + PROGRESS_REQUIREMENT + '\n</system-reminder>',
    JSON.stringify(progressBody));
  check('进度汇报正文声明来源并明确要求面向用户的文字', progressBody.includes(NOTICE_PREFIX + PROGRESS_TEXT)
    && progressBody.includes(PROGRESS_REQUIREMENT), JSON.stringify(progressBody));
  check('进度汇报文本要求汇报后继续执行', PROGRESS_TEXT.includes('汇报当前任务进度') && PROGRESS_TEXT.includes('继续执行当前任务'), JSON.stringify(PROGRESS_TEXT));
  check('进度汇报来源是 graceful-inject', progress?.source?.kind === SOURCE_KIND, JSON.stringify(progress?.source));
  check('进度汇报带 notice 摘要且不含提醒标签', progress?.source?.form === 'notice'
    && typeof progress?.source?.summary === 'string'
    && progress.source.summary.startsWith('这条通知来自插件「优雅注入」')
    && progress.source.summary.includes('<') === false
    && progressBody.includes(progress.source.summary.replace(/…$/u, '')), JSON.stringify(progress?.source?.summary));

  const retry = progressRetryMessage();
  const retryBody = retry?.content?.[0]?.text ?? '';
  check('补发正文也是 system-reminder 并点明上一次没有可见文字',
    retryBody.startsWith('<system-reminder>\n') && retryBody.endsWith('\n</system-reminder>')
    && retryBody.includes('上一次进度提醒之后没有出现面向用户的进度文字')
    && retryBody.includes('不能只写在思考里') && retryBody.includes('不能只调用工具'),
    JSON.stringify(retryBody));
  check('补发来源同是 graceful-inject notice', retry?.source?.kind === SOURCE_KIND && retry?.source?.form === 'notice'
    && typeof retry?.source?.summary === 'string');
}

// ── 3. resume · 恢复时判定：interrupted 才续跑 ─────────────────────────────
{
  const { ctx, seen, agents } = makeCtx();
  const controller = createResumeController(ctx);
  const agent = makeAgent({ events: [start(1), end(1, 'interrupted')], seen });
  agents.set('s1', agent);
  controller.onCreated(agent);
  await Promise.resolve();
  await Promise.resolve();
  check('interrupted 会话续跑', seen.followups.length === 1, String(seen.followups.length));
  check('续跑走 followup，不走 steer', seen.followups.length === 1 && seen.steers.length === 0, JSON.stringify({ followups: seen.followups.length, steers: seen.steers.length }));
  check('消息来源是 graceful-inject', seen.followups[0]?.source?.kind === SOURCE_KIND);
  check('投递后 flush', seen.flushes === 1, String(seen.flushes));
}
{
  const { ctx, seen, agents } = makeCtx();
  const controller = createResumeController(ctx);
  const agent = makeAgent({ events: [start(1), end(1, 'completed')], seen });
  agents.set('s1', agent);
  controller.onCreated(agent);
  await Promise.resolve();
  check('正常结束的会话不续跑', seen.followups.length === 0, String(seen.followups.length));
}
{
  const { ctx, seen, agents } = makeCtx();
  const controller = createResumeController(ctx);
  const agent = makeAgent({ events: [start(1), end(1, 'aborted')], seen });
  agents.set('s1', agent);
  controller.onCreated(agent);
  await Promise.resolve();
  check('人为停止的会话不续跑', seen.followups.length === 0, String(seen.followups.length));
}
{
  const { ctx, seen, agents } = makeCtx();
  const controller = createResumeController(ctx);
  const agent = makeAgent({ events: [start(1), end(1, 'interrupted')], header: { origin: 'subagent' }, seen });
  agents.set('s1', agent);
  controller.onCreated(agent);
  await Promise.resolve();
  check('子代理会话不续跑', seen.followups.length === 0, String(seen.followups.length));
}
{
  const { ctx } = makeCtx();
  const controller = createResumeController(ctx);
  let threw;
  try {
    controller.onCreated(undefined);
  } catch (error) {
    threw = error;
  }
  check('空 agent 不炸', threw === undefined);
}

// ── 4. resume · Agent 稍后才就绪 → 轮询后投递 ─────────────────────────────
{
  const { ctx, seen, timers, agents } = makeCtx();
  const controller = createResumeController(ctx);
  controller.arm('s2');
  check('未就绪时先排一个 timer', timers.length === 1, String(timers.length));
  agents.set('s2', makeAgent({ seen }));
  drain(timers);
  await Promise.resolve();
  await Promise.resolve();
  check('就绪后补上投递', seen.followups.length === 1, String(seen.followups.length));
}

// ── 5. resume · Agent 已在运行 → 不打扰 ───────────────────────────────────
{
  const { ctx, seen, timers, agents } = makeCtx();
  const controller = createResumeController(ctx);
  agents.set('s3', makeAgent({ status: 'running', seen }));
  controller.arm('s3');
  drain(timers);
  await Promise.resolve();
  check('运行中不投递', seen.followups.length === 0, String(seen.followups.length));
  check('标记为已处理', controller.fired.has('s3'));
}

// ── 6. resume · 同一会话重复登记 → 只投一条 ────────────────────────────────
{
  const { ctx, seen, agents } = makeCtx();
  const controller = createResumeController(ctx);
  agents.set('s4', makeAgent({ seen }));
  controller.arm('s4');
  controller.arm('s4');
  await Promise.resolve();
  await Promise.resolve();
  check('重复登记只投一条', seen.followups.length === 1, String(seen.followups.length));
}

// ── 7. resume · Agent 一直不就绪 → 放弃并记一条 warn ───────────────────────
{
  const { ctx, seen, timers } = makeCtx();
  const controller = createResumeController(ctx);
  controller.arm('s5');
  drain(timers, 200);
  check('超时后不再排 timer', timers.length === 0, String(timers.length));
  check('超时没有投递', seen.followups.length === 0);
  check('超时记了 warn', seen.warns.some((line) => line.includes('s5')), JSON.stringify(seen.warns));
}

// ── 8. resume · 非法 sessionId 不登记 ──────────────────────────────────────
{
  const { ctx } = makeCtx();
  const controller = createResumeController(ctx);
  controller.arm(undefined);
  controller.arm('');
  check('空 id 不登记', controller.armed.size === 0, String(controller.armed.size));
}

// ── 8b. resume · 未收尾轮次判定与进程存活判定 ───────────────────────────────
{
  check('未收尾的轮次 → true', hasOpenTurn([start(1)]) === true);
  check('已收尾的轮次 → false', hasOpenTurn([start(1), end(1, 'completed')]) === false);
  check('收尾后又开一轮 → true', hasOpenTurn([start(1), end(1, 'interrupted'), start(2)]) === true);
  check('空日志 → false', hasOpenTurn([]) === false);
  check('非数组 → false', hasOpenTurn(undefined) === false);
  check('单条 disposed 收尾识别', isDisposedTurnEnd(endDisposed(1)) === true && isDisposedTurnEnd(end(1, 'aborted')) === false && isDisposedTurnEnd(end(1, 'completed')) === false);
  check('disposed 收尾不是未闭合轮次', hasOpenTurn([start(1), endDisposed(1)]) === false);
  check('最后以 disposed 收尾 → true', lastTurnEndedByDispose([start(1), endDisposed(1)]) === true);
  check('最后以 completed 收尾 → false', lastTurnEndedByDispose([start(1), end(1, 'completed')]) === false);
  check('最后以用户停止收尾 → false', lastTurnEndedByDispose([start(1), end(1, 'aborted')]) === false);
  check('disposed 之后又开新轮 → false', lastTurnEndedByDispose([start(1), endDisposed(1), start(2)]) === false);
  check('空日志/非数组的 disposed 判定 → false', lastTurnEndedByDispose([]) === false && lastTurnEndedByDispose(undefined) === false);
  check('当前 pid 活着', isProcessAlive(process.pid) === true);
  check('父进程 pid 活着', isProcessAlive(process.ppid) === true);
  check('pid 0 当死进程', isProcessAlive(0) === false);
  check('dshHomePath 用 DSH_HOME', dshHomePath({ DSH_HOME: '/tmp/xx' }, '/home/u') === '/tmp/xx');
  check('dshHomePath 空白回落 ~/.dsh', dshHomePath({ DSH_HOME: '  ' }, '/home/u') === join('/home/u', '.dsh'));
  check('dshHomePath 展开 ~ 并转绝对路径', dshHomePath({ DSH_HOME: '~/xx' }, '/home/u') === join('/home/u', 'xx'));
  check('启动扫描延迟 2.5 秒', BOOT_SCAN_DELAY_MS === 2500, String(BOOT_SCAN_DELAY_MS));
  check('markerDirectory 拼在 DSH_HOME 下', markerDirectory({ DSH_HOME: '/tmp/xx' }, '/home/u') === join('/tmp/xx', MARKER_DIR) && MARKER_DIR === 'graceful-inject/running');
}

// ── 8c. resume · 运行标记读写 ──────────────────────────────────────────────
{
  const { ctx, seen } = makeCtx();
  const directory = join(markerHome, 'markers', MARKER_DIR);
  const store = createMarkerStore(ctx, directory);
  check('标记：写入成功', store.mark('sess-mark') === true);
  const file = join(directory, 'sess-mark');
  check('标记：文件存在且记录 pid', existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).pid === process.pid);
  check('标记：list 能读回', store.list().some((entry) => entry.sessionId === 'sess-mark' && entry.pid === process.pid));
  check('标记：目录里没有残留临时文件', store.list().length === 1);
  check('标记：删除成功', store.unmark('sess-mark') === true && existsSync(file) === false);
  check('标记：重复删除不炸', store.unmark('sess-mark') === false);
  check('标记：非法 id 不写', store.mark('../evil') === false && store.mark('') === false);
  check('标记：目录不存在时 list 返回空', createMarkerStore(ctx, join(markerHome, 'not-there', MARKER_DIR)).list().length === 0);
  check('标记：坏文件不炸（pid 归 0）', (() => {
    const bad = createMarkerStore(ctx, join(markerHome, 'bad', MARKER_DIR));
    mkdirSync(bad.directory, { recursive: true });
    writeFileSync(join(bad.directory, 'sess-bad'), '{oops');
    const entries = bad.list();
    return entries.length === 1 && entries[0].pid === 0;
  })());
  check('标记：内容一致时比对删除', (() => {
    const cmp = createMarkerStore(ctx, join(markerHome, 'cmp', MARKER_DIR));
    cmp.mark('sess-cmp');
    const entry = cmp.list().find((item) => item.sessionId === 'sess-cmp');
    const deleted = cmp.unmarkIfUnchanged(entry);
    const after = existsSync(join(cmp.directory, 'sess-cmp'));
    return deleted === true && after === false;
  })());
  check('标记：内容变了（新轮改写）不删', (() => {
    const cmp = createMarkerStore(ctx, join(markerHome, 'cmp2', MARKER_DIR));
    cmp.mark('sess-cmp2');
    const entry = cmp.list().find((item) => item.sessionId === 'sess-cmp2');
    const deleted = cmp.unmarkIfUnchanged({ ...entry, at: entry.at + 1 });
    const after = existsSync(join(cmp.directory, 'sess-cmp2'));
    cmp.unmark('sess-cmp2');
    return deleted === false && after === true;
  })());
  check('标记：不写时没有 warn', seen.warns.length === 0, JSON.stringify(seen.warns));
}

// ── 8d. resume · 启动扫描：读磁盘日志，只接管停在轮次中间的会话 ─────────────
/** 在指定目录写一个「上次进程留下的」运行标记。 */
function writeMarkerFile(directory, sessionId, pid, at = 1) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, sessionId), JSON.stringify({ pid, at }));
}

/** 假 sessionPersistence：open 返回只读句柄。 */
function fakePersistence(logs) {
  return {
    open: async (id) => {
      const entry = logs[id];
      if (entry === undefined) throw new Error('no such session: ' + id);
      return {
        header: entry.header ?? { id, cwd: '/tmp' },
        read: async () => ({ events: entry.events }),
        close: async () => {}
      };
    }
  };
}

/** 假 sessionController：记录接管了哪些会话；`onAgent` 用来把 resolveAgent 建出的 Agent 放进 agents 表。 */
function fakeController(resolved, error, onAgent) {
  return {
    resolveAgent: async (id) => {
      resolved.push(id);
      if (error !== undefined) return { error };
      return { agent: onAgent?.(id) ?? { id } };
    }
  };
}

/** 死进程的 pid：用一个超出 pid 上限的数，process.kill 会 ESRCH。 */
const DEAD_PID = 2147483647;

{
  const directory = join(markerHome, 'scan-open', MARKER_DIR);
  writeMarkerFile(directory, 's-open', DEAD_PID);
  const resolved = [];
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-open': { events: [start(1)] } })
  });
  const result = await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：接管停在轮次中间的会话', result.resumed.includes('s-open') && resolved.includes('s-open') && resolved.length === 1, JSON.stringify({ result, resolved }));
  check('启动扫描：成功接管的标记留到新轮次结束', existsSync(join(directory, 's-open')));
}

{
  const directory = join(markerHome, 'scan-done', MARKER_DIR);
  writeMarkerFile(directory, 's-done', DEAD_PID);
  const resolved = [];
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-done': { events: [start(1), end(1, 'completed')] } })
  });
  const result = await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：已收尾的会话不接管并删标记', result.resumed.length === 0 && resolved.length === 0 && existsSync(join(directory, 's-done')) === false, JSON.stringify({ result, resolved }));
}

{
  // 正常重启（SIGINT / SIGTERM）：宿主 dispose 补了 disposed 收尾，日志里没有未闭合轮次。
  const directory = join(markerHome, 'scan-disposed', MARKER_DIR);
  writeMarkerFile(directory, 's-disposed', DEAD_PID);
  const resolved = [];
  const { ctx, seen, agents } = makeCtx({
    sessionController: fakeController(resolved, undefined, (id) => {
      const agent = makeAgent({ events: [start(1), endDisposed(1)], seen });
      agent.id = id;
      agents.set(id, agent);
      return agent;
    }),
    sessionPersistence: fakePersistence({ 's-disposed': { events: [start(1), endDisposed(1)] } })
  });
  const result = await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  await Promise.resolve();
  await Promise.resolve();
  check('启动扫描：正常重启留下 disposed 收尾的会话也接管', result.resumed.includes('s-disposed') && resolved.includes('s-disposed'), JSON.stringify({ result, resolved }));
  check('启动扫描：disposed 收尾的会话不依赖 agent/created 就登记投递', seen.followups.length === 1 && seen.followups[0]?.content?.[0]?.text === BODY, JSON.stringify(seen.followups));
  check('启动扫描：disposed 收尾的标记留到新轮次结束', existsSync(join(directory, 's-disposed')));
}

{
  // 用户在扫描前就把会话点开了：不能再 resolveAgent，但 disposed 收尾的会话仍要补投。
  const directory = join(markerHome, 'scan-disposed-live', MARKER_DIR);
  writeMarkerFile(directory, 's-disposed-live', DEAD_PID);
  const resolved = [];
  const { ctx, seen, agents } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-disposed-live': { events: [start(1), endDisposed(1)] } })
  });
  agents.set('s-disposed-live', makeAgent({ events: [start(1), endDisposed(1)], seen }));
  const result = await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  await Promise.resolve();
  await Promise.resolve();
  check('启动扫描：已被打开的会话不重复接管', result.resumed.length === 0 && resolved.length === 0, JSON.stringify({ result, resolved }));
  check('启动扫描：已被打开的 disposed 会话仍补一条续跑', seen.followups.length === 1 && seen.followups[0]?.source?.kind === SOURCE_KIND, JSON.stringify(seen.followups));
}

{
  // 用户自己按停止（aborted/user）：不是「没跑完」，不续跑、删标记。
  const directory = join(markerHome, 'scan-userabort', MARKER_DIR);
  writeMarkerFile(directory, 's-userabort', DEAD_PID);
  const resolved = [];
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-userabort': { events: [start(1), end(1, 'aborted')] } })
  });
  const result = await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：用户主动停止的会话不接管并删标记', result.resumed.length === 0 && resolved.length === 0 && existsSync(join(directory, 's-userabort')) === false, JSON.stringify({ result, resolved }));
}

{
  const directory = join(markerHome, 'scan-live', MARKER_DIR);
  writeMarkerFile(directory, 's-live', DEAD_PID);
  const resolved = [];
  const { ctx, agents } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-live': { events: [start(1)] } })
  });
  agents.set('s-live', makeAgent({ events: [start(1)] }));
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：本进程已有 Agent 的会话不重复接管', resolved.length === 0);
  check('启动扫描：本进程已接管的标记保留', existsSync(join(directory, 's-live')));
}

{
  const directory = join(markerHome, 'scan-alive', MARKER_DIR);
  writeMarkerFile(directory, 's-alive', process.ppid);
  const resolved = [];
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-alive': { events: [start(1)] } })
  });
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：标记 pid 还活着（另一个 dsh 进程在跑）→ 不动', resolved.length === 0);
  check('启动扫描：另一个进程的标记保留', existsSync(join(directory, 's-alive')));
}

{
  const directory = join(markerHome, 'scan-self', MARKER_DIR);
  writeMarkerFile(directory, 's-self', process.pid, Date.now());
  const resolved = [];
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-self': { events: [start(1)] } })
  });
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：本进程本轮写的标记（热重载）不动', resolved.length === 0);
}

{
  // pid 被复用：标记的 pid 等于当前进程，但时间早于本进程启动 → 按上次进程处理。
  const directory = join(markerHome, 'scan-pidreuse', MARKER_DIR);
  writeMarkerFile(directory, 's-reuse', process.pid, 1);
  const resolved = [];
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-reuse': { events: [start(1)] } })
  });
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：pid 复用的旧标记仍会被接管', resolved.includes('s-reuse') && resolved.length === 1, JSON.stringify(resolved));
}

{
  const directory = join(markerHome, 'scan-archived', MARKER_DIR);
  writeMarkerFile(directory, 's-arch', DEAD_PID);
  const resolved = [];
  const { ctx } = makeCtx({ sessionController: fakeController(resolved), sessionPersistence: fakePersistence({}), workspaceRegistry: { archivedSessionIds: ['s-arch'] } });
  const result = await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：归档会话不叫醒并删标记', result.resumed.length === 0 && resolved.length === 0 && existsSync(join(directory, 's-arch')) === false, JSON.stringify(result));
}

{
  const directory = join(markerHome, 'scan-noctrl', MARKER_DIR);
  writeMarkerFile(directory, 's-noctrl', DEAD_PID);
  const { ctx, seen } = makeCtx();
  const result = await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：没有 sessionController 时跳过但不丢标记', result.scanned === 1 && result.resumed.length === 0 && existsSync(join(directory, 's-noctrl')) === true);
  check('启动扫描：跳过时记了 info', seen.infos.some((line) => line.includes('启动扫描跳过')), JSON.stringify(seen.infos));
}

{
  const directory = join(markerHome, 'scan-readerr', MARKER_DIR);
  writeMarkerFile(directory, 's-readerr', DEAD_PID);
  const resolved = [];
  const { ctx, seen } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: { open: async () => { throw new Error('disk gone'); } }
  });
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：读日志失败不接管、保留标记', resolved.length === 0 && existsSync(join(directory, 's-readerr')) === true);
  check('启动扫描：读日志失败记 warn', seen.warns.some((line) => line.includes('读不到会话 s-readerr')), JSON.stringify(seen.warns));
}

{
  const directory = join(markerHome, 'scan-gone', MARKER_DIR);
  writeMarkerFile(directory, 's-gone', DEAD_PID);
  const resolved = [];
  const missing = new Error('session s-gone not found');
  missing.name = 'SessionPersistenceNotFoundError';
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: { open: async () => { throw missing; } }
  });
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：会话已删除（确定性失败）→ 删标记', resolved.length === 0 && existsSync(join(directory, 's-gone')) === false);
}

{
  const directory = join(markerHome, 'scan-resolveerr', MARKER_DIR);
  writeMarkerFile(directory, 's-resolveerr', DEAD_PID);
  const resolved = [];
  const transient = Object.assign(new Error('gateway blew up'), { code: 'gateway/internal' });
  const { ctx, seen } = makeCtx({
    sessionController: fakeController(resolved, transient),
    sessionPersistence: fakePersistence({ 's-resolveerr': { events: [start(1)] } })
  });
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：瞬态接管失败保留标记、记 warn', resolved.length === 1 && existsSync(join(directory, 's-resolveerr')) === true && seen.warns.some((line) => line.includes('接管会话 s-resolveerr 失败') && line.includes('保留标记')), JSON.stringify(seen.warns));
}

{
  const directory = join(markerHome, 'scan-gonesession', MARKER_DIR);
  writeMarkerFile(directory, 's-gonesession', DEAD_PID);
  const resolved = [];
  const missing = Object.assign(new Error('session not found'), { code: 'session/not-found' });
  const { ctx, seen } = makeCtx({
    sessionController: fakeController(resolved, missing),
    sessionPersistence: fakePersistence({ 's-gonesession': { events: [start(1)] } })
  });
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：会话已不存在（确定性失败）删标记', resolved.length === 1 && existsSync(join(directory, 's-gonesession')) === false && seen.warns.some((line) => line.includes('session/not-found') && line.includes('删掉标记')), JSON.stringify(seen.warns));
}

{
  const directory = join(markerHome, 'scan-nocwd', MARKER_DIR);
  writeMarkerFile(directory, 's-nocwd', DEAD_PID);
  const resolved = [];
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-nocwd': { header: { id: 's-nocwd' }, events: [start(1)] } })
  });
  await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：没有 cwd 的会话不接管并删标记', resolved.length === 0 && existsSync(join(directory, 's-nocwd')) === false);
}

{
  const directory = join(markerHome, 'scan-subagent', MARKER_DIR);
  writeMarkerFile(directory, 's-sub', DEAD_PID);
  const resolved = [];
  const { ctx } = makeCtx({
    sessionController: fakeController(resolved),
    sessionPersistence: fakePersistence({ 's-sub': { header: { id: 's-sub', cwd: '/tmp', origin: 'subagent' }, events: [start(1)] } })
  });
  const result = await scanLeftoverMarkers(ctx, createResumeController(ctx), createMarkerStore(ctx, directory));
  check('启动扫描：子代理会话不接管并删标记', result.resumed.length === 0 && resolved.length === 0 && existsSync(join(directory, 's-sub')) === false);
}

// ── 9. progress · 每 N 个 step/end 用 steer 注入一次，不打断 ────────────────
/** 步骤结束事件。 */
const stepEnd = (turn = 1, step = 1) => ({ type: 'step/end', data: { turn, step } });

{
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-1', makeAgent({ status: 'running', seen }));
  const session = { id: 'sess-1', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressText: '运行时改过的汇报文本' });
  let fired = 0;
  for (let i = 1; i <= 11; i += 1) {
    if (controller.onEvent(session, stepEnd(1, i))) fired += 1;
  }
  check('前 11 步不注入', seen.steers.length === 0 && fired === 0, JSON.stringify({ steers: seen.steers.length, fired }));
  const hit = controller.onEvent(session, stepEnd(1, 12));
  await Promise.resolve();
  check('第 12 步触发一次注入', hit === true && seen.steers.length === 1, JSON.stringify({ hit, steers: seen.steers.length }));
  check('注入正文是 system-reminder 包裹的来源前缀 + 配置文本', (seen.steers[0]?.content?.[0]?.text ?? '').startsWith('<system-reminder>\n' + NOTICE_PREFIX + '运行时改过的汇报文本')
    && (seen.steers[0]?.content?.[0]?.text ?? '').includes(PROGRESS_REQUIREMENT), JSON.stringify(seen.steers[0]?.content));
  check('注入带自定义来源与 notice 摘要', seen.steers[0]?.source?.kind === SOURCE_KIND && seen.steers[0]?.source?.form === 'notice' && typeof seen.steers[0]?.source?.summary === 'string');
  check('只用 steer，不 cancel 不 followup', seen.cancels.length === 0 && seen.followups.length === 0 && seen.order.join(',') === 'steer', JSON.stringify({ order: seen.order, cancels: seen.cancels.length, followups: seen.followups.length }));
  // 模型正常写出进度文字后，这一次提醒就算兑现，不再补发。
  controller.onEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '进度：已完成前一半。' }] } } });
  check('第 13 步不重复注入', controller.onEvent(session, stepEnd(1, 13)) === false && seen.steers.length === 1, String(seen.steers.length));
  for (let i = 14; i <= 24; i += 1) controller.onEvent(session, stepEnd(1, i));
  await Promise.resolve();
  check('再完成 12 步（第 24 步）注入第二次', seen.steers.length === 2, String(seen.steers.length));
}
{
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-1', makeAgent({ seen }));
  const session = { id: 'sess-1', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx);
  for (let i = 1; i <= 12; i += 1) controller.onEvent(session, stepEnd(1, i));
  await Promise.resolve();
  check('没配文本时注入默认那段', (seen.steers[0]?.content?.[0]?.text ?? '').includes(NOTICE_PREFIX + PROGRESS_TEXT), JSON.stringify(seen.steers[0]?.content));
}
{
  // 计数跨回合不清零：6 步 + turn/end + 6 步 = 第 12 步触发。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-1', makeAgent({ seen }));
  const session = { id: 'sess-1', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx);
  for (let i = 1; i <= 6; i += 1) controller.onEvent(session, stepEnd(1, i));
  controller.onEvent(session, end(1, 'completed'));
  for (let i = 1; i <= 5; i += 1) controller.onEvent(session, stepEnd(2, i));
  check('跨回合累计：前 11 步仍不注入', seen.steers.length === 0, String(seen.steers.length));
  controller.onEvent(session, stepEnd(2, 6));
  await Promise.resolve();
  check('跨回合累计：第 12 步注入', seen.steers.length === 1, String(seen.steers.length));
}
{
  // 只认 step/end；step/start、assistant/message、turn/end 等都不计数。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-1', makeAgent({ seen }));
  const session = { id: 'sess-1', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 1 });
  controller.onEvent(session, { type: 'step/start', data: { turn: 1, step: 1 } });
  controller.onEvent(session, { type: 'assistant/message', data: { turn: 1, step: 1 } });
  controller.onEvent(session, start(1));
  controller.onEvent(session, end(1, 'completed'));
  controller.onEvent(session, undefined);
  check('非 step/end 事件不注入', seen.steers.length === 0, String(seen.steers.length));
  controller.onEvent(session, stepEnd());
  await Promise.resolve();
  check('step/end 命中', seen.steers.length === 1, String(seen.steers.length));
}
{
  // 会话隔离：两个会话各自从 0 数。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-a', makeAgent({ seen }));
  agents.set('sess-b', makeAgent({ seen }));
  const a = { id: 'sess-a', header: {}, ownEvents: () => [] };
  const b = { id: 'sess-b', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 3 });
  controller.onEvent(a, stepEnd()); controller.onEvent(a, stepEnd());
  controller.onEvent(b, stepEnd()); controller.onEvent(b, stepEnd());
  check('会话隔离：两边都未满 3 步', seen.steers.length === 0, String(seen.steers.length));
  controller.onEvent(b, stepEnd());
  await Promise.resolve();
  check('会话隔离：只有满 3 步的 sess-b 注入', seen.steers.length === 1, String(seen.steers.length));
  controller.onEvent(a, stepEnd());
  await Promise.resolve();
  check('会话隔离：sess-a 第 3 步才注入', seen.steers.length === 2, String(seen.steers.length));
}
{
  // 子代理不催汇报；没有活跃 Agent 的会话安全跳过。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-sub', makeAgent({ seen }));
  const sub = { id: 'sess-sub', header: { origin: 'subagent' }, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 1 });
  check('子代理会话不注入', controller.onEvent(sub, stepEnd()) === false && seen.steers.length === 0, String(seen.steers.length));
  const orphan = { id: 'sess-gone', header: {}, ownEvents: () => [] };
  check('没有活跃 Agent 时跳过不抛错', controller.onEvent(orphan, stepEnd()) === false, 'threw');
}
{
  // steer 抛错时监听器吞掉异常并记 warn，不能让正在跑的步骤失败。
  const warns = [];
  const steers = [];
  const agent = { steer: (message) => { steers.push(message); throw new Error('steer boom'); } };
  let listener;
  const ctx = {
    logger: { info: () => {}, warn: (text) => warns.push(text) },
    agents: { get: () => agent },
    on: (_event, handler) => {
      listener = handler;
      return () => {};
    }
  };
  const off = mountProgress(ctx, { progressEvery: 1, progressText: '自定义进度' });
  let threw;
  try {
    listener({ id: 'sess-1', header: {}, ownEvents: () => [] }, stepEnd());
    await Promise.resolve();
  } catch (error) {
    threw = error;
  }
  check('进度监听吞掉 steer 异常', threw === undefined, String(threw));
  check('progressEvery=1 时每次 step/end 注入', steers.length === 1 && (steers[0]?.content?.[0]?.text ?? '').includes(NOTICE_PREFIX + '自定义进度'), JSON.stringify(steers));
  check('失败记一条 warn', warns.some((text) => text.includes('进度汇报注入失败')), JSON.stringify(warns));
  check('mountProgress 返回释放函数', typeof off === 'function');
}

// ── 9b. progress · 提醒提交给模型后没写出可见文字要补发，最多补 2 次 ─────────
{
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-r', makeAgent({ seen }));
  const session = { id: 'sess-r', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 10 });
  /** 只有思考和工具调用、没有可见文字的助手消息。 */
  const onlyThought = { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '想一下' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } } };
  /** 把 id 等于这条注入消息的 user/message 事件模拟为「已提交给模型」。 */
  const committed = (message) => controller.onEvent(session, { type: 'user/message', data: message });
  for (let i = 1; i <= 10; i += 1) controller.onEvent(session, stepEnd(1, i));
  await Promise.resolve();
  check('第 10 步注入首次进度请求', seen.steers.length === 1 && seen.steers[0]?.content?.[0]?.text === progressMessage().content[0].text, String(seen.steers.length));
  check('注入后先记为等 user/message 提交（armed=false）', controller.outstanding.get('sess-r')?.armed === false && controller.outstanding.get('sess-r')?.retries === 0 && RETRY_AFTER_STEPS === 1 && MAX_RETRIES === 2, JSON.stringify(controller.outstanding.get('sess-r')));
  controller.onEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '与提醒无关的可见文字' }] } } });
  check('未提交前（armed=false）的可见文字不清掉待确认', controller.outstanding.has('sess-r') === true && controller.outstanding.get('sess-r')?.armed === false, JSON.stringify(controller.outstanding.get('sess-r')));
  controller.onEvent(session, { type: 'user/message', data: { id: 'someone-else' } });
  check('其他 id 的 user/message 不会把它 arm', controller.outstanding.get('sess-r')?.armed === false, JSON.stringify(controller.outstanding.get('sess-r')));
  controller.onEvent(session, onlyThought);
  controller.onEvent(session, stepEnd(1, 11));
  await Promise.resolve();
  check('提醒还没提交给模型时不补发（steer 微任务晚于下一步认领）', seen.steers.length === 1 && controller.outstanding.get('sess-r')?.missed === 0, JSON.stringify({ n: seen.steers.length, st: controller.outstanding.get('sess-r') }));
  committed(seen.steers[0]);
  check('观察到自己的 user/message 后 armed', controller.outstanding.get('sess-r')?.armed === true, JSON.stringify(controller.outstanding.get('sess-r')));
  controller.onEvent(session, onlyThought);
  const retried = controller.onEvent(session, stepEnd(1, 12));
  await Promise.resolve();
  check('提交后的第一步只有思考+工具调用：该步结束补发第一次', retried === true && seen.steers.length === 2
    && seen.steers[1]?.content?.[0]?.text === progressRetryMessage().content?.[0]?.text, JSON.stringify({ retried, n: seen.steers.length }));
  check('补发也走 steer，不新增 cancel/followup', seen.cancels.length === 0 && seen.followups.length === 0 && seen.order.join(',') === 'steer,steer', JSON.stringify(seen.order));
  check('补发消息未提交前同样不数步', controller.outstanding.get('sess-r')?.armed === false && controller.outstanding.get('sess-r')?.retries === 1, JSON.stringify(controller.outstanding.get('sess-r')));
  committed(seen.steers[1]);
  controller.onEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '   ' }] } } });
  controller.onEvent(session, stepEnd(1, 13));
  await Promise.resolve();
  check('空白文字不算汇报：提交后再补发一次', seen.steers.length === 3 && controller.outstanding.get('sess-r')?.retries === 2, JSON.stringify({ n: seen.steers.length, st: controller.outstanding.get('sess-r') }));
  committed(seen.steers[2]);
  controller.onEvent(session, onlyThought);
  controller.onEvent(session, stepEnd(1, 14));
  await Promise.resolve();
  check('补发 2 次仍没文字：放弃并清掉待确认，不再补第 3 次', seen.steers.length === 3 && controller.outstanding.has('sess-r') === false, JSON.stringify({ n: seen.steers.length, has: controller.outstanding.has('sess-r') }));
  check('放弃时记一条 warn', seen.warns.some((text) => text.includes('仍未产出可见文字')), JSON.stringify(seen.warns));
  // 计数不因补发重置：第 10 步注入后清零，第 15 步时正常计数为 5。
  controller.onEvent(session, stepEnd(1, 15));
  check('补发不重置正常步数计数', controller.steps.get('sess-r') === 5, String(controller.steps.get('sess-r')));
}
{
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-ok', makeAgent({ seen }));
  const session = { id: 'sess-ok', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 2 });
  controller.onEvent(session, stepEnd(1, 1));
  controller.onEvent(session, stepEnd(1, 2));
  await Promise.resolve();
  controller.onEvent(session, { type: 'user/message', data: seen.steers[0] });
  controller.onEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'x' }, { type: 'text', text: '进度：已注入首次请求' }] } } });
  const again = controller.onEvent(session, stepEnd(1, 3));
  await Promise.resolve();
  check('出现可见文字后清掉待确认，不补发', again === false && seen.steers.length === 1 && controller.outstanding.has('sess-ok') === false, JSON.stringify({ again, n: seen.steers.length }));
}
{
  // turn/end 清掉待确认：本轮已收尾，不再跨轮补发。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-end', makeAgent({ seen }));
  const session = { id: 'sess-end', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 1 });
  controller.onEvent(session, stepEnd(1, 1));
  await Promise.resolve();
  controller.onEvent(session, { type: 'user/message', data: seen.steers[0] });
  controller.onEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'x' }] } } });
  controller.onEvent(session, end(1, 'completed'));
  check('turn/end 清掉待确认', controller.outstanding.has('sess-end') === false);
  controller.onEvent(session, stepEnd(2, 1));
  await Promise.resolve();
  check('新的一轮只按正常步数触发', seen.steers.length === 2 && (seen.steers[1]?.content?.[0]?.text ?? '').includes(NOTICE_PREFIX + PROGRESS_TEXT), String(seen.steers.length));
}

// ── 9c. progress · turn/end 作废排队中的注入；小步数下补发优先于新周期 ───────
{
  // 异常收尾时 turn/end 与 step/end 同步相邻，注入的微任务还没跑：不能迟到地 steer。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-abort', makeAgent({ seen }));
  const session = { id: 'sess-abort', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 1 });
  controller.onEvent(session, stepEnd(1, 1));
  check('注入已排队但微任务还没跑', controller.pending.has('sess-abort') === true && seen.steers.length === 0, JSON.stringify({ pending: controller.pending.has('sess-abort'), steers: seen.steers.length }));
  controller.onEvent(session, end(1, 'aborted'));
  await Promise.resolve();
  check('turn/end 先于微任务：排队注入被作废，不 steer',
    seen.steers.length === 0 && controller.pending.has('sess-abort') === false && controller.outstanding.has('sess-abort') === false,
    JSON.stringify({ n: seen.steers.length, pending: controller.pending.has('sess-abort'), out: controller.outstanding.has('sess-abort') }));
  controller.onEvent(session, stepEnd(2, 1));
  await Promise.resolve();
  check('作废之后下一步仍能重新注入', seen.steers.length === 1, String(seen.steers.length));
}
{
  // 微任务还没跑时连续两个 step/end，不能排两条注入，也不能白吞计数。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-burst', makeAgent({ seen }));
  const session = { id: 'sess-burst', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 3 });
  controller.onEvent(session, stepEnd(1, 1));
  controller.onEvent(session, stepEnd(1, 2));
  controller.onEvent(session, stepEnd(1, 3));
  await Promise.resolve();
  check('同一会话连续 step/end 只排一条注入，成功排上后才清零计数',
    seen.steers.length === 1 && controller.steps.get('sess-burst') === 0 && controller.outstanding.has('sess-burst') === true,
    JSON.stringify({ n: seen.steers.length, steps: controller.steps.get('sess-burst'), out: controller.outstanding.has('sess-burst') }));
}
{
  // 注入后一直看不到自己的 user/message（例如被取消清掉 inbox）：等够步数就放弃，不堵住后续周期。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-lost', makeAgent({ seen }));
  const session = { id: 'sess-lost', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 12 });
  for (let i = 1; i <= 12; i += 1) controller.onEvent(session, stepEnd(1, i));
  await Promise.resolve();
  check('sess-lost：第 12 步注入', seen.steers.length === 1, String(seen.steers.length));
  for (let i = 13; i <= 15; i += 1) controller.onEvent(session, stepEnd(1, i));
  check('未提交的前几步还在等，不补发也不清掉', controller.outstanding.has('sess-lost') === true && seen.steers.length === 1, JSON.stringify({ has: controller.outstanding.has('sess-lost'), n: seen.steers.length }));
  controller.onEvent(session, stepEnd(1, 16));
  check('等满 4 步仍没提交：放弃该提醒并记 warn', controller.outstanding.has('sess-lost') === false && seen.warns.some((text) => text.includes('迟迟没有提交给模型')), JSON.stringify({ has: controller.outstanding.has('sess-lost'), warns: seen.warns }));
  check('放弃后步数计数继续（第 16 步 = 注入后第 4 步）', controller.steps.get('sess-lost') === 4, String(controller.steps.get('sess-lost')));
}
{
  // progressEvery=1：补发必须仍然生效，不能被每步都到的「正常周期」冲掉。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-one', makeAgent({ seen }));
  const session = { id: 'sess-one', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 1 });
  const onlyThought = { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '想一下' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } } };
  let armed = 0;
  for (let step = 1; step <= 4; step += 1) {
    const state = controller.outstanding.get('sess-one');
    if (state !== undefined && !state.armed) {
      controller.onEvent(session, { type: 'user/message', data: seen.steers.find((m) => m.id === state.id) });
      armed += 1;
    }
    controller.onEvent(session, onlyThought);
    controller.onEvent(session, stepEnd(1, step));
    await Promise.resolve();
  }
  check('every=1：首条 + 2 次补发 + 新周期首条，共 4 条',
    seen.steers.length === 4 && armed === 3 && (seen.steers[1]?.content?.[0]?.text ?? '').startsWith('<system-reminder>\n' + NOTICE_PREFIX) && (seen.steers[1]?.content?.[0]?.text ?? '').includes('上一次进度提醒之后'),
    JSON.stringify({ n: seen.steers.length, armed }));
  check('every=1：补发到上限后 warn，再从新周期开始', seen.warns.some((text) => text.includes('仍未产出可见文字'))
    && (seen.steers[3]?.content?.[0]?.text ?? '') === progressMessage().content[0].text && controller.steps.get('sess-one') === 0, JSON.stringify(seen.warns));
}
{
  // progressEvery=2：第 4 步正好又到正常周期，但不能用新提醒覆盖还没兑现的补发。
  const { ctx, seen, agents } = makeCtx();
  agents.set('sess-two', makeAgent({ seen }));
  const session = { id: 'sess-two', header: {}, ownEvents: () => [] };
  const controller = createProgressController(ctx, { progressEvery: 2 });
  const onlyThought = { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '想一下' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } } };
  controller.onEvent(session, stepEnd(1, 1));
  controller.onEvent(session, stepEnd(1, 2));
  await Promise.resolve();
  check('every=2：第 2 步注入首条', seen.steers.length === 1, String(seen.steers.length));
  controller.onEvent(session, onlyThought);
  controller.onEvent(session, stepEnd(1, 3));
  controller.onEvent(session, { type: 'user/message', data: seen.steers[0] });
  controller.onEvent(session, onlyThought);
  controller.onEvent(session, stepEnd(1, 4));
  await Promise.resolve();
  check('every=2：第 4 步到正常周期时先补发，不覆盖成新的首条',
    seen.steers.length === 2 && controller.outstanding.get('sess-two')?.retries === 1 && (seen.steers[1]?.content?.[0]?.text ?? '').includes('上一次进度提醒之后'),
    JSON.stringify({ n: seen.steers.length, st: controller.outstanding.get('sess-two') }));
  controller.onEvent(session, { type: 'user/message', data: seen.steers[1] });
  controller.onEvent(session, onlyThought);
  controller.onEvent(session, stepEnd(1, 5));
  await Promise.resolve();
  check('every=2：第二次补发', seen.steers.length === 3 && controller.outstanding.get('sess-two')?.retries === 2, JSON.stringify({ n: seen.steers.length, st: controller.outstanding.get('sess-two') }));
  controller.onEvent(session, { type: 'user/message', data: seen.steers[2] });
  controller.onEvent(session, onlyThought);
  controller.onEvent(session, stepEnd(1, 6));
  await Promise.resolve();
  check('every=2：补发到上限后 warn 并开新周期',
    seen.steers.length === 4 && seen.warns.some((text) => text.includes('仍未产出可见文字')) && controller.steps.get('sess-two') === 0,
    JSON.stringify({ n: seen.steers.length, warns: seen.warns, steps: controller.steps.get('sess-two') }));
}

// ── 14. apply · 装配面：开关决定注册哪些监听，没有按钮端点 ────────────────
/** 假插件 ctx：记录 webServer 路由与事件监听；effect 立即执行。 */
function makePluginCtx() {
  const routes = [];
  const listeners = [];
  const disposers = [];
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn) => {
      const dispose = fn();
      const off = typeof dispose === 'function' ? dispose : () => {};
      disposers.push(off);
      return off;
    },
    on: (event, handler) => {
      listeners.push({ event, handler });
      return () => {};
    },
    webServer: {
      register: (route) => {
        routes.push(route);
        return () => {};
      }
    },
    agents: { get: () => undefined, list: () => [] },
    sessions: { flush: async () => {} },
    timeout: () => () => {},
    get: () => undefined,
    // 真实 ctx.inject 返回的是 Fiber（thenable 对象），不是 disposer——别在这里用函数抹平差异。
    inject: () => ({ dispose: () => {} })
  };
  return { ctx, routes, listeners, disposers };
}
{
  const { ctx, routes, listeners } = makePluginCtx();
  apply(ctx, { resume: true, progress: true });
  check('全开：不注册任何 HTTP 端点（按钮与 state 已删）', routes.length === 0, JSON.stringify(routes.map((route) => route.path)));
  check('全开：挂 agent/created 监听（续跑）', listeners.filter((entry) => entry.event === 'agent/created').length === 1, JSON.stringify(listeners.map((entry) => entry.event)));
  check('全开：session/event 有两个监听（续跑标记 + 自动进度）', listeners.filter((entry) => entry.event === 'session/event').length === 2, JSON.stringify(listeners.map((entry) => entry.event)));
}
{
  const { ctx, routes, listeners } = makePluginCtx();
  apply(ctx, { resume: false, progress: false });
  check('全关：不挂任何监听', listeners.length === 0, JSON.stringify(listeners.map((entry) => entry.event)));
  check('全关：不注册任何端点', routes.length === 0, JSON.stringify(routes.map((route) => route.path)));
}
{
  // 只开自动进度：按 progressEvery 注入进度通知，没有续跑监听。
  const { ctx, routes, listeners } = makePluginCtx();
  const steers = [];
  ctx.agents.get = () => ({ steer: (message) => steers.push(message) });
  apply(ctx, { resume: false, progress: true, progressEvery: 2, progressText: '集成测试汇报' });
  check('只开 progress：不挂 agent/created 监听', listeners.some((entry) => entry.event === 'agent/created') === false);
  check('只开 progress：只有一个 session/event 监听', listeners.filter((entry) => entry.event === 'session/event').length === 1);
  const listener = listeners.find((entry) => entry.event === 'session/event');
  listener.handler({ id: 'sess-int', header: {}, ownEvents: () => [] }, stepEnd(1, 1));
  check('只开 progress：第 1 步不注入', steers.length === 0, String(steers.length));
  listener.handler({ id: 'sess-int', header: {}, ownEvents: () => [] }, stepEnd(1, 2));
  await Promise.resolve();
  check('只开 progress：第 2 步按配置注入', steers.length === 1 && (steers[0]?.content?.[0]?.text ?? '').includes(NOTICE_PREFIX + '集成测试汇报'), JSON.stringify(steers[0]?.content));
  check('只开 progress：不注册任何端点', routes.length === 0, JSON.stringify(routes.map((route) => route.path)));
}
{
  // 只开续跑：step/end 不触发任何进度注入。
  const { ctx, routes, listeners } = makePluginCtx();
  const steers = [];
  ctx.agents.get = () => ({ steer: (message) => steers.push(message) });
  apply(ctx, { resume: true, progress: false });
  check('只关 progress：不注册任何端点', routes.length === 0, JSON.stringify(routes.map((route) => route.path)));
  check('只关 progress：只剩续跑的 session/event 监听', listeners.filter((entry) => entry.event === 'session/event').length === 1 && listeners.some((entry) => entry.event === 'agent/created'));
  const listener = listeners.find((entry) => entry.event === 'session/event');
  for (let i = 1; i <= 15; i += 1) listener.handler({ id: 'sess-off', header: {}, ownEvents: () => [] }, stepEnd(1, i));
  check('只关 progress：15 个 step/end 也不注入', steers.length === 0, String(steers.length));
}
// apply 注册的 agent/created 监听必须吞掉判定异常（否则会话创建失败）。
{
  const { ctx, routes, listeners } = makePluginCtx();
  const warns = [];
  ctx.logger.warn = (text) => warns.push(text);
  const agents = new Map();
  ctx.agents.get = (id) => agents.get(id);
  apply(ctx, { resume: true, progress: false });
  const listener = listeners.find((entry) => entry.event === 'agent/created');
  const agent = { id: 's9', session: { header: {}, ownEvents: () => { throw new Error('boom'); } } };
  let threw;
  try {
    await listener.handler({ agent });
  } catch (error) {
    threw = error;
  }
  check('装配后的 agent/created 监听吞异常（不阻断会话创建）', threw === undefined, String(threw));
  check('吞异常时记了 warn', warns.some((line) => line.includes('续跑判定失败')), JSON.stringify(warns));
  check('没有按钮端点时其它装配照常', routes.length === 0);
}

// 插件卸载：effect disposer 必须能安全调用。真实 ctx.inject 返回 Fiber（thenable 对象），
// 不是 disposer——cleanup 里若把它当函数调用，卸载时会抛 TypeError。
{
  const { ctx, disposers } = makePluginCtx();
  apply(ctx, { resume: true, progress: true });
  let threw;
  try {
    for (const dispose of disposers) dispose();
  } catch (error) {
    threw = error;
  }
  check('卸载插件时 disposer 不抛错', threw === undefined, String(threw));
}

// 插件在会话运行中被加载/热重载：没有新的 turn/start，也要把正在跑的会话补记进标记。
{
  const hmrHome = join(markerHome, 'hmr');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = hmrHome;
  try {
    const { ctx } = makePluginCtx();
    ctx.agents.list = () => [
      { id: 'sess-live', session: { header: {}, ownEvents: () => [start(1)] } },
      { id: 'sess-idle', session: { header: {}, ownEvents: () => [start(1), end(1, 'completed')] } },
      { id: 'sess-sub', session: { header: { origin: 'subagent' }, ownEvents: () => [start(1)] } }
    ];
    apply(ctx, { resume: true, progress: false });
    check('热重载补记：正在跑（未收尾）的会话写标记', existsSync(join(hmrHome, MARKER_DIR, 'sess-live')));
    check('热重载补记：已收尾的会话不写标记', existsSync(join(hmrHome, MARKER_DIR, 'sess-idle')) === false);
    check('热重载补记：子代理会话不写标记', existsSync(join(hmrHome, MARKER_DIR, 'sess-sub')) === false);
  } finally {
    process.env.DSH_HOME = previous;
  }
}

// 装配后的 session/event 监听：turn/start 写标记、turn/end 删标记，子代理不碰。
{
  const eventsHome = join(markerHome, 'events');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = eventsHome;
  try {
    const { ctx, listeners } = makePluginCtx();
    apply(ctx, { resume: true, progress: false });
    const listener = listeners.find((entry) => entry.event === 'session/event');
    listener.handler({ id: 'sess-ev', header: {} }, { type: 'turn/start' });
    check('session/event：turn/start 写运行标记', existsSync(join(eventsHome, MARKER_DIR, 'sess-ev')));
    listener.handler({ id: 'sess-ev', header: {} }, { type: 'turn/end' });
    check('session/event：turn/end 删运行标记', existsSync(join(eventsHome, MARKER_DIR, 'sess-ev')) === false);
    // 正常重启时宿主 dispose 补的收尾：标记必须留着，否则重启后没人知道这一轮没跑完。
    listener.handler({ id: 'sess-ev-disposed', header: {} }, { type: 'turn/start' });
    listener.handler({ id: 'sess-ev-disposed', header: {} }, endDisposed(1));
    check('session/event：dispose 补的收尾保留运行标记', existsSync(join(eventsHome, MARKER_DIR, 'sess-ev-disposed')));
    listener.handler({ id: 'sess-ev-disposed', header: {} }, end(1, 'completed'));
    check('session/event：disposed 之后正常收尾才删标记', existsSync(join(eventsHome, MARKER_DIR, 'sess-ev-disposed')) === false);
    listener.handler({ id: 'sess-sub-ev', header: { origin: 'subagent' } }, { type: 'turn/start' });
    check('session/event：子代理会话不写标记', existsSync(join(eventsHome, MARKER_DIR, 'sess-sub-ev')) === false);
    listener.handler({ id: 'sess-other-ev', header: {} }, { type: 'step/start' });
    check('session/event：非轮次边界事件不碰标记', existsSync(join(eventsHome, MARKER_DIR, 'sess-other-ev')) === false);
  } finally {
    process.env.DSH_HOME = previous;
  }
}

rmSync(markerHome, { recursive: true, force: true });

console.log(failed === 0 ? '\nall checks passed' : '\n' + failed + ' check(s) failed');
process.exit(failed === 0 ? 0 : 1);
