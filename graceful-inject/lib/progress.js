/**
 * 优雅注入 · 功能二：自动进度汇报（progress）。
 *
 * 每完成 12 个步骤（`step/end`：一次模型调用加上它请求的工具执行），就往会话注入一条
 * 「汇报当前任务进度」的通知。注入走 `agent.steer`：正在跑时在最近一个步骤边界被取走，
 * 是上下文注入，不新开轮；**不调用 `agent.cancel`**，当前步骤与工具调用不会被中止。
 * 模型收到后会把进度写成普通的助手消息出现在同一段对话里，然后继续手头任务。
 *
 * 模型偶尔只看得到通知却只回工具调用，聊天里没有任何进度文字（实测 session-600e1b5c
 * 最后一轮连续 3 次注入之后都没有产出可见文字）。所以正文包在 `<system-reminder>` 里并
 * 明确要求「必须是面向用户的普通助手文本，不能只写在思考里，也不能只调用工具」；注入后
 * 等这条提醒真正以 `user/message` 提交给模型（见下面投递时序），下一步的
 * `assistant/message` 没有可见 text 块就在该步结束时补发，最多 MAX_RETRIES 次。
 *
 * 投递时序：`session/event` 是 append 提交后的同步广播，回调里直接 `agent.steer` 会重入
 * append，所以注入放在微任务里；而宿主在 `step/end` 之后会同步走下一步的 `preStep` 并先把
 * 当时为空的 inbox 认领掉，微任务才轮到。于是注入的消息通常要到**再下一步**才以
 * `user/message` 出现在会话里（step/end N 触发 → 通常 step N+2 的 user/message）。例外：若
 * `step/end` 后宿主会 `await` 一次串行通知（`turnEnds && nextStep.length === 0` 时的
 * turn-stopping，常见于回合最后一步且 inbox 为空），微任务得以在 await 期间先插入 inbox，
 * 提醒会在 N+1 被认领。异常路径里 `turn/end` 可能先于微任务同步落下，所以
 * `turn/end` 会把排队中的注入一并作废，微任务执行前也再校验消息归属，绝不 steer 一条过期提醒。
 * 补发的判定因此从观察到自己的 `user/message` 开始，不能从注入调用开始数，否则会把还没轮到
 * 模型的那一步误判成「模型没有汇报」而重复催。
 *
 * 一条提醒还没兑现（既没写出可见文字，也没到补发上限）时，优先走补发/放弃，不开启新的正常
 * 周期；这样 progressEvery 很小时（1、2、3）补发也不会被新提醒覆盖。计数只在真的排上注入
 * 后才清零；注入后连续 MAX_UNARMED_STEPS 个 `step/end` 都看不到自己的 `user/message`
 *（例如消息被取消清掉了 inbox），也放弃这条提醒，避免堵住后面的周期。
 *
 * 消息带自定义来源（`source.kind = graceful-inject` + `form: 'notice'`），聊天里是
 * 触发条目而不是用户气泡——用户没说过这句话，是插件说的。
 *
 * 计数按会话保存「自上次汇报请求以来完成的步骤数」，每满一次就清零；跨轮次不清零，
 * 因为「每执行 N 步汇报一次」不按轮次切分。子代理会话不汇报（它的输出不直接面向用户，
 * 父代理本来就会汇总）。
 *
 * 开关：`progress: false` 时不注册 `session/event` 监听，也不注入任何消息。
 */
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm';
import { NOTICE_PREFIX, SOURCE_KIND } from './source.js';

/** 默认每多少步汇报一次。 */
const DEFAULT_PROGRESS_EVERY = 12;
/**
 * 默认注入的汇报请求。除了「汇报进度」还要明确「继续执行、不要等确认」：
 * 这条通知在回合中间作为一条用户消息出现，不写清楚模型会只汇报一句就结束当前轮。
 */
const PROGRESS_TEXT = '简要汇报当前任务进度（已完成什么、接下来做什么），然后继续执行当前任务，不要停下来等确认。';
/**
 * 跟在汇报请求后面的固定要求：汇报必须以面向用户的助手正文出现。
 * 模型常把「汇报进度」只写进思考再直接发起工具调用，聊天里看不到任何进度。
 */
