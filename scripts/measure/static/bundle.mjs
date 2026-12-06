// Production bundle sizes per chunk (raw and gzip), the initial-load set, and the
// number of third-party packages that end up in the bundle.
import fs from 'node:fs'
import { resolve, basename } from 'node:path'
import { gzipSync } from 'node:zlib'
import { WORK_DIR } from '../lib/paths.mjs'
import { buildApp } from '../lib/vite-build.mjs'

/** Strip Vite's content hash: board-editor-Dd-iq6eg.js -> board-editor.js */
const chunkName = (file) => basename(file).replace(/-[A-Za-z0-9_-]{8}(\.[a-z0-9]+)$/, '$1')

/** Package name from a module id inside node_modules (handles pnpm's .pnpm layout and scopes). */
function packageOf(id) {
  const parts = id.replace(/\\/g, '/').split('/node_modules/')
  if (parts.length < 2) return null
  const tail = parts.at(-1).split('/')
  return tail[0].startsWith('@') ? `${tail[0]}/${tail[1]}` : tail[0]
}

export async function measureBundle() {
  const outDir = resolve(WORK_DIR, 'bundle')
  const started = Date.now()
  const outputs = await buildApp({ outDir, testHooks: false })
  const buildMs = Date.now() - started

  const packages = new Set()
  for (const output of outputs)
    for (const item of output.output ?? [])
      for (const id of Object.keys(item.modules ?? {})) {
        const pkg = packageOf(id)
        if (pkg) packages.add(pkg)
      }

  const assetsDir = resolve(outDir, 'assets')
  const chunks = fs
    .readdirSync(assetsDir)
    .filter((f) => /\.(js|css)$/.test(f))
    .map((f) => {
      const buf = fs.readFileSync(resolve(assetsDir, f))
      return {
        file: f,
        name: chunkName(f),
        type: f.endsWith('.css') ? 'css' : 'js',
        bytes: buf.length,
        gzip: gzipSync(buf).length,
      }
    })
    .sort((a, b) => b.gzip - a.gzip)

  // Initial load = assets index.html loads up front (entry script, modulepreload links, CSS). Files
  // named only inside an inline script (the editor chunk hints: idle prefetch on most pages, a
  // low-priority modulepreload on board URLs) are reported apart as `hinted`.
  const html = fs.readFileSync(resolve(outDir, 'index.html'), 'utf8')
  const assetRefs = (text) => new Set([...text.matchAll(/assets\/([^"']+\.(?:js|css))/g)].map((m) => m[1]))
  const initialFiles = assetRefs(html.replace(/<script>[\s\S]*?<\/script>/g, ''))
  const hintedFiles = new Set([...assetRefs(html)].filter((file) => !initialFiles.has(file)))
  const initial = chunks.filter((c) => initialFiles.has(c.file))
  const hinted = chunks.filter((c) => hintedFiles.has(c.file))
  const sum = (list, key) => list.reduce((t, c) => t + c[key], 0)
  const otherAssets = fs.readdirSync(assetsDir).filter((f) => !/\.(js|css)$/.test(f))

  return {
    buildMs,
    totals: {
      js: {
        files: chunks.filter((c) => c.type === 'js').length,
        bytes: sum(
          chunks.filter((c) => c.type === 'js'),
          'bytes',
        ),
        gzip: sum(
          chunks.filter((c) => c.type === 'js'),
          'gzip',
        ),
      },
      css: {
        files: chunks.filter((c) => c.type === 'css').length,
        bytes: sum(
          chunks.filter((c) => c.type === 'css'),
          'bytes',
        ),
        gzip: sum(
          chunks.filter((c) => c.type === 'css'),
          'gzip',
        ),
      },
      initialLoad: { files: initial.length, bytes: sum(initial, 'bytes'), gzip: sum(initial, 'gzip') },
      hinted: { files: hinted.length, bytes: sum(hinted, 'bytes'), gzip: sum(hinted, 'gzip') },
      otherAssets: {
        files: otherAssets.length,
        bytes: otherAssets.reduce((t, f) => t + fs.statSync(resolve(assetsDir, f)).size, 0),
      },
    },
    bundledPackages: packages.size,
    // Top 30 chunks by gzip size; the long tail (mostly locale files) is aggregated.
    chunks: chunks.slice(0, 30).map(({ name, type, bytes, gzip }) => ({ name, type, bytes, gzip })),
    otherChunks: {
      files: Math.max(0, chunks.length - 30),
      bytes: sum(chunks.slice(30), 'bytes'),
      gzip: sum(chunks.slice(30), 'gzip'),
    },
  }
}
