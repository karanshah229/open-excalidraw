// `--ref <commit>`: measure a committed tree instead of the working tree.
// The tree is extracted with `git archive` (no checkout, the repo is untouched) and
// wired to the working tree's installed node_modules through directory junctions.
// Workspace packages (@agentic-whiteboard/*) are re-pointed at the snapshot's own copies
// so the measured app bundles the snapshot's storage package, not the working tree's.
import fs from 'node:fs/promises'
import { existsSync, realpathSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { ROOT, WORK_DIR } from './paths.mjs'
import { run } from './proc.mjs'

const LINK = process.platform === 'win32' ? 'junction' : 'dir'
export const PACKAGES = ['apps/whiteboard', 'functions', 'packages/storage', 'packages/mcp']
const WORKSPACE_LINKS = { '@agentic-whiteboard/storage': 'packages/storage', '@agentic-whiteboard/mcp': 'packages/mcp' }

/** Mirror one node_modules folder as real dirs of junctions, overriding workspace links. */
export async function mirrorNodeModules(from, to, snapshot) {
  await fs.mkdir(to, { recursive: true })
  for (const entry of readdirSync(from)) {
    if (entry === '.vite' || entry === '.vite-temp' || entry === '.bin') continue
    const source = resolve(from, entry)
    if (entry.startsWith('@')) {
      await fs.mkdir(resolve(to, entry), { recursive: true })
      for (const inner of readdirSync(source)) {
        const name = `${entry}/${inner}`
        const target = WORKSPACE_LINKS[name]
          ? resolve(snapshot, WORKSPACE_LINKS[name])
          : realpathSync(resolve(source, inner))
        await fs.symlink(target, resolve(to, entry, inner), LINK)
      }
    } else await fs.symlink(realpathSync(source), resolve(to, entry), LINK)
  }
}

export async function prepareSnapshot(ref) {
  const { stdout } = await run('git', ['rev-parse', '--short', ref], { shell: false })
  const sha = stdout.trim()
  const dir = resolve(WORK_DIR, `snapshot-${sha}`)
  const envFile = () =>
    fs.cp(resolve(ROOT, 'apps/whiteboard/.env.measure'), resolve(dir, 'apps/whiteboard/.env.measure'))
  if (existsSync(resolve(dir, '.measure-ready'))) {
    await envFile()
    return { dir, sha }
  }
  await fs.rm(dir, { recursive: true, force: true })
  await fs.mkdir(dir, { recursive: true })
  const tar = resolve(WORK_DIR, `snapshot-${sha}.tar`)
  await run('git', ['archive', '--format=tar', '-o', tar, sha], { shell: false })
  // Windows: use the system bsdtar; Git's GNU tar would read "D:" as a remote host.
  const tarExe =
    process.platform === 'win32' ? resolve(process.env.SystemRoot || 'C:/Windows', 'System32/tar.exe') : 'tar'
  // Skip .claude/: it holds git symlinks (agent skills) that bsdtar cannot create on Windows.
  await run(tarExe, ['-xf', tar, '-C', dir, '--exclude', '.claude'], { shell: false })
  await fs.rm(tar, { force: true })
  await fs.symlink(resolve(ROOT, 'node_modules'), resolve(dir, 'node_modules'), LINK)
  for (const pkg of PACKAGES) {
    const real = resolve(ROOT, pkg, 'node_modules')
    if (existsSync(real)) await mirrorNodeModules(real, resolve(dir, pkg, 'node_modules'), dir)
  }
  // The measure-mode env file is harness configuration (and git-ignored), so always copy it.
  await envFile()
  await fs.writeFile(resolve(dir, '.measure-ready'), sha)
  return { dir, sha }
}
