'use strict';
// Run with: node --test apps/tools/n8n/triage/
// The local-model queue's SQL against a real Postgres. Skipped unless
// TRIAGE_TEST_PG=1 names a scratch database through the usual PG* variables
// (a superuser login, on a database nothing else uses). It applies schema.sql
// and roles.sql twice, then calls the definer functions as the triage role:
//   createdb triage_test && TRIAGE_TEST_PG=1 PGDATABASE=triage_test node --test apps/tools/n8n/triage/model-db.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const HERE = __dirname;
const ON = process.env.TRIAGE_TEST_PG === '1';
const skip = ON ? false : 'set TRIAGE_TEST_PG=1 and PG* for a scratch Postgres';
const PW = { TRIAGE_DB_PASSWORD: 'a'.repeat(40), TRIAGE_RENDER_DB_PASSWORD: 'b'.repeat(40), TRIAGE_MERGE_DB_PASSWORD: 'c'.repeat(40) };
const env = (user) => Object.assign({}, process.env, PW, { PGOPTIONS: '-c client_min_messages=warning' }, user ? { PGUSER: user, PGPASSWORD: PW.TRIAGE_DB_PASSWORD } : {});

// One psql call; returns the first column of each row.
function psql(sql, user) {
  return execFileSync('psql', ['-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', '-c', sql], { env: env(user), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .split('\n').filter((l) => l !== '');
}
const one = (sql, user) => JSON.parse(psql(sql, user)[0]);
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const SHA = (c) => c.repeat(40);
const PSHA = (c) => c.repeat(64);

function sync(obj, tries) {
  return one(`SELECT triage.model_queue_sync(${q(JSON.stringify(obj))}::jsonb, ${tries || 3})`, 'triage');
}
function claim(max, device) {
  return one(`SELECT triage.model_claim(${q(device || 'test')}, ${max}, 30, 3)`, 'triage');
}
const job = (pr, c, extra) => Object.assign({ repo: 'o/r', pr, head_sha: SHA(c), payload_sha: PSHA(c), payload: `payload ${pr}`, truncated: false }, extra || {});

test('schema.sql and roles.sql apply twice in a row', { skip }, () => {
  for (let i = 0; i < 2; i++) {
    const out = execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', path.join(HERE, 'schema.sql'), '-f', path.join(HERE, 'roles.sql')], { env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /triage role ready/);
  }
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
});

test('the triage role reads the model tables and writes them only through the functions', { skip }, () => {
  const can = (what) => psql(`SELECT ${what}`)[0] === 't';
  assert.ok(can("has_table_privilege('triage', 'triage.model_jobs', 'SELECT')"));
  assert.ok(can("has_table_privilege('triage', 'triage.model_results', 'SELECT')"));
  for (const p of ['INSERT', 'UPDATE', 'DELETE']) {
    assert.ok(!can(`has_table_privilege('triage', 'triage.model_jobs', '${p}')`), p);
    assert.ok(!can(`has_table_privilege('triage', 'triage.model_results', '${p}')`), p);
  }
  for (const role of ['triage_render', 'triage_merge']) {
    assert.ok(!can(`has_function_privilege('${role}', 'triage.model_claim(text, integer, integer, integer)', 'EXECUTE')`), role);
    assert.ok(!can(`has_function_privilege('${role}', 'triage.model_queue_sync(jsonb, integer)', 'EXECUTE')`), role);
  }
  assert.throws(() => psql("INSERT INTO triage.model_jobs (repo, pr, head_sha, payload_sha, payload, truncated) VALUES ('o/r', 1, 'x', 'y', 'z', false)", 'triage'), /permission denied/);
});

test('enqueue: one job per (repo, pr, head_sha, payload_sha); a repeat changes nothing', { skip }, () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  assert.deepEqual(sync({ enqueue: [job(1, 'a'), job(2, 'b')] }), { outcomes: 0, superseded: 0, enqueued: 2, failed: 0 });
  assert.equal(sync({ enqueue: [job(1, 'a')] }).enqueued, 0);
  assert.deepEqual(psql("SELECT pr || ':' || status || ':' || attempts FROM triage.model_jobs ORDER BY id"), ['1:pending:0', '2:pending:0']);
});

test('claim: two claims at once never return the same job', { skip }, async () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  sync({ enqueue: [job(1, 'a'), job(2, 'b'), job(3, 'c'), job(4, 'd')] });
  // A holds its claim open while B claims.
  const a = spawn('psql', ['-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1'], { env: env('triage') });
  let aOut = '';
  a.stdout.on('data', (d) => { aOut += d; });
  a.stdin.write("BEGIN;\nSELECT triage.model_claim('a', 2, 30, 3);\nSELECT pg_sleep(1.5);\nCOMMIT;\n");
  a.stdin.end();
  await new Promise((r) => setTimeout(r, 400));
  const b = claim(3, 'b');
  await new Promise((r) => a.on('close', r));
  const aClaim = JSON.parse(aOut.split('\n').find((l) => l.startsWith('{')));
  const aIds = aClaim.jobs.map((j) => j.id);
  const bIds = b.jobs.map((j) => j.id);
  assert.equal(aIds.length, 2);
  assert.equal(bIds.length, 2, 'B gets the two A did not lock');
  assert.deepEqual(aIds.filter((id) => bIds.includes(id)), []);
  assert.notEqual(aClaim.lease_token, b.lease_token);
  assert.match(b.lease_token, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(b.jobs[0]).sort(), ['head_sha', 'id', 'payload', 'pr']);
  assert.deepEqual(claim(3), { jobs: [], lease_token: null }, 'nothing left');
});

