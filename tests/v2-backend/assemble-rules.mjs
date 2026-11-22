/**
 * Builds complete rules files for the v2 emulator tests: the CURRENT repository rules with the
 * v2 fragments from docs/rework/v2-rules/ added. Never edits the repository rules.
 *
 *   node tests/v2-backend/assemble-rules.mjs <outDir>
 * writes <outDir>/firestore.rules, <outDir>/storage.rules and <outDir>/database.rules.json.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const fragments = join(repoRoot, 'docs', 'rework', 'v2-rules')

/** Insert `fragment` before the last two closing braces (`service { match { ... } }`). */
export function insertBeforeClosingBraces(base, fragment, label) {
  let text = base.trimEnd()
  for (let i = 0; i < 2; i++) {
    if (!text.endsWith('}')) throw new Error(`${label}: expected the file to end with two closing braces`)
    text = text.slice(0, text.lastIndexOf('}')).trimEnd()
  }
  return `${text}\n\n${fragment.trimEnd()}\n  }\n}\n`
}

export function mergeDatabaseRules(base, fragment) {
  const { read, edit } = fragment.access
  const substitute = (value) => {
    if (typeof value === 'string') return value.replaceAll('{{READ}}', `(${read})`).replaceAll('{{EDIT}}', `(${edit})`)
    if (value && typeof value === 'object') {
      const out = {}
      for (const [key, child] of Object.entries(value)) if (key !== '//') out[key] = substitute(child)
      return out
    }
    return value
  }
  const rules = substitute(fragment.rules)
  for (const key of Object.keys(rules))
    if (key in base.rules) throw new Error(`database.v2.json: base rules already define /${key}`)
  return { ...base, rules: { ...base.rules, ...rules } }
}

export async function assembleRules(outDir) {
  await mkdir(outDir, { recursive: true })
  const read = (path) => readFile(path, 'utf8')
  const firestore = insertBeforeClosingBraces(
    await read(join(repoRoot, 'firestore.rules')),
    await read(join(fragments, 'firestore.v2.rules')),
    'firestore.rules',
  )
  const storage = insertBeforeClosingBraces(
    await read(join(repoRoot, 'storage.rules')),
    await read(join(fragments, 'storage.v2.rules')),
    'storage.rules',
  )
  const database = mergeDatabaseRules(
    JSON.parse(await read(join(repoRoot, 'database.rules.json'))),
    JSON.parse(await read(join(fragments, 'database.v2.json'))),
  )
  await writeFile(join(outDir, 'firestore.rules'), firestore)
  await writeFile(join(outDir, 'storage.rules'), storage)
  await writeFile(join(outDir, 'database.rules.json'), `${JSON.stringify(database, null, 2)}\n`)
  return outDir
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outDir = process.argv[2]
  if (!outDir) {
    console.error('usage: node tests/v2-backend/assemble-rules.mjs <outDir>')
    process.exit(2)
  }
  await assembleRules(resolve(outDir))
  console.log(`v2 rules assembled in ${resolve(outDir)}`)
}
