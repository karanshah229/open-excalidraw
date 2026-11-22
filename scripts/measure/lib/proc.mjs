// Child-process helpers that behave the same on Windows and POSIX.
// On win32, `pnpm` and `firebase` are .cmd shims, so they need `shell: true`,
// and a process tree has to be killed with taskkill (negative PIDs are POSIX-only).
import { spawn, execFileSync } from 'node:child_process'
import { ROOT } from './paths.mjs'

const isWin = process.platform === 'win32'

/** Quote one argument for a shell command line (only used when shell: true). */
function quote(arg) {
  if (!/[\s"&|<>^]/.test(arg)) return arg
  return `"${arg.replace(/"/g, '\\"')}"`
}

/** Spawn a command; with shell on win32 the args are pre-quoted into one command line. */
export function spawnCmd(command, args, options = {}) {
  const shell = options.shell ?? isWin
  const line = shell ? [command, ...args].map(quote).join(' ') : command
  return spawn(line, shell ? [] : args, { cwd: ROOT, ...options, shell })
}

/** Run to completion. Resolves with { code, stdout, stderr }; rejects on non-zero unless allowFail. */
export function run(command, args, { allowFail = false, quiet = true, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnCmd(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d
      if (!quiet) process.stdout.write(d)
    })
    child.stderr.on('data', (d) => {
      stderr += d
      if (!quiet) process.stderr.write(d)
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0 || allowFail) resolve({ code, stdout, stderr })
      else
        reject(new Error(`${command} ${args.join(' ')} exited ${code}\n${stderr.slice(-2000) || stdout.slice(-2000)}`))
    })
  })
}

/** Kill a child and all of its descendants (java emulators, node workers, ...). */
export function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return
  try {
    if (isWin) execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
    else process.kill(-child.pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Poll `fn` until it returns a truthy value or the timeout elapses. Errors thrown by
 * `fn` are retried; throw an error with `fatal = true` to stop immediately.
 */
export async function waitFor(fn, { timeout = 60_000, interval = 250, label = 'condition' } = {}) {
  const start = Date.now()
  let lastError
  while (Date.now() - start < timeout) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      if (error.fatal) throw error
      lastError = error
    }
    await sleep(interval)
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

/** An Error that makes waitFor stop polling immediately. */
export function fatal(message) {
  return Object.assign(new Error(message), { fatal: true })
}