test('claim: an expired lease is claimed again and its attempts rise; none past model_max_attempts', { skip }, () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  sync({ enqueue: [job(1, 'a')] });
  const first = claim(1);
  assert.equal(first.jobs.length, 1);
  assert.deepEqual(claim(1).jobs, [], 'a live lease is not claimed');
  psql("UPDATE triage.model_jobs SET lease_expires = now() - interval '1 minute'");
  const second = claim(1);
  assert.deepEqual(second.jobs.map((j) => j.id), first.jobs.map((j) => j.id));
  assert.notEqual(second.lease_token, first.lease_token);
  assert.deepEqual(psql('SELECT attempts FROM triage.model_jobs'), ['2']);
  psql("UPDATE triage.model_jobs SET lease_expires = now() - interval '1 minute'");
  claim(1);
  assert.deepEqual(psql('SELECT attempts FROM triage.model_jobs'), ['3']);
  psql("UPDATE triage.model_jobs SET lease_expires = now() - interval '1 minute'");
  assert.deepEqual(claim(1).jobs, [], 'attempts exhausted: not claimed again');
  // The poll fails it and records escalate.
  assert.equal(sync({}, 3).failed, 1);
  assert.deepEqual(psql("SELECT status FROM triage.model_jobs"), ['failed']);
  assert.deepEqual(psql("SELECT valid || ':' || reject_reason || ':' || outcome FROM triage.model_results"), ['false:attempts-exhausted:escalate']);
});

test('heartbeat extends a live lease only', { skip }, () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  sync({ enqueue: [job(1, 'a')] });
  const c = claim(1);
  psql("UPDATE triage.model_jobs SET lease_expires = now() + interval '1 minute'");
  assert.deepEqual(one(`SELECT triage.model_heartbeat(${q(c.lease_token)}, 30)`, 'triage'), { ok: true });
  assert.deepEqual(psql("SELECT lease_expires > now() + interval '29 minutes' FROM triage.model_jobs"), ['t']);
  assert.deepEqual(one(`SELECT triage.model_heartbeat('nope', 30)`, 'triage'), { ok: false });
  psql("UPDATE triage.model_jobs SET lease_expires = now() - interval '1 minute'");
  assert.deepEqual(one(`SELECT triage.model_heartbeat(${q(c.lease_token)}, 30)`, 'triage'), { ok: false });
});

test('submit: a valid result finishes the job; the lease is checked again under the lock', { skip }, () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  sync({ enqueue: [job(1, 'a'), job(2, 'b')] });
  const c = claim(2);
  const [j1, j2] = c.jobs;
  const submit = (id, token, valid, why) => one(`SELECT triage.model_submit(${id}, ${q(token)}, 'm', 'd', 'low', 0.9, '[{"code":"x","evidence":"y","kept":true}]'::jsonb, 's', ${valid}, ${why ? q(why) : 'NULL'}, NULL)`, 'triage');
  assert.deepEqual(submit(j1.id, c.lease_token, true, null), { accepted: true, reason: null });
  assert.deepEqual(psql(`SELECT status || ':' || coalesce(lease_token, '-') FROM triage.model_jobs WHERE id = ${j1.id}`), ['done:-']);
  // The same lease again: the job is done, so it is stored as bad-lease.
  assert.deepEqual(submit(j1.id, c.lease_token, true, null), { accepted: false, reason: 'bad-lease' });
  // A hard reject is stored and leaves the job claimed.
  assert.deepEqual(submit(j2.id, c.lease_token, false, 'bad-schema'), { accepted: false, reason: 'bad-schema' });
  assert.deepEqual(psql(`SELECT status FROM triage.model_jobs WHERE id = ${j2.id}`), ['claimed']);
  // Validated while live, but the lease ran out before the store.
  psql(`UPDATE triage.model_jobs SET lease_expires = now() - interval '1 second' WHERE id = ${j2.id}`);
  assert.deepEqual(submit(j2.id, c.lease_token, true, null), { accepted: false, reason: 'bad-lease' });
  assert.deepEqual(psql(`SELECT status FROM triage.model_jobs WHERE id = ${j2.id}`), ['claimed']);
  assert.deepEqual(psql("SELECT valid || ':' || coalesce(reject_reason, '-') || ':' || repo || ':' || payload_sha FROM triage.model_results ORDER BY id"),
    [`true:-:o/r:${PSHA('a')}`, `false:bad-lease:o/r:${PSHA('a')}`, `false:bad-schema:o/r:${PSHA('b')}`, `false:bad-lease:o/r:${PSHA('b')}`]);
  assert.throws(() => submit(j2.id, c.lease_token, true, 'bad-schema'), /bad input/);
});

