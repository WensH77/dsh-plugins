// 重新编译 bin/ask-cursor-helper。需要 macOS 和 Xcode Command Line Tools（swiftc）。
import { chmodSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

if (process.platform !== 'darwin') {
  console.error('ask-cursor: helper 只支持 macOS。')
  process.exit(1)
}

const root = fileURLToPath(new URL('..', import.meta.url))
const source = join(root, 'helper', 'AskCursorHelper.swift')
const outDir = join(root, 'bin')
const output = join(outDir, 'ask-cursor-helper')

mkdirSync(outDir, { recursive: true })
const result = spawnSync('swiftc', ['-O', source, '-o', output], { stdio: 'inherit' })
if (result.error) {
  console.error('ask-cursor: 找不到 swiftc，请先安装 Xcode Command Line Tools：', result.error.message)
  process.exit(1)
}
if (result.status !== 0) process.exit(result.status ?? 1)
chmodSync(output, 0o755)
console.log('ask-cursor: helper 已编译 → ' + output)
