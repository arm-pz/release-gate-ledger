#!/usr/bin/env node
// Memory across release-gate runs, kept in a small committed folder (.release-memory/) in the
// audited repo. The run ledgers in .release-gate/ stay gitignored and stay the record of each run;
// memory holds only what the next run needs: the last posture, which blockers were open, and the
// user's time-boxed overrides. Every decision here is made by this script, not by the agent.
//
//   init    <memory-dir>                         create MEMORY.md, history.tsv, overrides.tsv
//   recall  <memory-dir> [--run <run-dir>]       last run's posture; with --run, what changed since
//   accept  <memory-dir> --run <run-dir> --id <ID> --by <who> --reason <text> --expires <YYYY-MM-DD>
//           [--file <path> --repo <root>]        remember one override, bound to that finding
//   apply   <memory-dir> <run-dir> [--repo <root>]   turn still-valid overrides into accepted-risk rows
//   record  <memory-dir> <run-dir> --sha <sha>   compute the posture and append it to history.tsv
//
// --today <YYYY-MM-DD> overrides the clock, for tests. Exit 0 ok, 2 rejected or contract break.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHECKER = join(dirname(fileURLToPath(import.meta.url)), 'check_gate.mjs');
const FINDING_COLS = ['id', 'lane', 'route', 'severity', 'remediation', 'evidence', 'touches', 'accepted_by'];
const HISTORY_COLS = ['run_id', 'git_sha', 'recorded_at', 'posture', 'rules', 'open_blockers'];
const OVERRIDE_COLS = ['finding_id', 'fingerprint', 'file', 'file_sha256', 'accepted_by', 'accepted_at', 'expires', 'reason'];
const MAX_DAYS = 30;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function reject(msg) {
  console.error(`REJECTED: ${msg}`);
  process.exit(2);
}

function flag(args, name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] ?? null : null;
}

