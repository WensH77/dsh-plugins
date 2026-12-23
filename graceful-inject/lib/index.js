/**
 * dsh-plugin-graceful-inject — 宿主端装配。
 *
 * 「优雅注入」是一个插件、两个**可插拔**的注入功能，各自有独立开关：
 *
 *   - `resume`（续跑）：DSH 因崩溃/被强杀/关闭超时退出后，本轮被补记为 `interrupted`
 *     的会话自动投递一条带来源标记的「服务中断，继续执行」（含子代理重新唤起的指引）。默认开。触发面两个：会话被打开时，
 *     以及宿主启动时扫描上次运行中的会话并在后台接管（不需要先点开它）。
 *   - `progress`（自动进度汇报）：每完成 `progressEvery` 步（默认 12），用 `agent.steer`
 *     注入一条「汇报当前任务进度，然后继续」的通知。不打断当前步骤，模型会在同一段对话里
 *     直接回复进度。默认开。
 *
 * 开关写在 profile 的 `cordis.patch.yml` 里（见 README「配置」），关掉的模块不注册任何监听。
 * 0.11.0 起不再有标题栏按钮和 HTTP 端点。
 *
 * 两个功能都只做「投递一条带来源的消息」这一件事，不碰会话内容；续跑例外地在
 * `<DSH_HOME>/graceful-inject/running/` 里维护运行标记（见 lib/resume.js）。
 * 具体实现见 lib/resume.js 与 lib/progress.js。
 */
import z from '@deepseek-ai/schemastery';
import { mountProgress, normalizeProgressEvery, normalizeProgressText, DEFAULT_PROGRESS_EVERY, PROGRESS_TEXT } from './progress.js';
import { mountResume } from './resume.js';

const name = 'graceful-inject';
/** 宿主服务：两个功能都用 agents；续跑还要 sessions 与 timer。 */
const inject = ['agents', 'sessions', 'timer'];

/**
 * 两个功能的开关，以及自动进度汇报的步数与注入文本。
 *
 * 模块是独立的：关掉 `resume` 不影响自动进度汇报，关掉 `progress` 也照常自动续跑。
 *
 * `progressEvery` / `progressText` 是**运行时**可改的：写进 profile 的 `cordis.patch.yml` 后，
 * dsh 的热重载会重建插件实例、重新读这些值，不需要重启进程。
 */
const Config = z.object({
  resume: z.boolean().default(true),
  progress: z.boolean().default(true),
  progressEvery: z.number().step(1).min(1).default(DEFAULT_PROGRESS_EVERY),
  progressText: z.string().default(PROGRESS_TEXT)
});

/**
 * 注册插件：按开关装配功能模块。
 * @param ctx - 宿主上下文。
 * @param config - 经 {@link Config} 校验后的配置。
 */
function apply(ctx, config) {
  const options = {
    resume: config?.resume !== false,
    progress: config?.progress !== false,
    progressEvery: normalizeProgressEvery(config?.progressEvery),
    progressText: normalizeProgressText(config?.progressText)
  };

  if (options.progress) {
    ctx.effect(() => mountProgress(ctx, options), 'graceful-inject: progress listener');
  } else {
    ctx.logger.info('graceful-inject: 功能二 progress 已关闭（不监听步骤，不注入进度汇报）');
  }

  if (options.resume) {
    ctx.effect(() => mountResume(ctx), 'graceful-inject: resume listener');
  } else {
    ctx.logger.info('graceful-inject: 功能一 resume 已关闭（不监听 agent/created / session/event，不维护运行标记）');
  }
}

export { Config, apply, inject, name };
export default { Config, apply, inject, name };
