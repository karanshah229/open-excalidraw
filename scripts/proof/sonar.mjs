#!/usr/bin/env node
// SonarQube Community Build, run locally, for the old-vs-new code-quality comparison.
//
//   node scripts/proof/sonar.mjs start                 start the server (127.0.0.1:9600) and wait for UP
//   node scripts/proof/sonar.mjs scan --label old --ref aa5fa0b
//   node scripts/proof/sonar.mjs scan --label new [--ref <commit>]   (no --ref: copy of the working tree)
//   node scripts/proof/sonar.mjs export --label old    Web API -> docs/rework/metrics/proof-sonar-<label>-<date>.json
//   node scripts/proof/sonar.mjs stop
//
// Every scan analyses three projects with the built-in "Sonar way" profile, identical settings
// and the scopes in scripts/proof/scopes.mjs: proof-<label>-whole, proof-<label>-core and
// proof-<label>-tests. The tree is a `git archive` snapshot (or a copy of the working tree's
// tracked + untracked, non-ignored files) with node_modules linked by junctions, so type-aware
// rules see the same dependencies for both refs. The repository is never checked out.
//
// Server: the official zip (see setup-tools.mjs), Java from SONAR_JAVA_HOME, else Android
// Studio's JBR. Admin password and analysis token are generated locally and kept in
// .system_generated/proof-tools/sonar-auth.json; they are never printed.
import fs from 'node:fs/promises'
import { existsSync, readFileSync, openSync, statSync, writeFileSync } from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { resolve, dirname } from 'node:path'
import { run, sleep } from '../measure/lib/proc.mjs'
import { prepareSnapshot, mirrorNodeModules, PACKAGES } from '../measure/lib/snapshot.mjs'
import { parseArgs, today, writeProofJson, PROOF_WORK, ROOT } from './lib/common.mjs'
import { TOOLS_DIR, SONAR_HOME, SCANNER_HOME, VERSIONS } from './lib/tools.mjs'
import {
  SOURCE_ROOTS,
  LANG_INCLUSIONS,
  PROD_EXCLUSIONS,
  CORE_PATTERNS,
  TEST_ROOTS,
  TEST_EXCLUSIONS,
} from './scopes.mjs'

const [command, ...rest] = process.argv.slice(2)
const args = parseArgs(rest, { label: '', ref: '', projects: 'whole,core,tests', port: 9600, profile: 'extended' })
// Built-in TypeScript/JavaScript quality profiles of this SonarQube build. "Sonar way core" is the
// server default (bugs and vulnerabilities focus, no cognitive-complexity rule); "Sonar way
// extended" is the closest to the classic "Sonar way" and includes S3776 (cognitive complexity).
const PROFILES = { core: 'Sonar way core', extended: 'Sonar way extended', comprehensive: 'Sonar way comprehensive' }
const SUFFIX = { core: '', extended: '-ext', comprehensive: '-full' }
if (!PROFILES[args.profile]) throw new Error('--profile must be core, extended or comprehensive')
const HOST = `http://127.0.0.1:${args.port}`
const AUTH_FILE = resolve(TOOLS_DIR, 'sonar-auth.json')
const PID_FILE = resolve(TOOLS_DIR, 'sonar.pid')
const JAVA_HOME = process.env.SONAR_JAVA_HOME || 'C:/Program Files/Android/Android Studio/jbr'
const log = (...m) => console.log(...m)
const UNIX_TMP = resolve(TOOLS_DIR, 'tmp-sonar').split('\\').join('/')

// ---------------------------------------------------------------------------------------------
// Web API

const auth = () => (existsSync(AUTH_FILE) ? JSON.parse(readFileSync(AUTH_FILE, 'utf8')) : null)

async function api(path, { method = 'GET', form, basic, token } = {}) {
  const headers = {}
  const a = auth()
  if (basic) headers.Authorization = `Basic ${Buffer.from(`${basic.user}:${basic.password}`).toString('base64')}`
  else if (token ?? a?.token) headers.Authorization = `Bearer ${token ?? a.token}`
  let body
  if (form) {
    body = new URLSearchParams(form)
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
  }
  const response = await fetch(`${HOST}${path}`, { method, headers, body })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path.split('?')[0]}: HTTP ${response.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : {}
}

