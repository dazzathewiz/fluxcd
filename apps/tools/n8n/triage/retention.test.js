'use strict';
// Run with: node --test apps/tools/n8n/triage/
// Execution history and run-log retention: what n8n saves and for how long,
// and the heartbeat's once-a-day prune of triage.runs and triage.watch_runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./poll-harness.js');

const N8N = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(N8N, p), 'utf8');
const wf = (f) => JSON.parse(read(`workflows/${f}`));
const BEAT = wf('triage-heartbeat.json');
const SCHEMA = read('triage/schema.sql');
const PRUNE = SCHEMA.slice(SCHEMA.indexOf('CREATE OR REPLACE FUNCTION triage.prune_runs()')).split(/\n\$\$;\n/)[0];
const statements = (sql) => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');

test('n8n prunes execution history after 7 days, at most 2000 kept', () => {
  const env = read('configmap-env.yaml');
  assert.match(env, /^ {2}EXECUTIONS_DATA_PRUNE: "true"$/m);
  assert.match(env, /^ {2}EXECUTIONS_DATA_MAX_AGE: "168"$/m);
  assert.match(env, /^ {2}EXECUTIONS_DATA_PRUNE_MAX_COUNT: "2000"$/m);
});

test('the watcher and the heartbeat save failed executions only; the poll saves as before', () => {
  for (const f of ['triage-watch.json', 'triage-heartbeat.json']) {
    const s = wf(f).settings;
    assert.equal(s.saveDataSuccessExecution, 'none', f);
    assert.equal(s.saveDataErrorExecution, 'all', f);
    assert.equal(s.saveManualExecutions, undefined, `${f}: manual runs keep the instance default`);
  }
  const poll = wf('triage-poll.json').settings;
  for (const k of ['saveDataSuccessExecution', 'saveDataErrorExecution', 'saveManualExecutions']) assert.equal(poll[k], undefined, k);
});

test('Retention: a second trigger branch, below the ping chain so v1 runs it last, with nothing after it', () => {
  const n = h.nodeOf(BEAT, 'Retention');
  assert.equal(n.type, 'n8n-nodes-base.postgres');
  assert.equal(n.parameters.operation, 'executeQuery');
  assert.equal(n.credentials.postgres.id, 'triagePostgres01', 'logs in as the triage role');
  const from = BEAT.connections['Every 30 minutes'].main[0].map((l) => l.node);
  assert.deepEqual(from, ['Record last success', 'Retention', 'Merge stats']);
  assert.ok(n.position[1] > h.nodeOf(BEAT, 'Record last success').position[1], 'v1 runs branches top to bottom');
  assert.equal(BEAT.connections.Retention, undefined);
});

// P4c: the merge-stats row. Report only: nothing reads it to alert.
test('Merge stats: a third branch, last, that upserts the merge-stats row at most once a day', () => {
  const n = h.nodeOf(BEAT, 'Merge stats');
  assert.equal(n.type, 'n8n-nodes-base.postgres');
  assert.equal(n.credentials.postgres.id, 'triagePostgres01', 'logs in as the triage role');
  assert.ok(n.position[1] > h.nodeOf(BEAT, 'Retention').position[1], 'runs after Retention');
  assert.equal(BEAT.connections['Merge stats'], undefined, 'nothing after it');
  const q = statements(n.parameters.query);
  assert.equal(q, [
    'INSERT INTO triage.heartbeat AS h (name, last_success, checked, detail)',
    "VALUES ('merge-stats', now(), now(), triage.merge_stats())",
    'ON CONFLICT (name) DO UPDATE',
    '  SET last_success = excluded.last_success, checked = excluded.checked, detail = excluded.detail',
    "  WHERE h.last_success IS NULL OR h.last_success <= now() - interval '1 day'",
    'RETURNING h.name;',
  ].join('\n'));
  // Nothing alerts on it: the ping payload and the poll heartbeat never read the row.
  assert.ok(!/merge-stats|merge_stats/.test(h.nodeOf(BEAT, 'Ping payload').parameters.jsCode));
  assert.ok(!/merge-stats|merge_stats/.test(h.nodeOf(BEAT, 'Record last success').parameters.query));
});

test('merge_stats: read-only functions over merges, watches and reverts, for 7 and 30 days, with a pinned search_path', () => {
  const fn = (name) => SCHEMA.slice(SCHEMA.indexOf(`CREATE OR REPLACE FUNCTION triage.${name}(`)).split(/\n\$\$;\n/)[0];
  const win = fn('merge_stats_window');
  assert.match(win, /^CREATE OR REPLACE FUNCTION triage\.merge_stats_window\(p_days integer\) RETURNS jsonb\nLANGUAGE sql STABLE SET search_path = pg_catalog, triage\n/);
  assert.ok(!/SECURITY DEFINER/.test(win), 'runs as the caller: the triage role reads these tables already');
  assert.ok(!/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/.test(win), 'read-only');
  assert.deepEqual(Array.from(new Set(win.match(/triage\.\w+/g))).sort(), ['triage.merge_stats_window', 'triage.merges', 'triage.reverts', 'triage.watches']);
  assert.match(win, /ARRAY\['class', 'package', 'model', 'approval', 'revert', 'test'\]/);
  assert.match(win, /WHERE path <> 'approval'/, 'approval counts as a person deciding');
  assert.match(fn('merge_stats'), /jsonb_build_object\('7d', triage\.merge_stats_window\(7\), '30d', triage\.merge_stats_window\(30\)\)/);
});

