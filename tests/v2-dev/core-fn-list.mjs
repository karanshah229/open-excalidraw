// Read-only: names, regions and states of deployed v2 Cloud Functions on dev.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { repoRoot } from './dev-env.mjs'
const req = createRequire(join(repoRoot, 'functions', 'package.json'))
const { GoogleAuth } = createRequire(req.resolve('firebase-admin'))('google-auth-library')
const client = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getClient()
const r = await client.request({ url: 'https://cloudfunctions.googleapis.com/v2/projects/open-excalidraw-dev-2/locations/-/functions?pageSize=200' })
for (const f of r.data.functions ?? []) {
  const name = f.name.split('/').pop()
  if (/checkpoint|cleanupv2|migrateboard|revoke|mirrorboard/i.test(name)) console.log(name, f.name.split('/')[3], f.state, f.updateTime)
}
process.exit(0)
