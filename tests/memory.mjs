#!/usr/bin/env node
// Memory fixtures for gate_memory.mjs. Run: node tests/memory.mjs
// Plays several gate runs against one throwaway repo, writing rows through the real recorder,
// and checks what the next run is told, what an override may do and when it must stop.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const repo = mkdtempSync(join(tmpdir(), 'release-gate-memory-'));
const mem = join(repo, '.release-memory');
let failed = 0;
let count = 0;

function node(script, args) {
  const r = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { encoding: 'utf8', cwd: repo });
  return { status: r.status, out: r.stdout + r.stderr };
}
function check(name, ok, out) {
  count++;
  if (!ok) {
    failed++;
    console.log(`FAIL  ${name}\n${out}\n`);
  } else console.log(`pass  ${name}`);
}

// One gate run: three clean lanes at `sha`, plus the given findings, written through gate_record.
function run(id, sha, findings) {
  const dir = join(repo, '.release-gate', id);
  mkdirSync(dir, { recursive: true });
  node('gate_record.mjs', ['lane', dir, '--lane', 'exposure', '--target', 'example.com', '--verdict', 'PASS', '--sha', sha]);
  node('gate_record.mjs', ['lane', dir, '--lane', 'app-tests', '--target', '127.0.0.1', '--verdict', 'ready', '--sha', sha, '--checker', '0']);
  node('gate_record.mjs', ['lane', dir, '--lane', 'perf', '--target', 'example.com', '--verdict', 'measured', '--sha', sha]);
  for (const [fid, lane, route, severity, remediation, touches] of findings) {
    const r = node('gate_record.mjs', ['finding', dir, '--id', fid, '--lane', lane, '--route', route, '--severity', severity,
      '--remediation', remediation, '--evidence', 'runs/ref', '--touches', touches]);
    if (r.status !== 0) throw new Error(r.out);
  }
  return dir;
}

const ENV = ['PREFLIGHT-01', 'exposure', '/.env', 'HIGH'];
const ORDERS = ['REDTEAM-S01', 'app-tests', '/api/orders/:id', 'HIGH'];
const HOME = ['PERF-01', 'perf', '/', 'HIGH'];

