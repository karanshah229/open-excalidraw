// Per-page network accounting over the Chrome DevTools Protocol.
// Every request, upload, download chunk and WebSocket frame is appended to an event log
// with its category (see adapters/network-classes.mjs). Scenarios take a `mark()` before a
// phase and call `summary(mark)` afterwards, so phases never double count.

/** Byte length of a CDP payload (text frames are UTF-8, binary frames are base64). */
const payloadBytes = (data, base64) =>
  base64 ? Buffer.from(data || '', 'base64').length : Buffer.byteLength(data || '', 'utf8')

export async function attachRecorder(page, classify) {
  const cdp = await page.createCDPSession()
  await cdp.send('Network.enable', { maxPostDataSize: 0 })
  const events = []
  const requests = new Map() // requestId -> { cls, received, start, preflight }
  const timings = [] // finished or failed requests: { name, cat, start, end, preflight, failed }
  const sockets = new Map() // requestId -> cls
  const push = (cls, type, bytes = 0, preflight = false) =>
    events.push({ t: Date.now(), cat: cls.category, name: cls.name, type, bytes, ...(preflight ? { preflight } : {}) })

  cdp.on('Network.requestWillBeSent', async (e) => {
    if (e.request.url.startsWith('data:') || e.request.url.startsWith('blob:')) return
    const cls = classify(e.request.url, e.request.method)
    // A CORS preflight (OPTIONS) is its own round trip, but not a call: counted apart from callables.
    const preflight = e.type === 'Preflight' || e.request.method === 'OPTIONS'
    requests.set(e.requestId, { cls, received: 0, start: Date.now(), preflight })
    push(cls, 'request', 0, preflight)
    let up = 0
    if (e.request.postDataEntries?.length)
      up = e.request.postDataEntries.reduce((t, p) => t + payloadBytes(p.bytes, true), 0)
    else if (e.request.postData) up = Buffer.byteLength(e.request.postData)
    else if (e.request.hasPostData) {
      // Large bodies are not inlined in the event; fetch them explicitly.
      try {
        const { postData, base64Encoded } = await cdp.send('Network.getRequestPostData', { requestId: e.requestId })
        up = payloadBytes(postData, base64Encoded)
      } catch {
        up = 0
      }
    }
    if (up) push(cls, 'up', up)
  })
  cdp.on('Network.dataReceived', (e) => {
    const r = requests.get(e.requestId)
    if (!r || !e.encodedDataLength) return
    r.received += e.encodedDataLength
    push(r.cls, 'down', e.encodedDataLength)
  })
  cdp.on('Network.loadingFinished', (e) => {
    const r = requests.get(e.requestId)
    if (!r) return
    // encodedDataLength here is the total on the wire (incl. headers); add what was not streamed.
    const rest = Math.max(0, e.encodedDataLength - r.received)
    if (rest) push(r.cls, 'down', rest)
    timings.push({ name: r.cls.name, cat: r.cls.category, start: r.start, end: Date.now(), preflight: r.preflight })
    requests.delete(e.requestId)
  })
  cdp.on('Network.loadingFailed', (e) => {
    const r = requests.get(e.requestId)
    if (r)
      timings.push({
        name: r.cls.name,
        cat: r.cls.category,
        start: r.start,
        end: Date.now(),
        preflight: r.preflight,
        failed: true,
      })
    requests.delete(e.requestId)
  })
  cdp.on('Network.webSocketCreated', (e) => {
    const cls = classify(e.url, 'WS')
    sockets.set(e.requestId, cls)
    push(cls, 'wsOpen')
  })
  cdp.on('Network.webSocketFrameSent', (e) => {
    const cls = sockets.get(e.requestId)
    if (cls) push(cls, 'wsSend', payloadBytes(e.response.payloadData, e.response.opcode === 2))
  })
  cdp.on('Network.webSocketFrameReceived', (e) => {
    const cls = sockets.get(e.requestId)
    if (cls) push(cls, 'wsRecv', payloadBytes(e.response.payloadData, e.response.opcode === 2))
  })

  return {
    mark: () => events.length,
    /** Timestamp of the last event matching `filter` (default: any backend request). */
    lastActivity(filter = (ev) => ev.type === 'request' && ev.cat !== 'app' && ev.cat !== 'other') {
      for (let i = events.length - 1; i >= 0; i--) if (filter(events[i])) return events[i].t
      return 0
    },
    /** Backend requests that ended after `since` (ms epoch), times relative to `since`. */
    timeline(since) {
      return timings
        .filter((t) => t.end >= since && t.cat !== 'app' && t.cat !== 'other')
        .sort((a, b) => a.start - b.start)
        .map((t) => ({
          name: t.name.slice(0, 60),
          cat: t.cat,
          at: t.start - since,
          ms: t.end - t.start,
          ...(t.preflight ? { preflight: true } : {}),
          ...(t.failed ? { failed: true } : {}),
        }))
    },
    summary(from = 0, to = events.length) {
      return summarizeEvents(events.slice(from, to))
    },
    detach: () => cdp.detach().catch(() => {}),
  }
}