test('sync: supersede on a moved head, a new payload, a non-review head, and a closed PR; outcomes once', { skip }, () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  sync({ enqueue: [job(1, 'a'), job(2, 'b'), job(3, 'c'), job(4, 'd'), job(5, 'e')] });
  const r = sync({
    listed: [{ repo: 'o/r', open: [1, 2, 3, 5] }],
    seen: [
      { repo: 'o/r', pr: 1, head_sha: SHA('f'), known: false, payload_sha: null },
      { repo: 'o/r', pr: 2, head_sha: SHA('b'), known: true, payload_sha: PSHA('9') },
      { repo: 'o/r', pr: 3, head_sha: SHA('c'), known: true, payload_sha: null },
      { repo: 'o/r', pr: 5, head_sha: SHA('e'), known: false, payload_sha: null },
    ],
    enqueue: [job(2, 'b', { payload_sha: PSHA('9'), payload: 'new body' })],
  });
  assert.deepEqual(r, { outcomes: 0, superseded: 4, enqueued: 1, failed: 0 });
  assert.deepEqual(psql("SELECT pr || ':' || status FROM triage.model_jobs ORDER BY id"),
    ['1:superseded', '2:superseded', '3:superseded', '4:superseded', '5:pending', '2:pending']);
  // Outcomes: recorded once, only on rows with none.
  const id = claim(1).jobs[0].id;
  psql(`INSERT INTO triage.model_results (job_id, valid) VALUES (${id}, true)`);
  assert.equal(sync({ outcomes: [{ id: 1, outcome: 'merge' }] }).outcomes, 1);
  assert.equal(sync({ outcomes: [{ id: 1, outcome: 'escalate' }] }).outcomes, 0);
  assert.deepEqual(psql('SELECT outcome FROM triage.model_results'), ['merge']);
});

test('prune_runs removes model results and jobs over 30 days old', { skip }, () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  sync({ enqueue: [job(1, 'a'), job(2, 'b')] });
  psql("UPDATE triage.model_jobs SET created = now() - interval '31 days' WHERE pr = 1");
  psql("INSERT INTO triage.model_results (job_id, valid, received) VALUES (1, true, now() - interval '31 days'), (2, true, now())");
  const out = one('SELECT triage.prune_runs()', 'triage');
  assert.equal(out.model_results, 1);
  assert.equal(out.model_jobs, 1);
  assert.deepEqual(psql('SELECT pr FROM triage.model_jobs'), ['2']);
});

// ------------------------------------------------- P4c: resolve, the current payload, merges, merge_stats

const startRunExpr = (alias) => {
  const sql = require('../workflows/triage-poll.json').nodes.find((n) => n.name === 'Start run').parameters.query;
  const end = sql.indexOf(`) AS ${alias}`);
  // The expression starts at the "(SELECT" that opens the line the alias closes.
  let depth = 0;
  for (let i = end; i >= 0; i--) {
    if (sql[i] === ')') depth++;
    if (sql[i] === '(') { depth--; if (depth === 0) return sql.slice(i, end + 1); }
  }
  throw new Error(`no ${alias}`);
};

