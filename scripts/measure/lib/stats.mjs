/** Small statistics helpers. All functions ignore null/undefined/NaN samples. */
const clean = (values) => values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)

/** Nearest-rank percentile (p in 0..100). */
export function percentile(values, p) {
  const v = clean(values)
  if (!v.length) return null
  const rank = Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))
  return v[rank]
}

export function median(values) {
  const v = clean(values)
  if (!v.length) return null
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

export function summarize(values) {
  const v = clean(values)
  if (!v.length) return { n: 0, median: null, p95: null, min: null, max: null }
  return {
    n: v.length,
    median: median(v),
    p50: percentile(v, 50),
    p95: percentile(v, 95),
    min: v[0],
    max: v[v.length - 1],
  }
}

/**
 * Median of each numeric leaf across several result objects of the same shape.
 * Used to collapse repeated scenario runs into one representative record.
 */
export function medianObject(runs) {
  const ok = runs.filter(Boolean)
  if (!ok.length) return null
  const merge = (items) => {
    const first = items.find((x) => x !== undefined && x !== null)
    if (typeof first === 'number') return median(items)
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const keys = new Set(items.flatMap((x) => (x && typeof x === 'object' ? Object.keys(x) : [])))
      return Object.fromEntries([...keys].map((k) => [k, merge(items.map((x) => x?.[k]))]))
    }
    return first
  }
  return merge(ok)
}

export const round = (n, digits = 0) => (typeof n === 'number' ? Number(n.toFixed(digits)) : n)
