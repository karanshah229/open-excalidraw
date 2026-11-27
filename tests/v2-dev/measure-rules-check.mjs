// Read-only: compares the rules RELEASED on dev with the local rule files (prints only names,
// match flags and the first differing line; deployed copies go to the OS temp folder).
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { devAdmin, DEV_PROJECT, repoRoot } from './dev-env.mjs'
const { app } = devAdmin()
const { access_token } = await app.options.credential.getAccessToken()
const get = (path) =>
  fetch(`https://firebaserules.googleapis.com/v1/${path}`, {
    headers: { authorization: `Bearer ${access_token}`, 'x-goog-user-project': DEV_PROJECT },
  }).then(async (r) => (r.ok ? r.json() : Promise.reject(new Error(`${r.status} ${(await r.text()).slice(0, 200)}`))))
const { releases = [] } = await get(`projects/${DEV_PROJECT}/releases`)
for (const release of releases) {
  const ruleset = await get(release.rulesetName)
  for (const file of ruleset.source.files) {
    const localPath = join(repoRoot, file.name)
    const local = fs.existsSync(localPath) ? fs.readFileSync(localPath, 'utf8').replace(/\r\n/g, '\n') : null
    const deployed = file.content.replace(/\r\n/g, '\n')
    const a = deployed.split('\n')
    const b = local?.split('\n') ?? []
    const i = a.findIndex((line, n) => line !== b[n])
    console.log(
      release.name.split('/').slice(3).join('/'),
      release.updateTime,
      file.name,
      local === deployed ? 'SAME' : `DIFF at line ${i + 1}`,
    )
    const out = join(os.tmpdir(), `measure-deployed-${file.name}`)
    fs.writeFileSync(out, deployed)
  }
}
process.exit(0)