test('Retention: the once-a-day gate claims the retention row and prunes only when it got the claim', () => {
  const q = statements(h.nodeOf(BEAT, 'Retention').parameters.query);
  // The claim: insert on the first run, then update only when a day has passed.
  assert.match(q, /INSERT INTO triage\.heartbeat AS h \(name, last_success, checked\)\n\s+VALUES \('retention', now\(\), now\(\)\)/);
  assert.match(q, /ON CONFLICT \(name\) DO UPDATE\n\s+SET last_success = excluded\.last_success, checked = excluded\.checked\n\s+WHERE h\.last_success IS NULL OR h\.last_success <= now\(\) - interval '1 day'\n\s+RETURNING h\.name/);
  // The prune is evaluated once per claimed row, so no claim means no call.
  assert.match(q, /\nSELECT name, triage\.prune_runs\(\) AS deleted FROM claim;$/);
  assert.equal((q.match(/prune_runs/g) || []).length, 1);
  // It writes only its own heartbeat row and deletes nothing itself.
  assert.ok(!/\b(DELETE|TRUNCATE)\b|\bUPDATE triage\./.test(q), q);
  assert.ok(!/'triage-poll'/.test(q), 'leaves the poll heartbeat row alone');
});

test('prune_runs: a definer function with a pinned search_path and no parameters', () => {
  assert.match(PRUNE, /^CREATE OR REPLACE FUNCTION triage\.prune_runs\(\) RETURNS jsonb\nLANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage\n/);
  assert.match(SCHEMA, /every statement must be idempotent/, 'CREATE OR REPLACE re-runs on every pod start');
});

test('prune_runs: deletes runs and watch_runs over 90 days old, and render requests, model results and jobs, and gone dashboard items over 30, nothing else, and returns the counts', () => {
  const body = statements(PRUNE);
  const deletes = body.match(/DELETE FROM [\w.]+[^;]*;/g);
  assert.deepEqual(deletes, [
    "DELETE FROM triage.runs WHERE started < now() - interval '90 days';",
    "DELETE FROM triage.watch_runs WHERE started < now() - interval '90 days';",
    "DELETE FROM triage.render_requests WHERE requested < now() - interval '30 days';",
    "DELETE FROM triage.model_results WHERE received < now() - interval '30 days';",
    "DELETE FROM triage.model_jobs WHERE created < now() - interval '30 days';",
    "DELETE FROM triage.dashboard_items WHERE state = 'gone' AND last_changed < now() - interval '30 days';",
  ]);
  assert.ok(!/\b(TRUNCATE|UPDATE|INSERT)\b/.test(body), 'no other write');
  assert.ok(!/\b(watches|verdicts|publications)\b/.test(body), 'leaves watches, verdicts and publications alone');
  assert.match(body, /GET DIAGNOSTICS runs_deleted = ROW_COUNT;[\s\S]*GET DIAGNOSTICS watch_runs_deleted = ROW_COUNT;[\s\S]*GET DIAGNOSTICS render_requests_deleted = ROW_COUNT;[\s\S]*GET DIAGNOSTICS model_results_deleted = ROW_COUNT;[\s\S]*GET DIAGNOSTICS model_jobs_deleted = ROW_COUNT;[\s\S]*GET DIAGNOSTICS dashboard_items_deleted = ROW_COUNT;/);
  assert.match(body, /RAISE LOG 'triage\.prune_runs: deleted % runs, % watch_runs, % render_requests, % model_results, % model_jobs, % dashboard_items',\n\s+runs_deleted, watch_runs_deleted, render_requests_deleted, model_results_deleted, model_jobs_deleted, dashboard_items_deleted;/);
  assert.match(body, /RETURN jsonb_build_object\('runs', runs_deleted, 'watch_runs', watch_runs_deleted, 'render_requests', render_requests_deleted,\n\s+'model_results', model_results_deleted, 'model_jobs', model_jobs_deleted, 'dashboard_items', dashboard_items_deleted\);/);
});

test('renders go with their request: the FK cascades, so pruning a request prunes both renders', () => {
  const table = SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS triage.renders (')).split(/\n\);/)[0];
  assert.match(table, /request_id\s+bigint NOT NULL REFERENCES triage\.render_requests \(id\) ON DELETE CASCADE,/);
  assert.match(table, /CONSTRAINT renders_request_side_key UNIQUE \(request_id, side\)/);
  assert.match(SCHEMA, /CONSTRAINT render_requests_key UNIQUE \(repo, pr, head_sha, path, release\)/);
});

test('rows that point at a pruned run keep their own data: the run_id FKs are ON DELETE SET NULL', () => {
  const fk = /run_id\s+bigint REFERENCES triage\.runs \(id\) ON DELETE SET NULL,/g;
  const table = (name) => SCHEMA.slice(SCHEMA.indexOf(`CREATE TABLE IF NOT EXISTS triage.${name} (`)).split(/\n\);/)[0];
  assert.match(table('verdicts'), fk);
  fk.lastIndex = 0;
  assert.match(table('publications'), fk);
  // watches.run_id is the watcher run, with no FK: pruning leaves it dangling, not deleted.
  assert.match(table('watches'), /\n\s+run_id\s+bigint,\n/);
  assert.ok(!/REFERENCES triage\.watch_runs/.test(SCHEMA), 'nothing references watch_runs');
});