test('submit: resolve is stored as given (an array of up to 3), else NULL', { skip }, () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  sync({ enqueue: [job(1, 'a'), job(2, 'b'), job(3, 'c')] });
  const c = claim(3);
  const submit = (id, resolve) => one(`SELECT triage.model_submit(${id}, ${q(c.lease_token)}, 'm', 'd', 'low', 0.9, '[]'::jsonb, 's', true, NULL, ${resolve === null ? 'NULL' : `${q(JSON.stringify(resolve))}::jsonb`})`, 'triage');
  submit(c.jobs[0].id, ['Check the token.', 'Then the app.']);
  submit(c.jobs[1].id, null);
  submit(c.jobs[2].id, ['a', 'b', 'c', 'd']);
  assert.deepEqual(psql('SELECT coalesce(resolve::text, \'-\') FROM triage.model_results ORDER BY id'), ['["Check the token.", "Then the app."]', '-', '-']);
  // Exactly one model_submit, with the eleventh argument, and the same grants.
  assert.deepEqual(psql("SELECT pg_get_function_identity_arguments(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'triage' AND p.proname = 'model_submit'"),
    ['p_job_id bigint, p_lease_token text, p_model text, p_model_digest text, p_verdict text, p_confidence double precision, p_reasons jsonb, p_summary text, p_valid boolean, p_reject_reason text, p_resolve jsonb']);
});

test('Start run model_heads: a merge result on payload A and a pending job on payload B give B, with no result', { skip }, () => {
  psql('TRUNCATE triage.model_results, triage.model_jobs RESTART IDENTITY');
  sync({ enqueue: [job(1, 'a')] });
  const c = claim(1);
  one(`SELECT triage.model_submit(${c.jobs[0].id}, ${q(c.lease_token)}, 'm', 'd', 'low', 0.95, '[]'::jsonb, 's', true, NULL, NULL)`, 'triage');
  const heads = () => one(`SELECT ${startRunExpr('model_heads')}`, 'triage');
  let h = heads()[`o/r#1@${SHA('a')}`];
  assert.deepEqual([h.job.status, h.result.verdict, h.result.payload_sha], ['done', 'low', PSHA('a')]);
  // The same head, a new payload (an edited PR body): the latest job is B.
  sync({ seen: [{ repo: 'o/r', pr: 1, head_sha: SHA('a'), known: true, payload_sha: PSHA('9') }], listed: [{ repo: 'o/r', open: [1] }],
    enqueue: [job(1, 'a', { payload_sha: PSHA('9'), payload: 'B' })] });
  h = heads()[`o/r#1@${SHA('a')}`];
  assert.deepEqual([h.job.payload_sha, h.job.status, h.result], [PSHA('9'), 'pending', null]);
  // A rejected row (bad-schema) is not a result; evidence-not-found is.
  const c2 = claim(1);
  one(`SELECT triage.model_submit(${c2.jobs[0].id}, ${q(c2.lease_token)}, 'm', 'd', 'low', 0.95, '[]'::jsonb, 's', false, 'bad-schema', NULL)`, 'triage');
  assert.equal(heads()[`o/r#1@${SHA('a')}`].result, null);
  one(`SELECT triage.model_submit(${c2.jobs[0].id}, ${q(c2.lease_token)}, 'm', 'd', 'low', 0.95, '[]'::jsonb, 's', false, 'evidence-not-found', NULL)`, 'triage');
  h = heads()[`o/r#1@${SHA('a')}`];
  assert.deepEqual([h.job.status, h.result.valid, h.result.payload_sha], ['done', false, PSHA('9')]);
});

test('merges: the CHECK takes model; a model row then fails the older CHECK (fix forward, never revert)', { skip }, () => {
  psql('TRUNCATE triage.merges RESTART IDENTITY');
  for (const p of ['class', 'approval', 'test', 'revert', 'package', 'model']) psql(`INSERT INTO triage.merges (repo, pr, head_sha, merge_sha, path, merged_by) VALUES ('o/r', 1, 'h', ${q(`m-${p}`)}, ${q(p)}, 'x')`);
  assert.throws(() => psql("INSERT INTO triage.merges (repo, pr, head_sha, merge_sha, path, merged_by) VALUES ('o/r', 1, 'h', 'm-x', 'other', 'x')"), /merges_path_check/);
  // The constraint before this change, re-added over a table with a model row.
  assert.throws(() => psql(`BEGIN; ALTER TABLE triage.merges DROP CONSTRAINT merges_path_check;
    ALTER TABLE triage.merges ADD CONSTRAINT merges_path_check CHECK (path IN ('class', 'approval', 'test', 'revert', 'package')); COMMIT;`), /merges_path_check/);
  psql('ROLLBACK');
  assert.equal(psql("SELECT count(*) FROM triage.merges WHERE path = 'model'")[0], '1');
  // triage_merge: SELECT on the model tables and nothing else there.
  const can = (what) => psql(`SELECT ${what}`)[0] === 't';
  for (const t of ['model_jobs', 'model_results']) {
    assert.ok(can(`has_table_privilege('triage_merge', 'triage.${t}', 'SELECT')`), t);
    for (const p of ['INSERT', 'UPDATE', 'DELETE']) assert.ok(!can(`has_table_privilege('triage_merge', 'triage.${t}', '${p}')`), `${t} ${p}`);
  }
  assert.ok(!can("has_function_privilege('triage_merge', 'triage.model_submit(bigint, text, text, text, text, double precision, jsonb, text, boolean, text, jsonb)', 'EXECUTE')"));
  psql('TRUNCATE triage.merges RESTART IDENTITY');
});

