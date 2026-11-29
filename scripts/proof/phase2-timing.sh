#!/usr/bin/env bash
# Phase 2 timing runs, strictly one after another (no two timing measurements overlap).
# Usage: bash scripts/proof/phase2-timing.sh <new-ref> [label-suffix] [measure-repeats]   (suffix "-r2" -> labels old-r2, new-r2, new-r2-dev)
# browser-metrics.mjs takes the emulator / dev-port locks itself; the measure harness does not,
# so this script takes .system_generated/locks/emulators around each run.mjs call.
set -u
NEW_REF=${1:?new ref}
S=${2:-}
REPEATS=${3:-3}   # repeats per measure-harness scenario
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
    })" >> $LOG/proof-p2$S-idle-gate.log 2>&1
}

idle_gate; node scripts/proof/browser-metrics.mjs --label old$S --ref aa5fa0b --repeats 7 --lh-repeats 5 > $LOG/proof-p2$S-vitals-old.log 2>&1
idle_gate; node scripts/proof/browser-metrics.mjs --label new$S --ref "$NEW_REF" --repeats 7 --lh-repeats 5 > $LOG/proof-p2$S-vitals-new.log 2>&1
idle_gate; with_emulator_lock node scripts/measure/run.mjs --label proof-old$S --ref aa5fa0b --repeats $REPEATS > $LOG/proof-p2$S-measure-old.log 2>&1
idle_gate; with_emulator_lock node scripts/measure/run.mjs --label proof-new$S --ref "$NEW_REF" --repeats $REPEATS > $LOG/proof-p2$S-measure-new.log 2>&1
{ git rev-parse --short HEAD; git status --porcelain; } > $LOG/proof-p2$S-devtree-status.txt
idle_gate; node scripts/proof/browser-metrics.mjs --label new$S-dev --target dev --repeats 5 --lh-repeats 3 > $LOG/proof-p2$S-vitals-dev.log 2>&1
echo timing-done
