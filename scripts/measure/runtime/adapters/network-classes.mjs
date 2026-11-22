// ADAPTER (Firebase endpoints): maps a request URL to a measurement category.
// Categories follow Firebase products, not app internals, so they stay valid when the
// storage/sync core is replaced:
//   callable           Cloud Functions callable / HTTPS function (name = function name)
//   firestore.listen   Firestore WebChannel listen stream (snapshot listeners, reads)
//   firestore.write    Firestore WebChannel write stream (client-side writes)
//   firestore.rest     Other Firestore REST calls (commit, batchGet, runQuery, ...)
//   rtdb               Realtime Database (WebSocket frames or long-poll requests)
//   storage            Cloud Storage
//   auth               Auth emulator / secure token
//   app                Static app assets from the preview server
//   other              Anything else (e.g. the unreachable MCP bridge socket)

export function createClassifier(emulatorConfig, appUrl) {
  const ports = Object.fromEntries(
    Object.entries(emulatorConfig.emulators)
      .filter(([, v]) => v?.port)
      .map(([name, v]) => [String(v.port), name]),
  )
  const appOrigin = new URL(appUrl).origin
  return function classify(rawUrl) {
    let url
    try {
      url = new URL(rawUrl)
    } catch {
      return { category: 'other', name: '' }
    }
    if (url.origin === appOrigin) return { category: 'app', name: url.pathname }
    const service = ports[url.port]
    switch (service) {
      case 'functions':
        return { category: 'callable', name: url.pathname.split('/').filter(Boolean).pop() || '' }
      case 'firestore':
        if (url.pathname.includes('/Listen/channel')) return { category: 'firestore.listen', name: 'Listen' }
        if (url.pathname.includes('/Write/channel')) return { category: 'firestore.write', name: 'Write' }
        return { category: 'firestore.rest', name: url.pathname.split(':').pop() }
      case 'database':
        return { category: 'rtdb', name: url.protocol.startsWith('ws') ? 'ws' : 'http' }
      case 'storage':
        return { category: 'storage', name: url.pathname }
      case 'auth':
        return { category: 'auth', name: url.pathname.split('/').pop() }
      default:
        return { category: 'other', name: `${url.host}${url.pathname}`.slice(0, 120) }
    }
  }
}