test('merge_stats: 7- and 30-day merges per path, human merges, the share without a person, reverts and failed watches', { skip }, () => {
  psql('TRUNCATE triage.merges, triage.watches, triage.reverts RESTART IDENTITY');
  const merge = (n, p, days) => psql(`INSERT INTO triage.merges (repo, pr, head_sha, merge_sha, path, merged_by, merged_at) VALUES ('o/r', ${n}, 'h', 'm${n}', ${q(p)}, 'dtw-pr-merger[bot]', now() - interval '${days} days')`);
  const watch = (n, by, status, days) => psql(`INSERT INTO triage.watches (repo, pr, merge_sha, merged_at, merged_by, status) VALUES ('o/r', ${n}, 'm${n}', now() - interval '${days} days', ${q(by)}, ${q(status)})`);
  merge(1, 'class', 1); watch(1, 'dtw-pr-merger[bot]', 'ok', 1);
  merge(2, 'model', 2); watch(2, 'dtw-pr-merger[bot]', 'failed', 2);
  merge(3, 'approval', 3); watch(3, 'dtw-pr-merger[bot]', 'ok', 3);
  merge(4, 'package', 20); watch(4, 'dtw-pr-merger[bot]', 'timeout', 20);
  merge(5, 'class', 40);
  watch(6, 'owner', 'ok', 1); watch(7, 'owner', 'failed', 10); watch(8, 'someone', 'ok', 5);
  psql("INSERT INTO triage.reverts (repo, pr, merge_sha, revert_pr, created_at, merged_at) VALUES ('o/r', 2, 'm2', 9, now() - interval '1 day', now() - interval '1 day')");
  const s = one('SELECT triage.merge_stats()', 'triage');
  assert.deepEqual(s['7d'].paths, { class: 1, package: 0, model: 1, approval: 1, revert: 0, test: 0 });
  assert.deepEqual(s['7d'].human, { total: 2, by_merged_by: { owner: 1, someone: 1 } });
  assert.deepEqual([s['7d'].merges, s['7d'].without_human, s['7d'].share_without_human], [5, 2, 0.4]);
  assert.deepEqual(s['7d'].reverts, { opened: 1, merged: 1 });
  assert.deepEqual(s['7d'].watches.model, { failed: 1, timeout: 0 });
  assert.deepEqual(s['30d'].paths, { class: 1, package: 1, model: 1, approval: 1, revert: 0, test: 0 });
  assert.deepEqual(s['30d'].human, { total: 3, by_merged_by: { owner: 2, someone: 1 } });
  assert.deepEqual([s['30d'].merges, s['30d'].without_human, s['30d'].share_without_human], [7, 3, 0.429]);
  assert.deepEqual([s['30d'].watches.package, s['30d'].watches.human], [{ failed: 0, timeout: 1 }, { failed: 1, timeout: 0 }]);
  // Report only: no write right comes with it, and only triage may call it.
  assert.equal(psql("SELECT provolatile FROM pg_proc WHERE oid = 'triage.merge_stats()'::regprocedure")[0], 's');
  assert.equal(psql("SELECT prosecdef FROM pg_proc WHERE oid = 'triage.merge_stats_window(integer)'::regprocedure")[0], 'f');
  for (const r of ['triage_merge', 'triage_render']) assert.equal(psql(`SELECT has_function_privilege('${r}', 'triage.merge_stats()', 'EXECUTE')`)[0], 'f', r);
  // The heartbeat row, at most once a day.
  const sql = require('../workflows/triage-heartbeat.json').nodes.find((n) => n.name === 'Merge stats').parameters.query;
  psql("DELETE FROM triage.heartbeat WHERE name = 'merge-stats'");
  assert.deepEqual(psql(sql, 'triage'), ['merge-stats']);
  assert.deepEqual(psql(sql, 'triage'), [], 'a second run the same day writes nothing');
  assert.equal(one("SELECT detail FROM triage.heartbeat WHERE name = 'merge-stats'")['7d'].merges, 5);
  psql('TRUNCATE triage.merges, triage.watches, triage.reverts RESTART IDENTITY');
});