try {
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'home.js'), 'export const hero = "big.png";\n');

  let r = node('gate_memory.mjs', ['init', mem]);
  check('init creates the memory folder', r.status === 0 && readFileSync(join(mem, 'history.tsv'), 'utf8').startsWith('run_id\t'), r.out);

  r = node('gate_memory.mjs', ['recall', mem]);
  check('first run: nothing remembered', /none remembered/.test(r.out), r.out);

  // Run 1: three HIGH blockers.
  const run1 = run('2026-12-01T0900', 'aaa111', [[...ENV, 'open', 'none'], [...ORDERS, 'open', 'data'], [...HOME, 'open', 'none']]);
  r = node('gate_memory.mjs', ['record', mem, run1, '--sha', 'aaa111', '--today', '2026-12-01']);
  check('run 1 remembered as HOLD with 3 open blockers', r.status === 0 && /HOLD.*3 open blocker/.test(r.out), r.out);

  r = node('gate_memory.mjs', ['record', mem, run1, '--sha', 'aaa111', '--today', '2026-12-01']);
  check('the same run cannot be remembered twice', r.status === 2, r.out);

  const history = readFileSync(join(mem, 'history.tsv'), 'utf8');
  check('history keeps ids, never routes or evidence', !history.includes('/api/orders') && !history.includes('runs/ref') && history.includes('REDTEAM-S01'), history);

  // Run 2: the exposed file is fixed, the other two are still open.
  const run2 = run('2026-12-03T0900', 'bbb222', [[...ENV, 'fixed-verified', 'none'], [...ORDERS, 'open', 'data'], [...HOME, 'open', 'none']]);
  r = node('gate_memory.mjs', ['recall', mem, '--run', run2, '--today', '2026-12-03']);
  check('run 2 is told: last run HOLD, 1 fixed, 2 still open',
    /Last run: 2026-12-01T0900 .*posture HOLD.*3 open blocker/.test(r.out) &&
    /1 fixed and verified \(PREFLIGHT-01\), 2 still open \(REDTEAM-S01, PERF-01\), 0 new/.test(r.out), r.out);

  // Overrides are refused without an end, a person, a reason or a recorded finding.
  const base = ['accept', mem, '--run', run2, '--today', '2026-12-03'];
  r = node('gate_memory.mjs', [...base, '--id', 'PERF-01', '--by', 'owner', '--reason', 'beta']);
  check('override refused without --expires', r.status === 2 && /expires/.test(r.out), r.out);
  r = node('gate_memory.mjs', [...base, '--id', 'PERF-01', '--by', 'owner', '--reason', 'beta', '--expires', '2027-03-01']);
  check('override refused past 30 days', r.status === 2 && /30 days/.test(r.out), r.out);
  r = node('gate_memory.mjs', [...base, '--id', 'PERF-01', '--by', 'owner', '--reason', 'beta', '--expires', '2026-12-01']);
  check('override refused with an expiry in the past', r.status === 2, r.out);
  r = node('gate_memory.mjs', [...base, '--id', 'PERF-01', '--reason', 'beta', '--expires', '2026-12-10']);
  check('override refused without --by', r.status === 2, r.out);
  r = node('gate_memory.mjs', [...base, '--id', 'PERF-09', '--by', 'owner', '--reason', 'beta', '--expires', '2026-12-10']);
  check('override refused for a finding the run never recorded', r.status === 2, r.out);
  r = node('gate_memory.mjs', [...base, '--id', 'PREFLIGHT-01', '--by', 'owner', '--reason', 'x', '--expires', '2026-12-10']);
  check('override refused for a finding already fixed-verified', r.status === 2, r.out);

  r = node('gate_memory.mjs', [...base, '--id', 'PERF-01', '--by', 'owner', '--reason', 'accept slow hero for the beta',
    '--expires', '2026-12-10', '--file', 'src/home.js', '--repo', repo]);
  check('override accepted: bound to PERF-01, src/home.js, until 2026-12-10', r.status === 0, r.out);

  r = node('gate_memory.mjs', ['apply', mem, run2, '--repo', repo, '--today', '2026-12-03']);
  let gate = node('check_gate.mjs', [run2, '--sha', 'bbb222']);
  check('run 2: override applied, gate still HOLD on the open data finding',
    /OVERRIDDEN: PERF-01 non-blocking until 2026-12-10/.test(r.out) && gate.status === 1 && /R2:.*REDTEAM-S01/.test(gate.out) &&
    !/R2:.*PERF-01/.test(gate.out) && /ACCEPTED-RISK: PERF-01 .*until 2026-12-10/.test(gate.out), r.out + gate.out);
  node('gate_memory.mjs', ['record', mem, run2, '--sha', 'bbb222', '--today', '2026-12-03']);

  // Run 3: the data finding is fixed; the override still holds, so the gate is ready and says why.
  const run3 = run('2026-12-05T0900', 'ccc333', [[...ENV, 'fixed-verified', 'none'], [...ORDERS, 'fixed-verified', 'data'], [...HOME, 'open', 'none']]);
  r = node('gate_memory.mjs', ['apply', mem, run3, '--repo', repo, '--today', '2026-12-05']);
  gate = node('check_gate.mjs', [run3, '--sha', 'ccc333']);
  check('run 3: ready, and the override is still printed', gate.status === 0 && /ACCEPTED-RISK: PERF-01 .*owner .*until 2026-12-10/.test(gate.out), r.out + gate.out);
  r = node('gate_memory.mjs', ['recall', mem, '--run', run3, '--today', '2026-12-05']);
  check('recall lists the live override', /OVERRIDE: PERF-01 accepted by owner until 2026-12-10: accept slow hero/.test(r.out), r.out);

  // Run 4: after the expiry date the same finding blocks again, with no one touching memory.
  const run4 = run('2026-12-11T0900', 'ddd444', [[...HOME, 'open', 'none']]);
  r = node('gate_memory.mjs', ['apply', mem, run4, '--repo', repo, '--today', '2026-12-11']);
  gate = node('check_gate.mjs', [run4, '--sha', 'ddd444']);
  check('run 4: expired override is void and the gate holds on PERF-01',
    /OVERRIDE VOID: PERF-01 .*expired 2026-12-10/.test(r.out) && gate.status === 1 && /R2:.*PERF-01/.test(gate.out), r.out + gate.out);
  r = node('gate_memory.mjs', ['recall', mem, '--today', '2026-12-11']);
  check('recall flags the expired override', /OVERRIDE EXPIRED: PERF-01/.test(r.out), r.out);

  // Run 5: before expiry, but the accepted file changed, so the acceptance no longer describes the code.
  writeFileSync(join(repo, 'src', 'home.js'), 'export const hero = "bigger.png";\n');
  const run5 = run('2026-12-06T0900', 'eee555', [[...HOME, 'open', 'none']]);
  r = node('gate_memory.mjs', ['apply', mem, run5, '--repo', repo, '--today', '2026-12-06']);
  gate = node('check_gate.mjs', [run5, '--sha', 'eee555']);
  check('run 5: file changed, override void, gate holds', /OVERRIDE VOID: PERF-01 .*src\/home.js changed/.test(r.out) && gate.status === 1, r.out + gate.out);

  // Run 6: before expiry, same file, but the lane now reports it as CRITICAL: a different finding.
  writeFileSync(join(repo, 'src', 'home.js'), 'export const hero = "big.png";\n');
  const run6 = run('2026-12-06T1000', 'fff666', [['PERF-01', 'perf', '/', 'CRITICAL', 'open', 'none']]);
  r = node('gate_memory.mjs', ['apply', mem, run6, '--repo', repo, '--today', '2026-12-06']);
  gate = node('check_gate.mjs', [run6, '--sha', 'fff666']);
  check('run 6: severity changed, override void, gate holds', /OVERRIDE VOID: PERF-01 .*finding changed/.test(r.out) && gate.status === 1, r.out + gate.out);

  // A blocker that silently disappears from the ledger is not reported as fixed.
  const run7 = run('2026-12-07T0900', 'ggg777', []);
  r = node('gate_memory.mjs', ['recall', mem, '--run', run7, '--today', '2026-12-07']);
  check('a blocker missing from the next ledger is NOT RE-REPORTED, not fixed',
    /0 fixed and verified/.test(r.out) && /NOT RE-REPORTED: REDTEAM-S01/.test(r.out), r.out);

  // accepted-risk written straight into the ledger has no expiry; apply says so.
  const run8 = join(repo, '.release-gate', '2026-12-08T0900');
  mkdirSync(run8, { recursive: true });
  node('gate_record.mjs', ['finding', run8, '--id', 'PERF-02', '--lane', 'perf', '--route', '/blog', '--severity', 'HIGH',
    '--remediation', 'accepted-risk', '--evidence', 'runs/ref', '--touches', 'none', '--accepted-by', 'someone']);
  r = node('gate_memory.mjs', ['apply', mem, run8, '--repo', repo, '--today', '2026-12-08']);
  check('ledger-only accepted-risk is flagged UNREMEMBERED', /UNREMEMBERED: PERF-02/.test(r.out), r.out);
} finally {
  rmSync(repo, { recursive: true, force: true });
}

console.log(`\n${count - failed}/${count} memory checks pass.`);
process.exit(failed ? 1 : 0);
