/**
 * The v2 emulator suites run against the REAL repository rules (firestore.rules, storage.rules,
 * database.rules.json), which contain both the legacy and the v2 rules since the integration.
 * Copies them (and a short emulator TMP directory helper) for runners that work in a temp dir.
 *
 *   node tests/v2-backend/rules-files.mjs <outDir>
 */
import { copyFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
export const RULES_FILES = ['firestore.rules', 'storage.rules', 'database.rules.json']

export async function copyRepositoryRules(outDir) {
  await mkdir(outDir, { recursive: true })
  for (const name of RULES_FILES) await copyFile(join(repoRoot, name), join(outDir, name))
  return outDir
}

/**
 * Per-runner TMP/TEMP for the Java emulators: short (Windows AF_UNIX path limit) and NOT shared
 * between concurrently running emulators (the Storage emulator keeps blobs under TMP and deletes
 * other instances' blobs). OE_EMULATOR_TMP overrides it.
 */
export async function emulatorTmpDir(name) {
  const dir = process.env.OE_EMULATOR_TMP ?? join(repoRoot, '.system_generated', `tmp-${name}`)
  await mkdir(dir, { recursive: true })
  return dir
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outDir = process.argv[2]
  if (!outDir) {
    console.error('usage: node tests/v2-backend/rules-files.mjs <outDir>')
    process.exit(2)
  }
  await copyRepositoryRules(resolve(outDir))
  console.log(`repository rules copied to ${resolve(outDir)}`)
}
