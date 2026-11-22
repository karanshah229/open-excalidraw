// Cross-platform replacement for `VAR=value cmd args` in package.json scripts
// (cmd.exe does not understand the POSIX inline-env form).
//
//   node tests/helpers/run-with-env.mjs KEY=value [KEY2=value ...] -- node tests/x.mjs --flag
//
// `node` resolves to the current Node binary; other commands go through spawnTool.
import { spawn } from 'node:child_process'
import { killTree, spawnTool } from './platform.mjs'

const argv = process.argv.slice(2)
const separator = argv.indexOf('--')
if (separator < 1 || separator === argv.length - 1) {
  console.error('usage: run-with-env.mjs KEY=value [...] -- command [args...]')
  process.exit(2)
}
const env = { ...process.env }
for (const pair of argv.slice(0, separator)) {
  const index = pair.indexOf('=')
  if (index < 1) {
    console.error(`run-with-env: expected KEY=value, got ${pair}`)
    process.exit(2)
  }
  env[pair.slice(0, index)] = pair.slice(index + 1)
}
const [command, ...args] = argv.slice(separator + 1)
const options = { stdio: 'inherit', env }
const child = command === 'node' ? spawn(process.execPath, args, options) : spawnTool(command, args, options)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => killTree(child, signal))
child.on('error', (error) => {
  console.error(error.message)
  process.exit(1)
})
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