const status = () =>
  fetch(`${HOST}/api/system/status`)
    .then((r) => r.json())
    .then((j) => j.status)
    .catch(() => null)

// ---------------------------------------------------------------------------------------------
// Server lifecycle

async function configure() {
  const conf = resolve(SONAR_HOME, 'conf/sonar.properties')
  const text = await fs.readFile(conf, 'utf8')
  const marker = '# --- proof settings ---'
  // Rewrite our block on every start (idempotent).
  const base = text.includes(marker) ? text.slice(0, text.indexOf(marker)).trimEnd() + '\n' : text
  await fs.writeFile(
    conf,
    base +
      [
        '',
        marker,
        'sonar.web.host=127.0.0.1',
        `sonar.web.port=${args.port}`,
        `sonar.search.port=${args.port + 1}`,
        `sonar.embeddedDatabase.port=${args.port + 2}`,
        'sonar.telemetry.enable=false',
        'sonar.updatecenter.activate=false',
        // Newer JDKs on Windows open NIO selectors over AF_UNIX sockets in TEMP; under the user
        // profile's TEMP that fails ("Unable to establish loopback connection"). Same fix as the
        // measure harness: a temp folder on the repo drive, for every SonarQube JVM.
        `sonar.search.javaAdditionalOpts=-Djdk.net.unixdomain.tmpdir=${UNIX_TMP}`,
        `sonar.web.javaAdditionalOpts=-Djdk.net.unixdomain.tmpdir=${UNIX_TMP}`,
        `sonar.ce.javaAdditionalOpts=-Djdk.net.unixdomain.tmpdir=${UNIX_TMP}`,
        '',
      ].join('\n'),
  )
}

async function start() {
  if ((await status()) === 'UP') return log(`[sonar] already UP at ${HOST}`)
  if (!existsSync(SONAR_HOME)) throw new Error('SonarQube is not installed; run node scripts/proof/setup-tools.mjs')
  await configure()
  const java = resolve(JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  const jar = (await fs.readdir(resolve(SONAR_HOME, 'lib'))).find((f) => /^sonar-application-.*\.jar$/.test(f))
  const env = { ...process.env, JAVA_HOME, PATH: `${dirname(java)};${process.env.PATH || process.env.Path}` }
  delete env.Path
  delete env.JAVA_TOOL_OPTIONS
  await fs.mkdir(UNIX_TMP, { recursive: true })
  Object.assign(env, { TEMP: UNIX_TMP, TMP: UNIX_TMP })
  const out = openSync(resolve(SONAR_HOME, 'logs', 'proof-console.log'), 'a')
  const child = spawn(
    java,
    [
      '-Djava.awt.headless=true',
      '--add-exports=java.base/jdk.internal.ref=ALL-UNNAMED',
      '--add-opens=java.base/java.lang=ALL-UNNAMED',
      '--add-opens=java.base/sun.nio.ch=ALL-UNNAMED',
      '--add-opens=java.management/sun.management=ALL-UNNAMED',
      '--add-opens=jdk.management/com.sun.management.internal=ALL-UNNAMED',
      '-cp',
      resolve(SONAR_HOME, 'lib', jar),
      'org.sonar.application.App',
    ],
    { cwd: SONAR_HOME, env, detached: true, stdio: ['ignore', out, out], windowsHide: true },
  )
  child.unref()
  writeFileSync(PID_FILE, String(child.pid))
  log(`[sonar] starting (pid ${child.pid}, Java ${JAVA_HOME}); logs in ${resolve(SONAR_HOME, 'logs')}`)
  const until = Date.now() + 10 * 60_000
  let last
  while (Date.now() < until) {
    const s = await status()
    if (s !== last) log(`[sonar] status ${s}`)
    last = s
    if (s === 'UP') break
    if (child.exitCode !== null) throw new Error(`SonarQube exited with ${child.exitCode}; see logs`)
    await sleep(3000)
  }
  if (last !== 'UP') throw new Error('SonarQube did not come UP in 10 minutes')
  await ensureAuth()
}

async function ensureAuth() {
  if (auth()?.token) {
    try {
      await api('/api/authentication/validate')
      const v = await api('/api/authentication/validate')
      if (v.valid) return
    } catch {
      /* fall through */
    }
  }
  const password = `Proof-${randomBytes(18).toString('base64url')}!9`
  const existing = auth()
  const current = existing?.password ?? 'admin'
  if (current === 'admin')
    await api('/api/users/change_password', {
      method: 'POST',
      form: { login: 'admin', previousPassword: 'admin', password },
      basic: { user: 'admin', password: 'admin' },
    })
  const pw = current === 'admin' ? password : current
  const name = `proof-${Date.now()}`
  const t = await api('/api/user_tokens/generate', {
    method: 'POST',
    form: { name },
    basic: { user: 'admin', password: pw },
  })
  await fs.writeFile(AUTH_FILE, JSON.stringify({ password: pw, token: t.token }))
  log('[sonar] admin password changed and analysis token stored (not printed)')
}

async function stop() {
  if (!existsSync(PID_FILE)) return log('[sonar] no pid file')
  const pid = readFileSync(PID_FILE, 'utf8').trim()
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', pid], { stdio: 'ignore' })
    else process.kill(-Number(pid), 'SIGTERM')
    log(`[sonar] stopped pid ${pid}`)
  } catch {
    log(`[sonar] pid ${pid} was not running`)
  }
  await fs.rm(PID_FILE, { force: true })
}

