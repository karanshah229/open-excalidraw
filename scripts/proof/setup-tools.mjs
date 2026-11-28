#!/usr/bin/env node
// Installs the proof tooling into .system_generated/proof-tools/ (git-ignored), from
// official sources only, and verifies every download against the publisher's SHA-256:
//   - lighthouse + web-vitals from the npm registry (own package.json; the workspace
//     lockfile is not touched)
//   - SonarQube Community Build zip and SonarScanner CLI zip from binaries.sonarsource.com
// Usage: node scripts/proof/setup-tools.mjs [--skip-sonar] [--skip-node]
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { run } from '../measure/lib/proc.mjs'
import { parseArgs } from './lib/common.mjs'
import { TOOLS_DIR, NODE_TOOLS, VERSIONS, SONAR_HOME, SCANNER_HOME } from './lib/tools.mjs'

const args = parseArgs(process.argv.slice(2), { skipSonar: false, skipNode: false })
const BASE = 'https://binaries.sonarsource.com/Distribution'
const DOWNLOADS = [
  { url: `${BASE}/sonarqube/sonarqube-${VERSIONS.sonarqube}.zip`, into: 'sq', home: SONAR_HOME },
  { url: `${BASE}/sonar-scanner-cli/sonar-scanner-cli-${VERSIONS.sonarScanner}.zip`, into: 'sc', home: SCANNER_HOME },
]

const sha256 = (file) =>
  new Promise((done, fail) => {
    const hash = createHash('sha256')
    createReadStream(file)
      .on('data', (d) => hash.update(d))
      .on('end', () => done(hash.digest('hex')))
      .on('error', fail)
  })

async function download(url, file) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  await fs.writeFile(file, Buffer.from(await response.arrayBuffer()))
}

await fs.mkdir(TOOLS_DIR, { recursive: true })
if (!args.skipNode) {
  await fs.mkdir(NODE_TOOLS, { recursive: true })
  const pkg = resolve(NODE_TOOLS, 'package.json')
  if (!existsSync(pkg)) await fs.writeFile(pkg, JSON.stringify({ name: 'proof-tools', private: true }, null, 2))
  console.log(`[setup] npm install lighthouse@${VERSIONS.lighthouse} web-vitals@${VERSIONS.webVitals}`)
  await run(
    'npm',
    ['install', '--no-audit', '--no-fund', `lighthouse@${VERSIONS.lighthouse}`, `web-vitals@${VERSIONS.webVitals}`],
    { cwd: NODE_TOOLS },
  )
}
if (!args.skipSonar) {
  const dl = resolve(TOOLS_DIR, 'dl')
  await fs.mkdir(dl, { recursive: true })
  for (const { url, into, home } of DOWNLOADS) {
    if (existsSync(home)) {
      console.log(`[setup] ${home} exists`)
      continue
    }
    const file = resolve(dl, url.split('/').pop())
    if (!existsSync(file)) {
      console.log(`[setup] downloading ${url}`)
      await download(url, file)
    }
    const expected = (await (await fetch(`${url}.sha256`)).text()).trim().split(/\s+/)[0]
    const actual = await sha256(file)
    if (expected !== actual) throw new Error(`${file}: SHA-256 ${actual} does not match published ${expected}`)
    const { size } = await fs.stat(file)
    console.log(`[setup] ${file.split(/[\\/]/).pop()} ${(size / 2 ** 20).toFixed(1)} MiB, SHA-256 verified`)
    await fs.mkdir(resolve(TOOLS_DIR, into), { recursive: true })
    const tarExe =
      process.platform === 'win32' ? resolve(process.env.SystemRoot || 'C:/Windows', 'System32/tar.exe') : 'tar'
    await run(tarExe, ['-xf', file, '-C', resolve(TOOLS_DIR, into)], { shell: false })
  }
}
console.log('[setup] done')