const PROGRESS_REQUIREMENT = '这是一条自动进度提醒：上面的汇报必须写成面向用户的普通助手文本，出现在回复正文里，不能只写在思考里，也不能只调用工具。';
/** 上一条提醒没换来可见文字时补发的正文。 */
const PROGRESS_RETRY_TEXT = '上一次进度提醒之后没有出现面向用户的进度文字。现在先在回复正文里输出一条简短的进度汇报（已完成什么、接下来做什么），写成普通助手文本，不能只写在思考里，也不能只调用工具；然后再继续执行当前任务，不要停下来等确认。';
/** 提醒以 `user/message` 提交给模型后，隔多少个 `step/end` 还没看到可见文字就补发。 */
const RETRY_AFTER_STEPS = 1;
/** 每次提醒最多补发几次。 */
const MAX_RETRIES = 2;
/** 注入后最多等多少个 `step/end` 还看不到自己的 `user/message` 提交，就认为这条提醒丢了。 */
const MAX_UNARMED_STEPS = 4;

/** 把配置里的步数收敛成正整数，非法值回落默认值。 */
function normalizeProgressEvery(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return DEFAULT_PROGRESS_EVERY;
  return value;
}

/** 把配置里的注入文本收敛成非空字符串，空值回落默认文本。 */
function normalizeProgressText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : PROGRESS_TEXT;
}

/** 以 `<system-reminder>` 形式交给模型，和宿主自己的提醒保持同一种格式。 */
function reminderBody(text) {
  return '<system-reminder>\n' + text + '\n</system-reminder>';
}

/** 助手消息里是否有面向用户的可见文字（只有思考或工具调用不算）。 */
function isVisibleAssistantText(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return false;
  return content.some(block => block?.type === 'text'
    && typeof block.text === 'string'
    && block.text.trim() !== '');
}

/** 组装那条进度汇报通知。导出一份便于测试直接断言。 */
function progressMessage(text = PROGRESS_TEXT) {
  const request = NOTICE_PREFIX + text;
  return createUserMessage({
    content: [{ type: 'text', text: reminderBody(request + '\n' + PROGRESS_REQUIREMENT) }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: boundContextSummary(request) }
  });
}

/** 上一条提醒没换来可见文字时的补发通知。 */
function progressRetryMessage() {
  const request = NOTICE_PREFIX + PROGRESS_RETRY_TEXT;
  return createUserMessage({
    content: [{ type: 'text', text: reminderBody(request) }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: boundContextSummary(request) }
  });
}

/**
 * 创建自动进度控制器。导出以便测试用假 ctx 直接驱动，不必起宿主进程。
 *
 * @param ctx - 携带 `agents` 的宿主上下文。
 * @param options - `{ progressEvery, progressText }`，缺省每 12 步、默认文本。
 * @returns `{ every, onEvent, pending, steps, outstanding, maxRetries }`；
 *   `onEvent(session, event)` 在事件命中 `step/end` 且累计满 `every` 步时调用
 *   `agent.steer`，返回是否本次注入了通知；提醒以 `user/message` 提交后，下一步没有
 *   可见文字时补发，也算本次注入。
 */
