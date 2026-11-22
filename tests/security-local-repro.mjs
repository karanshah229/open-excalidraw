// Local workspace isolation probe (audit finding: shared IndexedDB across accounts).
// Runs against an isolated Vite server on 15173 with Firebase disabled (started by
// tests/run-security-probes.mjs) and exercises the real IndexedDB stores, not mocks.
// REPRODUCED means the leak is present; each check has an expected verdict and a different
// outcome fails the run (CHANGED).
import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'
import { chromePath } from './helpers/platform.mjs'

const base = process.env.SECURITY_LOCAL_BASE ?? 'http://127.0.0.1:15173'
const browser = await puppeteer.launch({ executablePath: chromePath(), headless: true })
let changed = 0
const report = (name, reproduced, expected, evidence) => {
  const verdict = reproduced ? 'REPRODUCED' : 'FIXED'
  if (verdict !== expected) changed++
  console.log(`${verdict !== expected ? `CHANGED (expected ${expected}) ` : ''}${verdict}: ${name} ${JSON.stringify(evidence)}`)
}
try {
  const page = await browser.newPage()
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
  const result = await page.evaluate(async () => {
    const { isFirebaseConfigured } = await import('/src/lib/firebase.ts')
    if (isFirebaseConfigured) throw new Error('Refusing test: Firebase must be disabled for this fixture.')
    const { workspaceApi, workspaceStore } = await import('/src/features/workspace/workspace-api.ts')
    await workspaceApi.activateCloudWorkspace('account-A')
    const project = await workspaceApi.createProject('A private project')
    const board = await workspaceApi.createBoard(project.id, 'A secret board')
    await workspaceStore.saveBoard({ ...board, scene: { elements: [{ id: 'secret', type: 'rectangle', x: 1, y: 1, width: 20, height: 20, version: 1, versionNonce: 1 }], appState: {} } })
    await workspaceApi.deleteBoard(board.id)
    const deleted = await workspaceApi.loadBoard(board.id)
    const another = await workspaceApi.createBoard(project.id, 'A retained private board')
    workspaceApi.deactivateCloudWorkspace()
    const afterLogout = await workspaceApi.loadBoard(another.id)
    const afterLogoutProject = afterLogout
      ? (await workspaceStore.listProjects(true)).find((entry) => entry.id === afterLogout.projectId)
      : null
    await workspaceApi.activateCloudWorkspace('account-B')
    const bWorkspace = await workspaceApi.listWorkspace()
    workspaceApi.deactivateCloudWorkspace()
    await workspaceApi.activateCloudWorkspace('account-A')
    const aStillSees = (await workspaceApi.listWorkspace()).boards.some((b) => b.id === another.id)
    workspaceApi.deactivateCloudWorkspace()
    return {
      aStillSees,
      deleted,
      afterLogoutOwner: afterLogoutProject?.ownerId ?? null,
      bSeesA: bWorkspace.boards.some((b) => b.id === another.id),
      boardId: another.id,
    }
  })
  assert.equal(result.deleted, null, 'A deleted board is gone from the local workspace')
  assert.equal(result.aStillSees, true, 'Control: account A still lists its retained board')
  report('logout keeps account A boards readable from the local workspace', result.afterLogoutOwner === 'account-A', 'FIXED', { afterLogoutOwner: result.afterLogoutOwner })
  report('activating account B lists account A private boards from the shared IndexedDB', result.bSeesA, 'FIXED', { bSeesA: result.bSeesA })
  await page.goto(`${base}/boards/${result.boardId}`, { waitUntil: 'networkidle0' })
  const opened = await page.waitForSelector('.excalidraw', { timeout: 20000 }).then(() => true, () => false)
  report('a cached private board opens with no signed-in user (local fallback)', opened, 'FIXED', { opened })
} finally {
  await browser.close()
}
if (changed) process.exitCode = 1