function clean(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function readTsv(file, cols) {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (!lines.length) return [];
  if (lines[0] !== cols.join('\t')) reject(`${file} header must be exactly: ${cols.join('\\t')}`);
  return lines.slice(1).map((line, i) => {
    const cells = line.split('\t');
    if (cells.length !== cols.length) reject(`${file} line ${i + 2} has ${cells.length} fields, expected ${cols.length}`);
    return Object.fromEntries(cols.map((c, j) => [c, cells[j]]));
  });
}

function writeTsv(file, cols, rows) {
  writeFileSync(file, [cols.join('\t'), ...rows.map((r) => cols.map((c) => r[c]).join('\t'))].join('\n') + '\n');
}

function appendTsv(file, cols, row) {
  const cells = cols.map((c) => row[c]);
  if (cells.some((c) => String(c).includes('\t'))) reject('a field contains a tab; memory files are tab-delimited');
  if (!existsSync(file)) writeFileSync(file, cols.join('\t') + '\n');
  appendFileSync(file, cells.join('\t') + '\n');
}

// The override binds to what the finding says, not just its id: if the lane reports it on another
// route, at another severity, or crossing another boundary, it is a different finding.
function fingerprint(f) {
  return createHash('sha256').update([f.id, f.lane, f.route, f.severity, f.touches].join('\n')).digest('hex').slice(0, 16);
}

function fileHash(repo, file) {
  const full = resolve(repo, file);
  const rel = relative(resolve(repo), full);
  if (rel.startsWith('..') || isAbsolute(rel)) reject(`--file ${file} is outside the repo`);
  if (!existsSync(full)) return null;
  return createHash('sha256').update(readFileSync(full)).digest('hex');
}

function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

function blocking(f) {
  const high = f.severity === 'CRITICAL' || f.severity === 'HIGH';
  const unresolved = f.remediation === 'open' || f.remediation === 'fixed-unproven';
  const boundary = ['data', 'money', 'role'].includes(f.touches);
  return unresolved && (high || boundary);
}

const [cmd, memoryDir, ...rest] = process.argv.slice(2);
const usage = 'usage: gate_memory.mjs init|recall|accept|apply|record <memory-dir> ... (see the header of this file)';
if (!cmd || !memoryDir) reject(usage);
const today = flag(rest, 'today') ?? new Date().toISOString().slice(0, 10);
if (!DATE.test(today)) reject(`--today ${today} is not YYYY-MM-DD`);
const historyFile = join(memoryDir, 'history.tsv');
const overridesFile = join(memoryDir, 'overrides.tsv');

if (cmd === 'init') {
  mkdirSync(memoryDir, { recursive: true });
  const memory = join(memoryDir, 'MEMORY.md');
  if (!existsSync(memory)) {
    writeFileSync(memory, [
      '# Release memory',
      '',
      'Read by the release gate before every run. Facts about this repo only: no secrets, tokens,',
      'cookies or raw responses. Verdicts and overrides live in history.tsv and overrides.tsv and are',
      'written by scripts/gate_memory.mjs, never by hand.',
      '',
      '- Deploy command: (unknown)',
      '- Test command: (unknown)',
      '- Production URL: (unknown)',
      '- Isolated or local app URL: (unknown)',
      '- High-risk paths (findings here are never assumed touches=none): (none recorded)',
      '',
    ].join('\n'));
  }
  if (!existsSync(historyFile)) writeFileSync(historyFile, HISTORY_COLS.join('\t') + '\n');
  if (!existsSync(overridesFile)) writeFileSync(overridesFile, OVERRIDE_COLS.join('\t') + '\n');
  console.log(`memory ready in ${memoryDir}: MEMORY.md, history.tsv, overrides.tsv (commit this folder)`);
  process.exit(0);
}

if (!existsSync(memoryDir)) reject(`${memoryDir} does not exist; run init first`);

if (cmd === 'record') {
  const runDir = rest.find((a) => !a.startsWith('--') && a !== flag(rest, 'sha') && a !== flag(rest, 'today'));
  const sha = flag(rest, 'sha');
  if (!runDir) reject('record needs a run directory');
  if (!sha) reject('record needs --sha <current head>; a posture without its sha is not memory');
  const runId = basename(resolve(runDir));
  if (readTsv(historyFile, HISTORY_COLS).some((h) => h.run_id === runId)) {
    reject(`run ${runId} is already in history; a rerun goes to a new run directory`);
  }
  const run = spawnSync(process.execPath, [CHECKER, runDir, '--sha', sha], { encoding: 'utf8' });
  if (run.status === 2) {
    process.stderr.write(run.stderr);
    reject('the ledger broke its contract; nothing was remembered');
  }
  const posture = run.status === 0 ? 'ready' : 'HOLD';
  const rules = [...run.stdout.matchAll(/^HOLD (R\d+):/gm)].map((m) => m[1]);
  const open = readTsv(join(runDir, 'findings.tsv'), FINDING_COLS).filter(blocking).map((f) => f.id);
  appendTsv(historyFile, HISTORY_COLS, {
    run_id: runId, git_sha: sha, recorded_at: today, posture,
    rules: rules.join(',') || '-', open_blockers: open.join(',') || '-',
  });
  console.log(`remembered ${runId}: ${posture}${rules.length ? ` (${rules.join(', ')})` : ''}, ${open.length} open blocker(s)`);
  process.exit(0);
}

if (cmd === 'recall') {
  const history = readTsv(historyFile, HISTORY_COLS);
  const runDir = flag(rest, 'run');
  const overrides = readTsv(overridesFile, OVERRIDE_COLS);
  if (!history.length) {
    console.log('Last run: none remembered. This is the first gated run for this repo.');
  } else {
    const last = history[history.length - 1];
    const prevOpen = last.open_blockers === '-' ? [] : last.open_blockers.split(',');
    console.log(`Last run: ${last.run_id} on ${last.recorded_at} at ${last.git_sha.slice(0, 12)}, posture ${last.posture}` +
      (last.rules !== '-' ? ` (${last.rules})` : '') + `, ${prevOpen.length} open blocker(s)` +
      (prevOpen.length ? `: ${prevOpen.join(', ')}` : ''));
    if (runDir) {
      const now = readTsv(join(runDir, 'findings.tsv'), FINDING_COLS);
      const byId = new Map(now.map((f) => [f.id, f]));
      const fixed = prevOpen.filter((id) => byId.get(id)?.remediation === 'fixed-verified');
      const still = prevOpen.filter((id) => byId.has(id) && blocking(byId.get(id)));
      const unreported = prevOpen.filter((id) => !byId.has(id));
      const other = prevOpen.filter((id) => byId.has(id) && !fixed.includes(id) && !still.includes(id));
      const fresh = now.filter((f) => blocking(f) && !prevOpen.includes(f.id)).map((f) => f.id);
      console.log(`Since then: ${fixed.length} fixed and verified${fixed.length ? ` (${fixed.join(', ')})` : ''}, ` +
        `${still.length} still open${still.length ? ` (${still.join(', ')})` : ''}, ` +
        `${fresh.length} new${fresh.length ? ` (${fresh.join(', ')})` : ''}.`);
      for (const id of other) console.log(`CHANGED: ${id} is now ${byId.get(id).remediation}, not a fix; see the ledger row.`);
      for (const id of unreported) {
        console.log(`NOT RE-REPORTED: ${id} was open last run and is missing from this ledger. Missing is not fixed: ` +
          'rerun the lane that raised it, or record it fixed-verified with evidence.');
      }
    }
  }
  const live = overrides.filter((o) => o.expires >= today);
  const lapsed = overrides.filter((o) => o.expires < today);
  for (const o of live) console.log(`OVERRIDE: ${o.finding_id} accepted by ${o.accepted_by} until ${o.expires}: ${o.reason}`);
  for (const o of lapsed) console.log(`OVERRIDE EXPIRED: ${o.finding_id} (accepted by ${o.accepted_by}, expired ${o.expires}) blocks again.`);
  process.exit(0);
}

if (cmd === 'accept') {
  const runDir = flag(rest, 'run');
  const id = flag(rest, 'id');
  const by = flag(rest, 'by');
  const reason = flag(rest, 'reason');
  const expires = flag(rest, 'expires');
  const file = flag(rest, 'file');
  const repo = flag(rest, 'repo') ?? '.';
  if (!runDir || !id) reject('accept needs --run <run-dir> and --id <finding-id>: an override binds to a recorded finding');
  if (!by) reject('--by is required; acceptance is never inferred');
  if (!reason) reject('--reason is required; the next run shows it to whoever reads the report');
  if (!expires || !DATE.test(expires)) reject('--expires YYYY-MM-DD is required; an override that never ends is a buried finding');
  if (expires < today) reject(`--expires ${expires} is already past`);
  if (daysBetween(today, expires) > MAX_DAYS) reject(`--expires is more than ${MAX_DAYS} days away; renew it instead`);
  const finding = readTsv(join(runDir, 'findings.tsv'), FINDING_COLS).find((f) => f.id === id);
  if (!finding) reject(`${id} is not in ${runDir}/findings.tsv`);
  if (finding.remediation === 'fixed-verified') reject(`${id} is already fixed-verified; there is nothing to accept`);
  const hash = file ? fileHash(repo, file) : null;
  if (file && !hash) reject(`--file ${file} does not exist in ${repo}`);
  const overrides = readTsv(overridesFile, OVERRIDE_COLS).filter((o) => o.finding_id !== id);
  overrides.push({
    finding_id: id, fingerprint: fingerprint(finding), file: file ?? '-', file_sha256: hash ?? '-',
    accepted_by: clean(by), accepted_at: today, expires, reason: clean(reason),
  });
  if (overrides.some((o) => OVERRIDE_COLS.some((c) => String(o[c]).includes('\t')))) reject('a field contains a tab');
  writeTsv(overridesFile, OVERRIDE_COLS, overrides);
  console.log(`override remembered: ${id} accepted by ${clean(by)} until ${expires}` +
    (file ? `, void if ${file} changes` : '') + '. It shows on every run until then and blocks again after.');
  process.exit(0);
}

if (cmd === 'apply') {
  const runDir = rest.find((a) => !a.startsWith('--') && a !== flag(rest, 'repo') && a !== flag(rest, 'today'));
  const repo = flag(rest, 'repo') ?? '.';
  if (!runDir) reject('apply needs a run directory');
  const findingsFile = join(runDir, 'findings.tsv');
  const findings = readTsv(findingsFile, FINDING_COLS);
  const overrides = readTsv(overridesFile, OVERRIDE_COLS);
  const byId = new Map(overrides.map((o) => [o.finding_id, o]));
  let changed = false;
  for (const f of findings) {
    const o = byId.get(f.id);
    if (!o) {
      if (f.remediation === 'accepted-risk') {
        console.log(`UNREMEMBERED: ${f.id} is accepted-risk in the ledger with no override in memory; ` +
          'it has no expiry. Record it with accept so it ends.');
      }
      continue;
    }
    let why = null;
    if (o.expires < today) why = `expired ${o.expires}`;
    else if (o.fingerprint !== fingerprint(f)) why = 'the finding changed (route, severity, lane or touches)';
    else if (o.file !== '-' && fileHash(repo, o.file) !== o.file_sha256) why = `${o.file} changed since it was accepted`;
    if (why) {
      console.log(`OVERRIDE VOID: ${f.id} (accepted by ${o.accepted_by}) no longer applies: ${why}. It counts as ${f.remediation}.`);
      continue;
    }
    if (f.remediation === 'fixed-verified') {
      console.log(`OVERRIDE UNUSED: ${f.id} is fixed-verified; the override can be dropped.`);
      continue;
    }
    f.remediation = 'accepted-risk';
    f.accepted_by = clean(`${o.accepted_by} ${o.accepted_at} until ${o.expires}`);
    changed = true;
    console.log(`OVERRIDDEN: ${f.id} non-blocking until ${o.expires}, accepted by ${o.accepted_by}: ${o.reason}`);
  }
  if (changed) writeTsv(findingsFile, FINDING_COLS, findings);
  process.exit(0);
}

reject(usage);
