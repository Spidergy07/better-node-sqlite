// Runs better-sqlite3's test suite (scripts/upstream-tests.sh) and fails if fewer tests pass than the
// known baseline. 41 tests are expected to fail; see "Compatibility" in README.md.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const MIN_PASSES = 320;
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-')), 'result.json');
spawnSync('sh', [path.join(__dirname, 'upstream-tests.sh'), '--reporter', 'json', '--reporter-option', `output=${out}`], { stdio: 'inherit' });

const { stats, failures } = JSON.parse(fs.readFileSync(out, 'utf8'));
console.log(`upstream: ${stats.passes} passed, ${stats.failures} failed (baseline ${MIN_PASSES} passed)`);
if (stats.passes < MIN_PASSES) {
  for (const f of failures) console.log(`  failed: ${f.fullTitle}`);
  process.exit(1);
}
