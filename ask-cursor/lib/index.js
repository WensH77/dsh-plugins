/**
 * ask-cursor — ask_user_question 等待回答时，在本机鼠标周围显示蓝色脉冲环。
 *
 * 宿主端只负责工具执行生命周期的计数与 helper 进程管理：
 *   - 用 `tools/execute` waterfall 包住 `ask_user_question` 的执行：exec.name 精确等于工具名
 *     时 acquire，调用 next() 让工具照常执行（等待回答期间仍在执行中），结算时在 finally 里 release。
 *   - 只认 ask_user_question 工具本身，因此权限审批、计划审阅、CUA 首次使用提示等也调用
 *     userQuestions.ask 的流程不会触发光环。
 *   - 第一个等待中的问题出现时启动一个 Swift helper；还有问题时保持；最后一个结束后结束 helper。
 *     插件卸载时同样结束 helper，helper 自己也会在 stdin 管道关闭（父进程退出）时退出。
 *
 * 光环本身由 helper 用透明置顶面板绘制，不改系统指针，也不拦截任何输入。
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'ask-cursor'
export const HELPER_PATH = fileURLToPath(new URL('../bin/ask-cursor-helper', import.meta.url))

export const ASK_TOOL_NAME = 'ask_user_question'

/**
 * 判断一次工具执行是不是 ask_user_question（legacy 与 timed 模式同名）。
 * @param exec - `tools/execute` waterfall 的工具执行对象。
 * @returns 需要显示鼠标光环时为 true。
 */
export function isAskUserQuestionTool(exec) {
  return exec !== null && typeof exec === 'object' && exec.name === ASK_TOOL_NAME
}

/**
 * 管 helper 的引用计数：有等待中的提问就让它跑着，全部结束或插件卸载就结束它。
 * 不直接触碰窗口系统；窗口由 helper 进程负责。
 * @param options - 测试可注入 spawnImpl、binaryPath、logger。
 */
export function createHelperController(options = {}) {
  const spawnImpl = options.spawnImpl ?? spawn
  const binaryPath = options.binaryPath ?? HELPER_PATH
  const logger = options.logger ?? console

  let pending = 0
  let child
  let disposed = false

  function log(level, message) {
    try {
      logger?.[level]?.(message)
    } catch {
      // 日志失败不能影响提问回答链。
    }
  }

  function stop() {
    const current = child
    child = undefined
    if (current === undefined) return
    try {
      current.kill('SIGTERM')
    } catch (error) {
      log('warn', 'ask-cursor: 结束 helper 失败：' + (error?.message ?? String(error)))
    }
  }

  function start() {
    if (child !== undefined || disposed) return
    try {
      const proc = spawnImpl(binaryPath, [], { stdio: ['pipe', 'ignore', 'ignore'] })
      child = proc
      proc.on('error', (error) => {
        if (child === proc) child = undefined
        log('warn', 'ask-cursor: helper 启动失败。请确认已编译 helper（npm run build:helper）：'
          + (error?.message ?? String(error)))
      })
      proc.on('exit', () => {
        if (child === proc) child = undefined
      })
      // 父进程不向 stdin 写数据；保持管道打开即可让 helper 知道父进程还活着。
      proc.stdin?.on('error', () => {})
    } catch (error) {
      log('warn', 'ask-cursor: helper 启动失败。请确认已编译 helper（npm run build:helper）：'
        + (error?.message ?? String(error)))
    }
  }

  return {
    acquire() {
      if (disposed) return
      pending += 1
      if (child === undefined) start()
    },
    release() {
      if (pending === 0) return
      pending -= 1
      if (pending === 0) stop()
    },
    dispose() {
      if (disposed) return
      disposed = true
      pending = 0
      stop()
    },
    get pendingCount() {
      return pending
    },
    get running() {
      return child !== undefined
    },
  }
}

/**
 * 包裹一次工具执行：ask_user_question 执行期间持有 helper，next() 结算后释放。
 * 其它工具的执行原样交给下游。
 * @param controller - helper 控制器。
 * @param exec - 工具执行对象。
 * @param next - 让工具实际执行的下一层。
 */
export async function trackExecution(controller, exec, next) {
  if (!isAskUserQuestionTool(exec)) return next()
  controller.acquire()
  try {
    return await next()
  } finally {
    controller.release()
  }
}

/**
 * 宿主插件入口。
 * @param ctx - 宿主上下文（Cordis）。
 */
export function apply(ctx) {
  if (process.platform !== 'darwin') {
    try {
      ctx.logger?.warn?.('ask-cursor: 只支持 macOS，当前平台不启用鼠标光环')
    } catch {
      // 日志失败不影响插件装配。
    }
    return
  }
  const controller = createHelperController({ logger: ctx.logger })
  ctx.effect(() => () => controller.dispose(), 'ask-cursor: helper lifecycle')
  ctx.on(
    'tools/execute',
    (exec, next) => trackExecution(controller, exec, next),
  )
}

export default { name, apply }