// ---------------------------------------------------------------------------------------------
// Tree to analyse

async function prepareTree(ref) {
  if (ref) {
    const snap = await prepareSnapshot(ref)
    return { dir: snap.dir, sha: snap.sha, source: `git snapshot ${snap.sha}` }
  }
  // Working tree: copy tracked + untracked, non-ignored files.
  const sha = (await run('git', ['rev-parse', '--short', 'HEAD'], { shell: false })).stdout.trim()
  const dir = resolve(PROOF_WORK, `worktree-${Date.now()}`)
  const files = (await run('git', ['ls-files', '-co', '--exclude-standard', '-z'], { shell: false })).stdout
    .split('\0')
    .filter(Boolean)
    // Agent worktrees (.claude/) and scratch output are untracked nested trees, not source.
    .filter((f) => !/^(\.claude|\.system_generated)\//.test(f))
  for (const f of files) {
    // Deleted but still indexed, or a nested repository listed as a directory.
    if (!existsSync(resolve(ROOT, f)) || !statSync(resolve(ROOT, f)).isFile()) continue
    await fs.mkdir(dirname(resolve(dir, f)), { recursive: true })
    await fs.copyFile(resolve(ROOT, f), resolve(dir, f))
  }
  const LINK = process.platform === 'win32' ? 'junction' : 'dir'
  await fs.symlink(resolve(ROOT, 'node_modules'), resolve(dir, 'node_modules'), LINK)
  for (const pkg of PACKAGES) {
    const real = resolve(ROOT, pkg, 'node_modules')
    if (existsSync(real)) await mirrorNodeModules(real, resolve(dir, pkg, 'node_modules'), dir)
  }
  return { dir, sha, source: `working tree copy (HEAD ${sha} + uncommitted changes)`, temporary: true }
}

function projectSettings(scope, tree) {
  const existing = (roots) => roots.filter((r) => existsSync(resolve(tree.dir, r)))
  const common = {
    'sonar.sourceEncoding': 'UTF-8',
    'sonar.scm.disabled': 'true',
    'sonar.javascript.node.maxspace': '8192',
    'sonar.scanner.skipJreProvisioning': 'true',
    'sonar.projectVersion': tree.sha,
  }
  if (scope === 'tests')
    return {
      ...common,
      'sonar.sources': existing(TEST_ROOTS).join(','),
      'sonar.inclusions': LANG_INCLUSIONS.join(','),
      'sonar.exclusions': TEST_EXCLUSIONS.join(','),
    }
  return {
    ...common,
    'sonar.sources': existing(SOURCE_ROOTS).join(','),
    'sonar.inclusions': (scope === 'core' ? CORE_PATTERNS : LANG_INCLUSIONS).join(','),
    'sonar.exclusions': PROD_EXCLUSIONS.join(','),
  }
}

async function waitForTask(taskId) {
  for (;;) {
    const { task } = await api(`/api/ce/task?id=${taskId}`)
    if (task.status === 'SUCCESS') return task
    if (['FAILED', 'CANCELED'].includes(task.status))
      throw new Error(`analysis task ${task.status}: ${task.errorMessage}`)
    await sleep(3000)
  }
}

/** Create the project if needed and pin its TS/JS quality profile (same profile for every ref). */
async function assignProfile(key, name) {
  await api('/api/projects/create', { method: 'POST', form: { project: key, name } }).catch((e) => {
    if (!/already exists|key already exists|400/.test(e.message)) throw e
  })
  for (const language of ['ts', 'js'])
    await api('/api/qualityprofiles/add_project', {
      method: 'POST',
      form: { project: key, language, qualityProfile: PROFILES[args.profile] },
    })
}

async function scan() {
  if (!args.label) throw new Error('--label is required')
  if ((await status()) !== 'UP') throw new Error('SonarQube is not UP; run: node scripts/proof/sonar.mjs start')
  await ensureAuth()
  const tree = await prepareTree(args.ref || null)
  log(`[sonar] tree: ${tree.source} (${tree.dir})`)
  const results = {}
  try {
    for (const scope of args.projects.split(',')) {
      const key = `proof-${args.label}-${scope}${SUFFIX[args.profile]}`
      await assignProfile(key, `proof ${args.label} ${scope} (${PROFILES[args.profile]})`)
      const settings = {
        'sonar.projectKey': key,
        'sonar.projectName': `proof ${args.label} ${scope} (${PROFILES[args.profile]})`,
        'sonar.host.url': HOST,
        'sonar.projectBaseDir': tree.dir,
        'sonar.working.directory': resolve(PROOF_WORK, 'scannerwork', key),
        ...projectSettings(scope, tree),
      }
      const scannerArgs = Object.entries(settings).map(([k, v]) => `-D${k}=${v}`)
      const exe = resolve(SCANNER_HOME, 'bin', process.platform === 'win32' ? 'sonar-scanner.bat' : 'sonar-scanner')
      const env = { ...process.env, JAVA_HOME, SONAR_TOKEN: auth().token, TEMP: UNIX_TMP, TMP: UNIX_TMP }
      delete env.JAVA_TOOL_OPTIONS
      await fs.mkdir(UNIX_TMP, { recursive: true })
      log(`[sonar] scanning ${key}`)
      const t0 = Date.now()
      const logFile = resolve(PROOF_WORK, `scanner-${key}.log`)
      await fs.mkdir(PROOF_WORK, { recursive: true })
      const r = await run(exe, scannerArgs, { cwd: tree.dir, env, allowFail: true })
      await fs.writeFile(logFile, r.stdout + r.stderr)
      if (r.code !== 0) throw new Error(`scanner failed for ${key} (exit ${r.code}); see ${logFile}`)
      const report = readFileSync(resolve(settings['sonar.working.directory'], 'report-task.txt'), 'utf8')
      const taskId = /ceTaskId=(\S+)/.exec(report)[1]
      await waitForTask(taskId)
      results[key] = { scanMs: Date.now() - t0, log: logFile, profile: PROFILES[args.profile] }
      log(`[sonar] ${key} analysed in ${Math.round((Date.now() - t0) / 1000)} s`)
    }
  } finally {
    if (tree.temporary) await fs.rm(tree.dir, { recursive: true, force: true }).catch(() => {})
  }
  await fs.writeFile(
    resolve(PROOF_WORK, `sonar-scan-${args.label}-${args.profile}.json`),
    JSON.stringify({ label: args.label, ref: args.ref || null, ...tree, results }, null, 2),
  )
}

// ---------------------------------------------------------------------------------------------
// Export

const FILE_METRICS = [
  'ncloc',
  'functions',
  'complexity',
  'cognitive_complexity',
  'duplicated_lines',
  'duplicated_lines_density',
  'bugs',
  'vulnerabilities',
  'code_smells',
  'security_hotspots',
  'sqale_index',
]

async function allMetricKeys() {
  const { metrics } = await api('/api/metrics/search?ps=500')
  return metrics
    .filter((m) => !m.hidden && ['INT', 'FLOAT', 'PERCENT', 'RATING', 'WORK_DUR', 'MILLISEC'].includes(m.type))
    .map((m) => m.key)
}

async function projectMeasures(key, keys) {
  const out = {}
  for (let i = 0; i < keys.length; i += 40) {
    const { component } = await api(
      `/api/measures/component?component=${key}&metricKeys=${keys.slice(i, i + 40).join(',')}`,
    )
    for (const m of component.measures) out[m.metric] = m.value !== undefined ? Number(m.value) : m.value
  }
  return out
}

async function fileMeasures(key) {
  const files = []
  for (let p = 1; ; p++) {
    const r = await api(
      `/api/measures/component_tree?component=${key}&qualifiers=FIL&metricKeys=${FILE_METRICS.join(',')}&ps=500&p=${p}`,
    )
    for (const c of r.components)
      files.push({ path: c.path, ...Object.fromEntries(c.measures.map((m) => [m.metric, Number(m.value)])) })
    if (p * 500 >= r.paging.total) break
  }
  return files.sort((a, b) => (b.cognitive_complexity ?? 0) - (a.cognitive_complexity ?? 0))
}

async function issues(key) {
  const facets = 'types,severities,rules,impactSoftwareQualities,impactSeverities,cleanCodeAttributeCategories'
  const summary = await api(`/api/issues/search?components=${key}&resolved=false&ps=1&facets=${facets}`)
  const facetMap = Object.fromEntries(
    (summary.facets ?? []).map((f) => [f.property, Object.fromEntries(f.values.map((v) => [v.val, v.count]))]),
  )
  // Per-function cognitive complexity hot spots: rule S3776 (threshold 15 in Sonar way).
  const hot = []
  for (let p = 1; ; p++) {
    const r = await api(
      `/api/issues/search?components=${key}&resolved=false&rules=typescript:S3776,javascript:S3776&ps=500&p=${p}`,
    )
    for (const i of r.issues) {
      const m = /from (\d+) to the (\d+) allowed/.exec(i.message)
      hot.push({ file: i.component.split(':').slice(1).join(':'), line: i.line, cognitive: m ? Number(m[1]) : null })
    }
    if (p * 500 >= r.paging.total) break
  }
  hot.sort((a, b) => (b.cognitive ?? 0) - (a.cognitive ?? 0))
  // Highest-severity issues listed individually (few; useful for the report's caveats).
  const severe = await api(
    `/api/issues/search?components=${key}&resolved=false&impactSeverities=BLOCKER,HIGH&ps=100`,
  ).catch(() => api(`/api/issues/search?components=${key}&resolved=false&severities=BLOCKER,CRITICAL&ps=100`))
  // Every open issue with its place, when there are few (app scopes; the tests scope has hundreds).
  const total = summary.paging?.total ?? summary.total
  const all = total <= 100 ? await api(`/api/issues/search?components=${key}&resolved=false&ps=100`) : null
  return {
    ...(all && {
      listed: all.issues.map((i) => ({
        rule: i.rule,
        file: i.component.split(':').slice(1).join(':'),
        line: i.line,
        message: i.message.slice(0, 200),
      })),
    }),
    total: summary.paging?.total ?? summary.total,
    facets: facetMap,
    cognitiveHotspots: { count: hot.length, functions: hot.slice(0, 40) },
    highSeverity: severe.issues.map((i) => ({
      rule: i.rule,
      file: i.component.split(':').slice(1).join(':'),
      line: i.line,
      message: i.message.slice(0, 200),
      impacts: i.impacts,
      severity: i.severity,
    })),
  }
}

async function hotspots(key) {
  const list = []
  for (let p = 1; ; p++) {
    const r = await api(`/api/hotspots/search?project=${key}&ps=500&p=${p}`)
    list.push(...r.hotspots)
    if (p * 500 >= r.paging.total) break
  }
  const count = (field) => list.reduce((t, h) => ({ ...t, [h[field]]: (t[h[field]] ?? 0) + 1 }), {})
  return {
    total: list.length,
    byProbability: count('vulnerabilityProbability'),
    byCategory: count('securityCategory'),
    byStatus: count('status'),
    items: list.map((h) => ({
      file: h.component.split(':').slice(1).join(':'),
      line: h.line,
      category: h.securityCategory,
      probability: h.vulnerabilityProbability,
      rule: h.ruleKey,
      message: h.message.slice(0, 160),
    })),
  }
}

async function exportLabel() {
  if (!args.label) throw new Error('--label is required')
  const scanFiles = (await fs.readdir(PROOF_WORK)).filter(
    (f) =>
      f === `sonar-scan-${args.label}.json` ||
      ['core', 'extended', 'comprehensive'].some((p) => f === `sonar-scan-${args.label}-${p}.json`),
  )
  if (!scanFiles.length) throw new Error(`no scans recorded for ${args.label}`)
  const scans = await Promise.all(
    scanFiles.map(async (f) => JSON.parse(await fs.readFile(resolve(PROOF_WORK, f), 'utf8'))),
  )
  const scanInfo = { ...scans[0], results: Object.assign({}, ...scans.map((x) => x.results)) }
  if (new Set(scans.map((x) => x.sha)).size > 1) throw new Error(`scans of ${args.label} cover different commits`)
  const keys = await allMetricKeys()
  const version = await fetch(`${HOST}/api/server/version`).then((r) => r.text())
  const out = {
    kind: 'proof-sonar',
    label: args.label,
    date: today(),
    source: scanInfo.source,
    sha: scanInfo.sha,
    ref: scanInfo.ref,
    sonarqube: { edition: 'Community Build', version, scanner: VERSIONS.sonarScanner },
    scopes: {
      sourceRoots: SOURCE_ROOTS,
      langInclusions: LANG_INCLUSIONS,
      prodExclusions: PROD_EXCLUSIONS,
      corePatterns: CORE_PATTERNS,
      testRoots: TEST_ROOTS,
      testExclusions: TEST_EXCLUSIONS,
    },
    projects: {},
  }
  for (const key of Object.keys(scanInfo.results)) {
    const profiles = await api(`/api/qualityprofiles/search?project=${key}`)
    const gate = await api(`/api/qualitygates/project_status?projectKey=${key}`).catch(() => null)
    out.projects[key] = {
      scope: ['whole', 'core', 'tests'].find((x) => key.includes(`-${x}`)),
      profileRequested: scanInfo.results[key].profile ?? 'Sonar way core (server default)',
      qualityProfiles: profiles.profiles.map((p) => ({
        language: p.language,
        name: p.name,
        activeRules: p.activeRuleCount,
      })),
      qualityGate: gate?.projectStatus?.status ?? null,
      measures: await projectMeasures(key, keys),
      issues: await issues(key),
      hotspots: await hotspots(key),
      files: await fileMeasures(key),
    }
  }
  const file = await writeProofJson(`proof-sonar-${args.label}-${out.date}.json`, out)
  log(`[sonar] wrote ${file}`)
}

if (command === 'start') await start()
else if (command === 'stop') await stop()
else if (command === 'scan') await scan()
else if (command === 'export') await exportLabel()
else throw new Error('usage: sonar.mjs start|scan|export|stop [--label x] [--ref y]')
process.exit(0)
