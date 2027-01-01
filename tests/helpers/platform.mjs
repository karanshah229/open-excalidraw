// Cross-platform helpers for test runners and browser suites.
// Keep this file dependency-free: it is imported by every runner and by many
// browser tests, on macOS, Windows and Linux CI.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const isWindows = process.platform === 'win32'
export const isMac = process.platform === 'darwin'
/** Windows' taskkill by absolute path (not looked up on PATH). */
export const taskkillExe = join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'taskkill.exe')
export const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

const chromeCandidates = {
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  win32: [
    join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe')] : []),
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/google/chrome/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ],
}

/** Chrome executable for puppeteer-core: CHROME_PATH, else the platform's usual install. */
export function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const candidates = chromeCandidates[process.platform] ?? chromeCandidates.linux
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

const androidStudioJbr = 'C:/Program Files/Android/Android Studio/jbr'

/**
 * Environment for the Firebase emulators (firebase-tools 15 needs Java 21+).
 * Java home: V2_JAVA_HOME, else Android Studio's bundled JBR on Windows when installed,
 * else JAVA_HOME; with none of these, the `java` on PATH is used as is (Linux CI sets
 * JAVA_HOME via actions/setup-java). JAVA_TOOL_OPTIONS is removed: Java echoes it on
 * stderr and the Storage emulator then answers uploads with HTTP 500.
 */
export function emulatorEnv(env = process.env) {
  const result = { ...env }
  delete result.JAVA_TOOL_OPTIONS
  const javaHome =
    env.V2_JAVA_HOME || (isWindows && existsSync(androidStudioJbr) ? androidStudioJbr : undefined) || env.JAVA_HOME
  if (javaHome) {
    const path = result.PATH ?? result.Path ?? ''
    delete result.Path
    result.JAVA_HOME = javaHome
    result.PATH = `${join(javaHome, 'bin')}${isWindows ? ';' : ':'}${path}`
  }
  return result
}

/**
 * The key Excalidraw treats as "Ctrl or Cmd". Excalidraw reads navigator.platform,
 * which in (headless) Chrome follows the host OS: Meta on macOS, Control elsewhere.
 */
export function modifierKey() {
  return isMac ? 'Meta' : 'Control'
}

/** Keys for undo, in press order (modifier first). */
export function undoShortcut() {
  return [modifierKey(), 'z']
}

/** A file path in the OS temp directory (replaces hard-coded `/tmp/...`). */
export function tempPath(name) {
  return join(tmpdir(), name)
}

/** Dynamic import of an absolute filesystem path (raw `D:\` paths are not valid ESM specifiers). */
export function importFile(path) {
  return import(pathToFileURL(path).href)
}

/** Directory link that works without admin rights or Developer Mode on Windows. */
export function linkDir(target, path) {
  return symlink(target, path, isWindows ? 'junction' : 'dir')
}

/** Prints the end of a failed suite's log file, so that CI output shows why it failed. */
export async function printLogTail(path, lines = 80) {
  const text = await readFile(path, 'utf8').catch((error) => `(no log: ${error.message})`)
  console.log(`--- last ${lines} lines of ${path}\n${text.trimEnd().split('\n').slice(-lines).join('\n')}\n---`)
}

function quoteForCmd(arg) {
  const value = String(arg)
  if (value === '') return '""'
  if (!/[\s"&|<>^()%!]/.test(value)) return value
  return `"${value.replace(/"/g, '""')}"`
}

/**
 * Resolve a CLI to something `spawn` can start without a shell.
 * - firebase: `node <firebase-tools>/lib/bin/firebase.js` (workspace dev dependency).
 * - pnpm: `node <pnpm.cjs>` when we were started by pnpm (npm_execpath).
 * Returns null when no shell-free form is known.
 */
function resolveTool(command) {
  if (command === 'firebase') {
    try {
      const require = createRequire(join(repoRoot, 'package.json'))
      const pkgPath = require.resolve('firebase-tools/package.json')
      const pkg = require(pkgPath)
      const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.firebase
      return { command: process.execPath, prefix: [join(pkgPath, '..', bin)] }
    } catch {
      return null
    }
  }
  if (command === 'pnpm') {
    const execPath = process.env.npm_execpath
    if (execPath && /pnpm\.c?js$/i.test(execPath) && existsSync(execPath))
      return { command: process.execPath, prefix: [execPath] }
  }
  return null
}

/**
 * spawn() for package-manager style tools (pnpm, firebase, npx …) on every OS.
 * On Windows those are `.cmd` shims, which Node refuses to start without a shell
 * (ENOENT / EINVAL). We prefer starting the tool's JS entry with node; otherwise
 * on Windows we go through cmd.exe with every argument quoted.
 */
export function spawnTool(command, args = [], options = {}) {
  const resolved = resolveTool(command)
  if (resolved) return spawn(resolved.command, [...resolved.prefix, ...args], options)
  if (!isWindows) return spawn(command, args, options)
  const line = [command, ...args].map(quoteForCmd).join(' ')
  return spawn(line, [], { ...options, shell: true, windowsVerbatimArguments: true })
}

/**
 * Kill a child and everything it started. POSIX: signal the process group
 * (the child must be spawned with detached: true). Windows: taskkill /T /F.
 */
export function killTree(child, signal = 'SIGTERM') {
  if (!child?.pid) return
  if (isWindows) {
    spawnSync(taskkillExe, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // Already exited.
    }
  }
}
