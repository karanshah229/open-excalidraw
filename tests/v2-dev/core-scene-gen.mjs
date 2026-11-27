// Page-side scene generators for the core stress suite.

/**
 * Adds `n` mixed elements (rectangle, ellipse, diamond, arrow, line, text, freedraw with
 * `freedrawPoints` points) through the Excalidraw API as one user edit. Returns the ids.
 */
export async function addMixedElements(page, n, prefix, { freedrawPoints = 200, freedrawEvery = 10 } = {}) {
  return page.evaluate(
    (n, prefix, freedrawPoints, freedrawEvery) => {
      const api = window.__excalidrawAPI
      const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
      const key = (i) => {
        let s = ''
        for (let k = 0; k < 4; k++) {
          s = digits[i % 62] + s
          i = Math.floor(i / 62)
        }
        return 'd' + s
      }
      let seed = 12345
      const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
      const existing = api.getSceneElementsIncludingDeleted()
      const offset = existing.length
      const now = Date.now()
      const types = ['rectangle', 'ellipse', 'diamond', 'arrow', 'line', 'text']
      const made = []
      for (let i = 0; i < n; i++) {
        const type = i % freedrawEvery === freedrawEvery - 1 ? 'freedraw' : types[i % types.length]
        const col = i % 100
        const row = Math.floor(i / 100)
        const el = {
          id: `${prefix}-${i}`,
          type,
          x: col * 140 + Math.round(rnd() * 20),
          y: row * 110 + 1000,
          width: 110,
          height: 70,
          angle: 0,
          strokeColor: '#1e1e1e',
          backgroundColor: i % 3 ? 'transparent' : '#a5d8ff',
          fillStyle: 'solid',
          strokeWidth: 2,
          strokeStyle: 'solid',
          roughness: 1,
          opacity: 100,
          groupIds: [],
          frameId: null,
          index: key(offset + i),
          roundness: type === 'rectangle' ? { type: 3 } : null,
          seed: (i * 7919) % 2147483647,
          version: 1,
          versionNonce: (i * 104729 + 7) % 2147483647,
          isDeleted: false,
          boundElements: null,
          updated: now,
          link: null,
          locked: false,
        }
        if (type === 'text')
          Object.assign(el, {
            text: `Item ${i} ✓ “stress” ${prefix}`,
            originalText: `Item ${i} ✓ “stress” ${prefix}`,
            fontSize: 20,
            fontFamily: 5,
            textAlign: 'left',
            verticalAlign: 'top',
            containerId: null,
            autoResize: true,
            lineHeight: 1.25,
            height: 25,
          })
        if (type === 'arrow' || type === 'line')
          Object.assign(el, {
            points: [
              [0, 0],
              [55, 20],
              [110, 40],
            ],
            lastCommittedPoint: null,
            startBinding: null,
            endBinding: null,
            startArrowhead: null,
            endArrowhead: type === 'arrow' ? 'arrow' : null,
            ...(type === 'arrow' ? { elbowed: false } : {}),
            height: 40,
          })
        if (type === 'freedraw') {
          const points = [[0, 0]]
          let px = 0
          let py = 0
          for (let p = 1; p < freedrawPoints; p++) {
            px += +(rnd() * 3).toFixed(2)
            py += +((rnd() - 0.5) * 4).toFixed(2)
            points.push([px, py])
          }
          Object.assign(el, { points, pressures: [], simulatePressure: true, lastCommittedPoint: null, width: px, height: 40 })
        }
        made.push(el)
      }
      window.__setUserInteracted()
      api.updateScene({ elements: [...existing, ...made], captureUpdate: 'IMMEDIATELY' })
      return made.length
    },
    n,
    prefix,
    freedrawPoints,
    freedrawEvery,
  )
}

/**
 * Adds `count` random-noise PNG images (~`px`² × 3 bytes each; 316 px ≈ 300 KB) as image
 * elements. File ids are SHA-1 of the data URL. Returns [{ id, bytes }].
 */
export async function addImages(page, count, px = 316, prefix = 'img') {
  return page.evaluate(
    async (n, px, prefix) => {
      const api = window.__excalidrawAPI
      const files = []
      const elements = []
      const now = Date.now()
      for (let i = 0; i < n; i++) {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = px
        const ctx = canvas.getContext('2d')
        const img = ctx.createImageData(px, px)
        const rnd = new Uint8Array(img.data.length)
        for (let off = 0; off < rnd.length; off += 65536) crypto.getRandomValues(rnd.subarray(off, off + 65536))
        for (let p = 0; p < img.data.length; p += 4) {
          img.data[p] = rnd[p]
          img.data[p + 1] = rnd[p + 1]
          img.data[p + 2] = rnd[p + 2]
          img.data[p + 3] = 255
        }
        ctx.putImageData(img, 0, 0)
        const dataURL = canvas.toDataURL('image/png')
        const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(dataURL))
        const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
        files.push({ id, dataURL, mimeType: 'image/png', created: now })
        elements.push({
          id: `${prefix}-${i}`,
          type: 'image',
          fileId: id,
          status: 'saved',
          scale: [1, 1],
          crop: null,
          x: (i % 10) * (px + 40),
          y: -Math.floor(i / 10) * (px + 40) - px - 100,
          width: px,
          height: px,
          angle: 0,
          strokeColor: 'transparent',
          backgroundColor: 'transparent',
          fillStyle: 'solid',
          strokeWidth: 1,
          strokeStyle: 'solid',
          roughness: 0,
          opacity: 100,
          groupIds: [],
          frameId: null,
          index: null,
          roundness: null,
          seed: i + 1,
          version: 1,
          versionNonce: i + 11,
          isDeleted: false,
          boundElements: null,
          updated: now,
          link: null,
          locked: false,
        })
      }
      window.__setUserInteracted()
      api.addFiles(files)
      api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), ...elements], captureUpdate: 'IMMEDIATELY' })
      return files.map((f) => ({ id: f.id, bytes: Math.round((f.dataURL.length - 22) * 0.75) }))
    },
    count,
    px,
    prefix,
  )
}

/** Checks every image file in the page: present, hydrated, and SHA-1(dataURL) equals its id. */
export async function verifyImages(page, ids) {
  return page.evaluate(async (ids) => {
    const files = window.__excalidrawAPI.getFiles()
    const out = { expected: ids.length, present: 0, hashOk: 0, bad: [] }
    for (const id of ids) {
      const f = files[id]
      if (!f?.dataURL) {
        out.bad.push(`${id.slice(0, 8)} missing`)
        continue
      }
      out.present++
      const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(f.dataURL))
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
      if (hex === id) out.hashOk++
      else out.bad.push(`${id.slice(0, 8)} hash ${hex.slice(0, 8)}`)
    }
    return out
  }, ids)
}

/** Times packSceneObject (JSON + gzip + sha256) on the page's current scene, main thread. */
export async function benchPack(page) {
  return page.evaluate(async () => {
    const { packSceneObject } = await import('/src/features/board-core/format.ts')
    const elements = window.__excalidrawAPI.getSceneElementsIncludingDeleted()
    const object = { formatVersion: 2, elements, appState: {}, files: {}, fileIds: [] }
    const t0 = performance.now()
    const json = JSON.stringify(object)
    const t1 = performance.now()
    const packed = await packSceneObject(object)
    const t2 = performance.now()
    return { stringifyMs: Math.round(t1 - t0), packMs: Math.round(t2 - t1), jsonBytes: json.length, gzBytes: packed.sizeBytes }
  })
}
