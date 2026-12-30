// Runs every browser smoke test against the production build in dist/.
// Needs `yarn build` here, `yarn build` in ../backend (solana.smoke.cjs uses
// its dist), and a Chromium for playwright-core (or CHROME_BIN).
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');

const only = process.argv.slice(2);
const tests = fs.readdirSync(__dirname)
  .filter(name => name.endsWith('.smoke.cjs'))
  .filter(name => !only.length || only.some(part => name.includes(part)))
  .sort();
if (!tests.length) { console.error('No smoke tests matched.'); process.exit(1); }

const failed = [];
for (const name of tests) {
  const started = Date.now();
  const run = spawnSync(process.execPath, [path.join(__dirname, name)], { encoding: 'utf8', timeout: 5 * 60_000 });
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  if (run.status === 0) { console.log(`PASS ${name} (${seconds}s)`); continue; }
  failed.push(name);
  const reason = run.error ? run.error.message : `exit ${run.status ?? run.signal}`;
  console.log(`FAIL ${name} (${seconds}s, ${reason})`);
  const output = `${run.stdout || ''}${run.stderr || ''}`.trim().split('\n');
  console.log(output.slice(-40).map(line => '    ' + line).join('\n'));
}
console.log(`\n${tests.length - failed.length}/${tests.length} smoke tests passed.`);
if (failed.length) { console.log('Failed: ' + failed.join(', ')); process.exit(1); }
