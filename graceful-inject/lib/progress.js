/**
 * 优雅注入 · 功能二：自动进度汇报（progress）。
 *
 * 每完成 12 个步骤（`step/end`：一次模型调用加上它请求的工具执行），就往会话注入一条
 * 「汇报当前任务进度」的通知。注入走 `agent.steer`：正在跑时在最近一个步骤边界被取走，
 * 是上下文注入，不新开轮；**不调用 `agent.cancel`**，当前步骤与工具调用不会被中止。
 * 模型收到后会把进度写成普通的助手消息出现在同一段对话里，然后继续手头任务。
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

/** 把配置里的步数收敛成正整数，非法值回落默认值。 */
function normalizeProgressEvery(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return DEFAULT_PROGRESS_EVERY;
  return value;
}

/** 把配置里的注入文本收敛成非空字符串，空值回落默认文本。 */
function normalizeProgressText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : PROGRESS_TEXT;
}

/** 组装那条进度汇报通知。导出一份便于测试直接断言。 */
function progressMessage(text = PROGRESS_TEXT) {
  const body = NOTICE_PREFIX + text;
  return createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: boundContextSummary(body) }
  });
}

/**
 * 创建自动进度控制器。导出以便测试用假 ctx 直接驱动，不必起宿主进程。
 *
 * @param ctx - 携带 `agents` 的宿主上下文。
 * @param options - `{ progressEvery, progressText }`，缺省每 12 步、默认文本。
 * @returns `{ every, onEvent, steps }`；`onEvent(session, event)` 在事件命中 `step/end`
 *   且累计满 `every` 步时调用 `agent.steer`，返回是否本次注入了通知。
 */
function createProgressController(ctx, options = {}) {
  const every = normalizeProgressEvery(options.progressEvery);
  const text = normalizeProgressText(options.progressText);
  /** sessionId → 自上次注入以来已完成的步数。 */
  const steps = new Map();
  /** 已经安排了延迟注入、还没执行的会话，避免同一会话重复排。 */
  const pending = new Set();

  /**
   * `session/event` 是 append 提交后的同步广播；在回调里直接 `agent.steer` 会让
   * inbox 往同一条 session 再 append 一次，触发宿主的「append 进行中不可重入」保护。
   * 所以真正注入放到微任务里，等这次 append 的发布调用栈退出后再做。
   * 微任务在下一步的 `preStep` 认领 inbox 之前执行，因此消息仍会被下一步看到。
   */
  const schedule = (sessionId) => {
    if (pending.has(sessionId)) return;
    pending.add(sessionId);
    queueMicrotask(() => {
      pending.delete(sessionId);
      try {
        const agent = ctx.agents.get(sessionId);
        if (agent === undefined) return;
        agent.steer(progressMessage(text));
        ctx.logger?.info?.('graceful-inject: 会话 ' + sessionId + ' 已完成 ' + every + ' 步，已注入进度汇报请求');
      } catch (error) {
        ctx.logger?.warn?.('graceful-inject: 进度汇报注入失败（不影响当前步骤）: ' + String(error?.message ?? error));
      }
    });
  };

  const onEvent = (session, event) => {
    if (event?.type !== 'step/end') return false;
    // 子代理的输出不直接给用户看，不催它汇报。
    if (session?.header?.origin === 'subagent') return false;
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    const agent = ctx.agents.get(sessionId);
    if (agent === undefined) return false;
    const count = (steps.get(sessionId) ?? 0) + 1;
    if (count < every) {
      steps.set(sessionId, count);
      return false;
    }
    steps.set(sessionId, 0);
    // 只用 steer：运行中在最近一个步骤边界被取走，不打断任何工具调用。
    // 不能在 session/event 回调里同步 steer（会重入 session append），延到微任务。
    schedule(sessionId);
    return true;
  };

  return { every, onEvent, pending, steps };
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
  normalizeProgressEvery,
  normalizeProgressText,
  PROGRESS_TEXT,
  progressMessage
};