/** Fold raw events into per-category totals plus a per-callable request count. */
export function summarizeEvents(list) {
  const byCategory = {}
  const callables = {}
  const others = {}
  const preflights = {}
  for (const ev of list) {
    const c = (byCategory[ev.cat] ??= {
      requests: 0,
      bytesUp: 0,
      bytesDown: 0,
      wsOpened: 0,
      framesSent: 0,
      framesReceived: 0,
      wsBytesSent: 0,
      wsBytesReceived: 0,
    })
    if (ev.type === 'request') {
      c.requests++
      if (ev.preflight) preflights[ev.name] = (preflights[ev.name] || 0) + 1
      else if (ev.cat === 'callable') callables[ev.name] = (callables[ev.name] || 0) + 1
      if (ev.cat === 'other') others[ev.name] = (others[ev.name] || 0) + 1
    } else if (ev.type === 'up') c.bytesUp += ev.bytes
    else if (ev.type === 'down') c.bytesDown += ev.bytes
    else if (ev.type === 'wsOpen') c.wsOpened++
    else if (ev.type === 'wsSend') {
      c.framesSent++
      c.wsBytesSent += ev.bytes
    } else if (ev.type === 'wsRecv') {
      c.framesReceived++
      c.wsBytesReceived += ev.bytes
    }
  }
  const backend = Object.entries(byCategory).filter(([cat]) => cat !== 'app' && cat !== 'other')
  const sum = (key) => backend.reduce((t, [, c]) => t + c[key], 0)
  return {
    backend: {
      requests: sum('requests'),
      bytesUp: sum('bytesUp') + sum('wsBytesSent'),
      bytesDown: sum('bytesDown') + sum('wsBytesReceived'),
      callables: Object.values(callables).reduce((a, b) => a + b, 0),
    },
    callables,
    preflights,
    byCategory,
    others,
  }
}

/** Merge summaries from several pages (e.g. both collaboration tabs). */
export function mergeSummaries(...summaries) {
  const all = {
    backend: { requests: 0, bytesUp: 0, bytesDown: 0, callables: 0 },
    callables: {},
    preflights: {},
    byCategory: {},
  }
  for (const s of summaries) {
    for (const k of Object.keys(all.backend)) all.backend[k] += s.backend[k]
    for (const [n, v] of Object.entries(s.callables)) all.callables[n] = (all.callables[n] || 0) + v
    for (const [n, v] of Object.entries(s.preflights ?? {})) all.preflights[n] = (all.preflights[n] || 0) + v
    for (const [cat, c] of Object.entries(s.byCategory)) {
      const t = (all.byCategory[cat] ??= {})
      for (const [k, v] of Object.entries(c)) t[k] = (t[k] || 0) + v
    }
  }
  return all
}
