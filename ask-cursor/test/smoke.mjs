// ask-cursor 宿主端 smoke：不启动 DSH，只测工具名筛选、helper 计数与生命周期、装配面和二进制。
// 真实提问链路由本机 DSH 会话另行验证；这里不弹窗口。
import { EventEmitter } from 'node:events'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { apply, createHelperController, isAskUserQuestionTool, trackExecution, HELPER_PATH } from '../lib/index.js'

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log('ok   ' + name)
  } else {
    failed += 1
    console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail))
  }
}

const askExecution = { name: 'ask_user_question' }
const bashExecution = { name: 'bash' }
const cuaFirstUseExecution = { name: 'cua' }

// 1) 工具名筛选：只有 ask_user_question 的执行才算。
check('ask_user_question 工具执行命中', isAskUserQuestionTool(askExecution) === true)
check('bash 工具不命中', isAskUserQuestionTool(bashExecution) === false)
check('CUA 首次使用提示所属的 CUA 工具不命中', isAskUserQuestionTool(cuaFirstUseExecution) === false)
check('只有问题内容、没有工具执行名的对象不命中',
  isAskUserQuestionTool({ questions: [{ id: 'cua-first-use', question: 'New feature: computer use' }] }) === false)
check('null / 非对象不命中', isAskUserQuestionTool(null) === false && isAskUserQuestionTool('x') === false)
check('缺少 name 不命中', isAskUserQuestionTool({}) === false && isAskUserQuestionTool({ name: '' }) === false)
check('工具名大小写敏感', isAskUserQuestionTool({ name: 'Ask_User_Question' }) === false)

// 2) 控制器：并发计数只拉起一个 helper，最后一个释放就结束它。
class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.killed = false
    this.killSignal = undefined
    this.stdin = { on() {}, end() {}, write() {} }
  }

  kill(signal) {
    this.killed = true
    this.killSignal = signal
    return true
  }
}

function fakeSpawn() {
  const calls = []
  const spawnImpl = (binaryPath, args, options) => {
    const child = new FakeChild()
    calls.push({ binaryPath, args, options, child })
    return child
  }
  return { calls, spawnImpl }
}

const warnings = []
const logger = { warn: (message) => warnings.push(message), info() {}, debug() {} }

{
  const { calls, spawnImpl } = fakeSpawn()
  const controller = createHelperController({ spawnImpl, logger })
  controller.acquire()
  controller.acquire()
  check('两个并发提问只 spawn 一个 helper', calls.length === 1)
  check('计数为 2，helper 在运行', controller.pendingCount === 2 && controller.running === true)
  check('spawn 参数为二进制路径 + 只开 stdin 管道', calls[0].binaryPath === HELPER_PATH
    && calls[0].args.length === 0
    && calls[0].options.stdio[0] === 'pipe', JSON.stringify(calls[0]))
  controller.release()
  check('还剩一个问题时不结束 helper', controller.pendingCount === 1 && controller.running === true
    && calls[0].child.killed === false)
  controller.release()
  check('最后一个问题结束 → SIGTERM 结束 helper', controller.pendingCount === 0 && calls[0].child.killed === true
    && calls[0].child.killSignal === 'SIGTERM' && controller.running === false)
  controller.acquire()
  check('再次提问会重新拉起 helper', calls.length === 2 && controller.running === true)
  controller.dispose()
  check('dispose 结束正在运行的 helper 并清零计数', calls[1].child.killed === true
    && controller.pendingCount === 0 && controller.running === false)
  controller.acquire()
  check('dispose 之后的 acquire 被忽略', calls.length === 2 && controller.pendingCount === 0)
  let threw = false
  try {
    controller.release()
    controller.dispose()
  } catch {
    threw = true
  }
  check('dispose / release 重复调用不抛错', threw === false)
}

{
  const { calls, spawnImpl } = fakeSpawn()
  const controller = createHelperController({ spawnImpl, logger })
  controller.acquire()
  calls[0].child.emit('error', new Error('ENOENT'))
  check('helper error 事件后 running 变为 false 且不抛错', controller.running === false)
  controller.release()
  check('error 后的 release 仍正常计数', controller.pendingCount === 0)
}

{
  const localWarnings = []
  const controller = createHelperController({
    spawnImpl: () => { throw new Error('spawn failed') },
    logger: { warn: (message) => localWarnings.push(message), info() {}, debug() {} },
  })
  let threw = false
  try {
    controller.acquire()
  } catch {
    threw = true
  }
  check('spawn 同步抛错被吞掉，不影响提问链', threw === false && controller.running === false
    && controller.pendingCount === 1)
  check('spawn 失败会记 warning 提示编译 helper', localWarnings.some(message => message.includes('helper 启动失败')))
  controller.release()
}

// 3) trackExecution：持有/释放围绕 next()，抛错也释放；非提问工具原样放行。
{
  const { calls, spawnImpl } = fakeSpawn()
  const controller = createHelperController({ spawnImpl, logger })
  const answer = { answers: [{ id: 'q1', selected: ['是'] }] }
  let releaseGate
  const pending = trackExecution(controller, askExecution, () => new Promise((resolve) => { releaseGate = resolve }))
  check('next() 还没结算时 helper 正在运行', controller.running === true && calls.length === 1)
  releaseGate(answer)
  const result = await pending
  check('next() 的答案原样返回', result === answer)
  check('next() 结算后释放 helper', controller.running === false && calls[0].child.killed === true)

  let threw = false
  try {
    await trackExecution(controller, askExecution, async () => { throw new Error('provider failed') })
  } catch (error) {
    threw = error.message === 'provider failed'
  }
  check('next() 抛错时异常照常冒出且 helper 被释放', threw === true && controller.running === false
    && controller.pendingCount === 0)

  const before = calls.length
  let downstreamCalled = false
  const r = await trackExecution(controller, cuaFirstUseExecution, async () => { downstreamCalled = true; return 'ok' })
  check('CUA 等非提问工具不拉起 helper，直接交给下游', downstreamCalled === true && r === 'ok' && calls.length === before)
  controller.dispose()
}

