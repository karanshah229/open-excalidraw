#!/usr/bin/env bash
# Phase 2 timing runs, strictly one after another (no two timing measurements overlap).
# Usage: bash scripts/proof/phase2-timing.sh <new-ref>
# browser-metrics.mjs takes the emulator / dev-port locks itself; the measure harness does not,
# so this script takes .system_generated/locks/emulators around each run.mjs call.
set -u
NEW_REF=${1:?new ref}
cd "$(dirname "$0")/../.."
LOG=.system_generated
LOCK=.system_generated/locks/emulators

with_emulator_lock() {
  mkdir -p .system_generated/locks
  until mkdir "$LOCK" 2>/dev/null; do echo "[lock] emulators held; retrying in 30 s"; sleep 30; done
  echo "[lock] took emulators"
  "$@"
  local code=$?
  rm -rf "$LOCK"
  echo "[lock] released emulators"
  return $code
}

# Idle gate before each timing run: machine-wide CPU busy share below 25 % over 10 s (a build of
# another project once saturated the machine mid-run). Waits up to 60 min, logging each check.
idle_gate() {
  node -e "
    import('./scripts/proof/lib/common.mjs').then(async (c) => {
      for (let i = 0; i < 360; i++) {
        const pct = await c.cpuBusyOver(10000)
        console.log('[idle-gate] cpu busy ' + pct + ' %')
        if (pct < 25) process.exit(0)
      }
      process.exit(0)
    })" >> $LOG/proof-p2-idle-gate.log 2>&1
}

idle_gate; node scripts/proof/browser-metrics.mjs --label old --ref aa5fa0b --repeats 7 --lh-repeats 5 > $LOG/proof-p2-vitals-old.log 2>&1
idle_gate; node scripts/proof/browser-metrics.mjs --label new --ref "$NEW_REF" --repeats 7 --lh-repeats 5 > $LOG/proof-p2-vitals-new.log 2>&1
idle_gate; with_emulator_lock node scripts/measure/run.mjs --label proof-old --ref aa5fa0b > $LOG/proof-p2-measure-old.log 2>&1
idle_gate; with_emulator_lock node scripts/measure/run.mjs --label proof-new --ref "$NEW_REF" > $LOG/proof-p2-measure-new.log 2>&1
{ git rev-parse --short HEAD; git status --porcelain; } > $LOG/proof-p2-devtree-status.txt
idle_gate; node scripts/proof/browser-metrics.mjs --label new-dev --target dev --repeats 5 --lh-repeats 3 > $LOG/proof-p2-vitals-dev.log 2>&1
echo timing-done
