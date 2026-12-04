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
  const submit = (id, token, valid, why) => one(`SELECT triage.model_submit(${id}, ${q(token)}, 'm', 'd', 'low', 0.9, '[{"code":"x","evidence":"y","kept":true}]'::jsonb, 's', ${valid}, ${why ? q(why) : 'NULL'})`, 'triage');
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
