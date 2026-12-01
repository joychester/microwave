// Golden-output check: runs one of the deterministic scripts and compares its output
// with the copy saved in test/golden/. Every script uses fixed seeds, so the only
// things that vary between runs are wall-clock timings, which are masked here.
//   npx tsx scripts/golden.ts <name>            compare (exit 1 on any difference)
//   npx tsx scripts/golden.ts <name> --update   save the current output as the new golden
//   npx tsx scripts/golden.ts all [--update]    every check in turn
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECKS: Record<string, string> = {
  sim: 'scripts/run-scenarios.ts',
  traffic: 'scripts/check-traffic.ts',
  routing: 'scripts/check-routing-cache.ts',
  calibration: 'scripts/check-calibration.ts',
  levels: 'scripts/play-levels.ts',
};

/** Masks wall-clock timings: "(1234ms)" and "(1234ms wall for …)". */
const normalize = (s: string) =>
  s.replace(/\r\n/g, '\n').replace(/\(\d+ms\)/g, '(…ms)').replace(/\(\d+ms wall/g, '(…ms wall').trimEnd() + '\n';

function run(name: string, update: boolean): boolean {
  const script = CHECKS[name];
  const t0 = Date.now();
  const p = spawnSync(process.execPath, [join(root, 'node_modules/tsx/dist/cli.mjs'), join(root, script)], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 << 20,
  });
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  const out = normalize(p.stdout ?? '');
  if (p.status !== 0) {
    console.error(`✗ ${name}: ${script} exited with ${p.status} (${secs}s)\n${out}${p.stderr ?? ''}`);
    return false;
  }
  const file = join(root, 'test/golden', `${name}.txt`);
  if (update) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, out);
    console.log(`✓ ${name}: saved ${file.slice(root.length + 1)} (${secs}s)`);
    return true;
  }
  if (!existsSync(file)) {
    console.error(`✗ ${name}: no golden file yet; run "npm run golden:update"`);
    return false;
  }
  const want = readFileSync(file, 'utf8');
  if (want === out) {
    console.log(`✓ ${name}: output matches ${file.slice(root.length + 1)} (${secs}s)`);
    return true;
  }
  const a = want.split('\n'), b = out.split('\n');
  const lines: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length) && lines.length < 80; i++) {
    if (a[i] === b[i]) continue;
    lines.push(`line ${i + 1}:`, `  - ${a[i] ?? '(missing)'}`, `  + ${b[i] ?? '(missing)'}`);
  }
  console.error(
    `✗ ${name}: output differs from ${file.slice(root.length + 1)} (${secs}s)\n${lines.join('\n')}\n\n` +
    'If the change is intended (you changed the engine, a preset or a level on purpose), run\n' +
    `"npm run golden:update" and commit the updated golden files with your change.`,
  );
  return false;
}

const [name = 'all', flag] = process.argv.slice(2);
const update = flag === '--update';
const names = name === 'all' ? Object.keys(CHECKS) : [name];
for (const n of names) if (!CHECKS[n]) { console.error(`unknown check "${n}"; one of: all, ${Object.keys(CHECKS).join(', ')}`); process.exit(2); }
let ok = true;
for (const n of names) ok = run(n, update) && ok;
process.exit(ok ? 0 : 1);