{
  const { calls, spawnImpl } = fakeSpawn()
  const controller = createHelperController({ spawnImpl, logger })
  const a = trackExecution(controller, askExecution, () => new Promise(() => {}))
  const b = trackExecution(controller, askExecution, () => new Promise(() => {}))
  check('两个并发 trackExecution 只拉起一个 helper', calls.length === 1 && controller.pendingCount === 2)
  controller.dispose()
  check('卸载时即使提问未结算也结束 helper', calls[0].child.killed === true && controller.pendingCount === 0)
  void a
  void b
  controller.release()
  controller.release()
  check('卸载后迟到的 release 不抛错', controller.pendingCount === 0)
}

// 4) apply 装配面：tools/execute 监听 + 生命周期 effect。
{
  const listeners = []
  const effects = []
  const localWarnings = []
  const ctx = {
    logger: { warn: (message) => localWarnings.push(message), info() {}, debug() {} },
    on(event, callback, options) {
      listeners.push({ event, callback, options })
      return () => {}
    },
    effect(factory, label) {
      const disposer = factory()
      effects.push({ label, disposer })
      return disposer
    },
  }
  apply(ctx)
  if (process.platform === 'darwin') {
    check('注册一个 tools/execute 监听', listeners.length === 1
      && listeners[0].event === 'tools/execute' && typeof listeners[0].callback === 'function')
    check('监听不带 prepend，不改动其它 wrapper 的默认顺序', listeners[0].options?.prepend !== true)
    check('注册了释放 helper 的 effect', effects.length === 1
      && effects[0].label === 'ask-cursor: helper lifecycle' && typeof effects[0].disposer === 'function')
    let downstream = false
    const result = await listeners[0].callback(bashExecution, async () => {
      downstream = true
      return 'ok'
    })
    check('非提问工具经监听后原样到达下游', downstream === true && result === 'ok' && localWarnings.length === 0)
    let threw = false
    try {
      effects[0].disposer()
    } catch {
      threw = true
    }
    check('清理 effect 可调用且不抛错', threw === false)
  } else {
    check('非 macOS 不注册监听', listeners.length === 0)
    check('非 macOS 给出 warning', localWarnings.length === 1)
  }
}

// 5) 二进制与元数据。
{
  let executable = true
  try {
    accessSync(HELPER_PATH, constants.X_OK)
  } catch {
    executable = false
  }
  check('bin/ask-cursor-helper 存在且可执行', executable === true, HELPER_PATH)
  if (executable) {
    const size = statSync(HELPER_PATH).size
    const magic = readFileSync(HELPER_PATH).subarray(0, 4).toString('hex')
    check('helper 是非空 Mach-O 二进制', size > 10000 && ['cffaedfe', 'feedfacf', 'cafebabe', 'bebafeca'].includes(magic),
      'size=' + size + ' magic=' + magic)
  }

  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  check('manifest 名称与 DSH 引擎范围', manifest.name === 'dsh-plugin-ask-cursor'
    && manifest.engines?.dsh === '^0.3.0-rc.4')
  check('manifest 声明 dsh bundle 补丁', manifest.dsh?.bundle?.patch === './cordis.patch.yml')
  check('manifest 导出 locale 与 icon', manifest.exports['./icon'] === './icon.svg'
    && manifest.exports['./locale/*.json'] === './locale/*.json')
  check('manifest files 包含 helper、bin、locale、icon', ['bin', 'helper', 'locale', 'icon.svg', 'README.md']
    .every(entry => manifest.files.includes(entry)))
  for (const locale of ['zh', 'en']) {
    const meta = JSON.parse(readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8')).meta
    check(`${locale} locale 有标题与描述`, typeof meta?.title === 'string' && meta.title.length > 0
      && typeof meta?.description === 'string' && meta.description.length > 0)
  }
  const icon = readFileSync(new URL('../icon.svg', import.meta.url), 'utf8')
  check('icon 是自包含 SVG', icon.startsWith('<svg') && icon.includes('viewBox="0 0 36 36"')
    && !icon.includes('<script') && !icon.includes('<style') && !icon.includes('<image'))
}

// 6) helper 的 --probe 模式：可启动、打印 READY、stdin 关闭后自行退出（不显示窗口）。
function waitFor(predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer)
        reject(new Error('timeout: ' + label))
      }
    }, 20)
  })
}

{
  const helper = spawn(HELPER_PATH, ['--probe'], { stdio: ['pipe', 'pipe', 'pipe'] })
  let output = ''
  helper.stdout.on('data', (chunk) => { output += chunk.toString() })
  let stderr = ''
  helper.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  try {
    await waitFor(() => output.includes('READY'), 4000, 'helper READY')
    check('helper --probe 打印 READY', output.includes('READY'))
    check('stdin 还开着时 helper 保持运行', helper.exitCode === null)
    const exitPromise = new Promise((resolve) => helper.once('exit', (code, signal) => resolve({ code, signal })))
    helper.stdin.end()
    const result = await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 3000)),
    ])
    if (result.timeout) helper.kill('SIGKILL')
    check('stdin 关闭后 helper 退出且退出码为 0', result.timeout !== true && result.code === 0,
      'result=' + JSON.stringify(result) + ' stderr=' + stderr.slice(0, 200))
  } catch (error) {
    helper.kill('SIGKILL')
    check('helper --probe 生命周期验证', false, error.message)
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
