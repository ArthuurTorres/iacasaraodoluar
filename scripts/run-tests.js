/**
 * Central offline test runner for ia-sdr-pousada.
 * Runs deterministic unit and regression suites without requiring live external APIs.
 */
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const UNIT_TESTS = [
  'scripts/test-audit-fixes.js',
  'scripts/test-tags.js',
  'scripts/test-pix.js',
  'scripts/test-pricing.js',
  'scripts/test-handoff.js',
  'scripts/test-llm-config.js',
  'scripts/test-prompt-history.js',
  'scripts/test-log-events.js',
  'scripts/test-persistence.js',
  'scripts/test-2c5-selected-room.js',
  'scripts/test-2c6-flow-fixes.js',
  'scripts/test-2c7-commercial-order.js',
  'scripts/test-2c8-placeholder-safety.js',
  'scripts/test-2c11-quote-before-handoff.js',
  'scripts/test-2c12-dates-and-quote-intent.js',
  'scripts/test-2c14-availability-persisted.js',
  'scripts/test-soldout-holidays.js',
  'scripts/test-language.js',
  'scripts/test-bicudo-handoff-guard.js',
  'scripts/test-clenilce-continuity.js',
  'scripts/test-webhook-filter.js',
  'scripts/test-lead-notes-report.js',
  'scripts/test-arthur-suite-delivery.js',
  'scripts/test-quote-followup-track.js',
  'scripts/test-reports-fixes.js',
  'scripts/test-audit-dec07-fixes.js',
  'scripts/test-audit-dec16-incidents.js',
];

let passed = 0;
let failed = 0;
const failedFiles = [];

console.log(`\n🚀 Running ${UNIT_TESTS.length} unit/regression test suites...\n`);

for (const relPath of UNIT_TESTS) {
  const absPath = path.join(ROOT, relPath);
  const res = spawnSync(process.execPath, [absPath], {
    cwd: ROOT,
    env: { ...process.env, HUMAN_DELAY_MS: '0' },
    encoding: 'utf8',
    timeout: 90000,
  });

  if (res.status === 0) {
    passed++;
    console.log(`  ✅ ${relPath}`);
  } else {
    failed++;
    failedFiles.push({ relPath, output: (res.stdout || '') + (res.stderr || '') });
    console.log(`  ❌ ${relPath} (exit ${res.status})`);
  }
}

console.log(`\n${'='.repeat(50)}`);
console.log(`Suites: ${passed} passed, ${failed} failed (total ${UNIT_TESTS.length})`);
if (failedFiles.length > 0) {
  for (const f of failedFiles) {
    console.log(`\n--- Failure: ${f.relPath} ---\n${f.output.slice(-800)}`);
  }
}
console.log(`${'='.repeat(50)}\n`);

process.exit(failed > 0 ? 1 : 0);