function createProgressController(ctx, options = {}) {
  const every = normalizeProgressEvery(options.progressEvery);
  const text = normalizeProgressText(options.progressText);
  /** sessionId → 自上次注入以来已完成的步数。 */
  const steps = new Map();
  /**
   * sessionId → 这条提醒的投递/汇报状态：`{ id, armed, missed, retries }`。
   * `id` 是注入消息的 id；`armed` 在观察到同 id 的 `user/message` 后才为 true
   * （steer 的消息通常到再下一步才提交给模型）；之后每步检查模型有没有写出可见文字。
   */
  const outstanding = new Map();
  /** sessionId → 已经排进微任务、还没执行的注入消息。 */
  const pending = new Map();

  /**
   * 把一条提醒放进 inbox。`session/event` 回调里不能同步 `steer`（append 不可重入），
   * 所以延迟到微任务；微任务执行前先把状态记为「已注入、等提交」。
   * @returns 是否成功排上（同一会话已有排上的注入时返回 false）。
   */
  const schedule = (sessionId, kind, message, retries) => {
    if (pending.has(sessionId)) return false;
    pending.set(sessionId, message);
    outstanding.set(sessionId, { id: message.id, armed: false, missed: 0, unarmed: 0, retries });
    queueMicrotask(() => {
      // 微任务跑之前这条注入可能已经被 turn/end 收尾作废：绝不能再 steer。
      if (pending.get(sessionId) !== message) return;
      pending.delete(sessionId);
      const current = outstanding.get(sessionId);
      if (current === undefined || current.id !== message.id) return;
      try {
        const agent = ctx.agents.get(sessionId);
        if (agent === undefined) {
          if (outstanding.get(sessionId)?.id === message.id) outstanding.delete(sessionId);
          return;
        }
        agent.steer(message);
        ctx.logger?.info?.(kind === 'retry'
          ? 'graceful-inject: 会话 ' + sessionId + ' 的进度汇报没有产出可见文字，已补发进度汇报请求'
          : 'graceful-inject: 会话 ' + sessionId + ' 已完成 ' + every + ' 步，已注入进度汇报请求');
      } catch (error) {
        if (outstanding.get(sessionId)?.id === message.id) outstanding.delete(sessionId);
        ctx.logger?.warn?.('graceful-inject: 进度汇报注入失败（不影响当前步骤）: ' + String(error?.message ?? error));
      }
    });
    return true;
  };

  const onEvent = (session, event) => {
    // 子代理的输出不直接给用户看，不催它汇报。
    if (session?.header?.origin === 'subagent') return false;
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    const type = event?.type;
    const state = outstanding.get(sessionId);
    // 自己的提醒真正写进会话（模型下一步就能看到）后，才开始等它的进度文字。
    if (type === 'user/message') {
      if (state !== undefined && !state.armed && event?.data?.id === state.id) state.armed = true;
      return false;
    }
    // 模型写出了面向用户的文字：这次提醒兑现了。
    if (type === 'assistant/message') {
      if (state !== undefined && state.armed && isVisibleAssistantText(event?.data?.message)) outstanding.delete(sessionId);
      return false;
    }
    // 本轮结束了还没写文字，就不再追着补发；下一轮由新的进度周期负责。
    if (type === 'turn/end') {
      // 连还没执行的注入也一起作废：轮次已结束，不能让它迟到后进 inbox 或新开一轮。
      pending.delete(sessionId);
      outstanding.delete(sessionId);
      return false;
    }
    if (type !== 'step/end') return false;
    const agent = ctx.agents.get(sessionId);
    if (agent === undefined) return false;

    const count = (steps.get(sessionId) ?? 0) + 1;
    steps.set(sessionId, count);

    const waiting = outstanding.get(sessionId);
    if (waiting !== undefined) {
      if (!waiting.armed) {
        // 提醒还没以 user/message 提交给模型：多半是注入微任务排在下一步认领之后，
        // 通常隔一两步就会被认领。等太久说明消息被清掉/丢了，放弃这条提醒。
        waiting.unarmed += 1;
        if (waiting.unarmed < MAX_UNARMED_STEPS) return false;
        outstanding.delete(sessionId);
        ctx.logger?.warn?.('graceful-inject: 会话 ' + sessionId + ' 的进度提醒迟迟没有提交给模型，放弃本次提醒');
      } else {
        waiting.missed += 1;
        if (waiting.missed < RETRY_AFTER_STEPS) return false;
        if (waiting.retries >= MAX_RETRIES) {
          outstanding.delete(sessionId);
          ctx.logger?.warn?.('graceful-inject: 会话 ' + sessionId + ' 连续 ' + (MAX_RETRIES + 1) + ' 次进度提醒仍未产出可见文字，等下一周期再试');
        } else if (schedule(sessionId, 'retry', progressRetryMessage(), waiting.retries + 1)) {
          return true;
        } else {
          // 没排上（同一会话另有注入在排队）：保持 missed，下一步再试。
          return false;
        }
      }
    }

    if (count < every) return false;
    // 只在真的排上微任务后才清计数；否则保留计数，下一步再试。
    if (!schedule(sessionId, 'progress', progressMessage(text), 0)) return false;
    steps.set(sessionId, 0);
    return true;
  };

  return { every, onEvent, pending, steps, outstanding, maxRetries: MAX_RETRIES };
}

/**
 * 注册自动进度监听。绑在插件 ctx 生命周期上，停用即回收。
 *
 * 监听器抛错只记 warn：进度汇报是附加行为，不能影响正在跑的步骤。
 *
 * @param ctx - 宿主上下文（携带 agents 与 logger）。
 * @param options - `{ progressEvery, progressText }`。
 * @returns 释放监听器的函数。
 */
function mountProgress(ctx, options = {}) {
  const controller = createProgressController(ctx, options);
  const off = ctx.on('session/event', (session, event) => {
    try {
      if (!controller.onEvent(session, event)) return;
    } catch (error) {
      ctx.logger.warn('graceful-inject: 进度汇报注入失败（不影响当前步骤）: ' + String(error?.message ?? error));
    }
  });
  ctx.logger.info('graceful-inject: 功能二 progress 已启用（每 ' + controller.every + ' 步自动注入进度汇报请求，不打断当前步骤）');
  return off;
}

export {
  createProgressController,
  DEFAULT_PROGRESS_EVERY,
  mountProgress,
  MAX_RETRIES,
  MAX_UNARMED_STEPS,
  normalizeProgressEvery,
  normalizeProgressText,
  PROGRESS_REQUIREMENT,
  PROGRESS_RETRY_TEXT,
  PROGRESS_TEXT,
  progressMessage,
  progressRetryMessage,
  RETRY_AFTER_STEPS
};
