// Read-only: fractional-index health of a TEST board's head (duplicates, order of the array).
import * as L from './core-lib.mjs'
const { object } = await L.adminHeadScene(process.argv[2])
const live = object.elements
const counts = new Map()
for (const e of live) counts.set(e.index, (counts.get(e.index) ?? 0) + 1)
const dups = [...counts.entries()].filter(([, c]) => c > 1)
let outOfOrder = 0
for (let i = 1; i < live.length; i++) if (!(live[i - 1].index < live[i].index)) outOfOrder++
const nullIdx = live.filter((e) => e.index == null).length
console.log(JSON.stringify({ elements: live.length, duplicateIndexValues: dups.length, elementsSharingAnIndex: dups.reduce((t, [, c]) => t + c, 0), notStrictlyIncreasing: outOfOrder, nullIndex: nullIdx, sample: dups.slice(0, 3) }))
process.exit(0)
