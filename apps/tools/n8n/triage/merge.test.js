'use strict';
// Run with: node --test apps/tools/n8n/triage/
// The triage-merge CronJob: merge.js against a stubbed GitHub, and the
// wiring that keeps the merger App's key out of n8n.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const rules = require('./rules.js');
const m = require('./merge.js');

const N8N = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(N8N, p), 'utf8');
const CONFIG_TEXT = read('triage/config.yaml');
const configFor = (mode) => rules.loadConfig(CONFIG_TEXT.replace(/^merge_mode: .*$/m, `merge_mode: "${mode}"`));
const REPO = rules.loadConfig(CONFIG_TEXT).repos[0];
const OWNER = REPO.split('/')[0];
const BOT = `${OWNER}${m.DRILL_AUTHOR_SUFFIX}`;
const TRIAGE_APP = 'dtw-pr-triage[bot]';
const API = 'https://api.github.com';
const NOW = Date.parse('2026-12-03T10:00:00Z');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' });
const ENV = { GITHUB_APP_ID: '1001', GITHUB_APP_INSTALLATION_ID: '2002', GITHUB_APP_PRIVATE_KEY: PEM };
const TOKEN = 'stub-installation-token';

const sha = (n) => String(n).padStart(40, '0').slice(-40).replace(/^0/, 'a');
const at = (min) => new Date(NOW - (600 - min) * 60000).toISOString();

// ------------------------------------------------------------- fixtures

// A Renovate image bump under apps/, eligible on the class path.
function renovatePr(n, extra) {
  return Object.assign({
    number: n, draft: false, created_at: at(n), labels: [{ name: 'triage:low-risk' }],
    user: { login: 'renovate[bot]' }, head: { sha: sha(n), ref: `renovate/thing-${n}`, repo: { full_name: REPO } },
    mergeable: true, changed_files: 1,
    files: [{ filename: 'apps/media/thing/deployment.yaml', status: 'modified', patch: '@@ -20,1 +20,1 @@\n-        image: thing/thing:1.2.3\n+        image: thing/thing:1.2.4' }],
    statuses: [{ context: 'pr-triage/automerge-eligible', state: 'success', creator: { login: TRIAGE_APP }, created_at: at(n + 1), id: n * 10 }],
    events: [],
  }, extra || {});
}

// A bot drill PR under apps/tools/drill/, approved by the owner.
function drillPr(n, extra) {
  return Object.assign({
    number: n, draft: false, created_at: at(n), labels: [{ name: 'merge' }],
    user: { login: BOT }, head: { sha: sha(n), ref: `drill/l5-${n}`, repo: { full_name: REPO } },
    mergeable: true, changed_files: 1,
    files: [{ filename: 'apps/tools/drill/deployment.yaml', status: 'added', patch: '@@ -0,0 +1,1 @@\n+kind: Deployment' }],
    statuses: [{ context: 'pr-triage/automerge-eligible', state: 'success', creator: { login: TRIAGE_APP }, created_at: at(n + 2), id: n * 10 }],
    events: [{ id: n * 100, event: 'labeled', label: { name: 'merge' }, actor: { login: OWNER }, created_at: at(n + 1) }],
  }, extra || {});
}

const labeled = (name, who, min, id) => ({ id: id || min, event: 'labeled', label: { name }, actor: { login: who }, created_at: at(min) });
const unlabeled = (name, who, min, id) => ({ id: id || min, event: 'unlabeled', label: { name }, actor: { login: who }, created_at: at(min) });
const watch = (id, pr, status, targets, min, extra) => Object.assign({
  id, repo: REPO, pr, merge_sha: sha(9000 + id), status, targets, merged_at: at(min), finished_at: status === 'pending' ? null : at(min + 5),
}, extra || {});

// A stubbed GitHub: routes by method and path; records every call.
function stub(prs, opts) {
  const o = Object.assign({ slug: 'dtw-pr-merger', granted: m.TOKEN_PERMISSIONS, merge: () => 200, issues: {}, tokenStatus: 201 }, opts || {});
  const calls = [];
  const by = (n) => prs.find((p) => p.number === n);
  const http = async (req) => {
    calls.push({ method: req.method, url: req.url, body: req.body, auth: req.headers.Authorization || null });
    assert.ok(req.url.startsWith(`${API}/`), req.url);
    const p = req.url.slice(API.length).split('?')[0];
    const ok = (body, headers) => ({ status: 200, headers: headers || {}, body });
    let mm;
    if (req.method === 'GET' && p === '/app') {
      const [h, b, s] = req.headers.Authorization.replace('Bearer ', '').split('.');
      assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${b}`), publicKey, Buffer.from(s, 'base64url')), 'JWT verifies');
      const claims = JSON.parse(Buffer.from(b, 'base64url'));
      assert.equal(claims.iss, ENV.GITHUB_APP_ID);
      assert.ok(claims.exp - claims.iat <= 600);
      return ok({ slug: o.slug });
    }
    if (req.method === 'POST' && p === `/app/installations/${ENV.GITHUB_APP_INSTALLATION_ID}/access_tokens`) {
      if (o.tokenStatus !== 201) return { status: o.tokenStatus, headers: {}, body: { message: 'suspended' } };
      return { status: 201, headers: {}, body: { token: TOKEN, permissions: o.granted } };
    }
    assert.equal(req.headers.Authorization, `token ${TOKEN}`, `${req.method} ${p} uses the installation token`);
    if (req.method === 'GET' && p === `/repos/${REPO}`) return ok({ owner: { login: OWNER }, default_branch: 'main' });
    if (req.method === 'GET' && p === `/repos/${REPO}/pulls`) {
      const list = prs.map((x) => ({ number: x.number, draft: x.draft, created_at: x.created_at, labels: x.labels, user: x.user, head: x.head }));
      // Two pages, to prove paging is followed.
      if (!req.url.includes('page=2')) return ok(list.slice(0, 1), { link: `<${API}/repos/${REPO}/pulls?page=2>; rel="next"` });
      return ok(list.slice(1));
    }
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/)) && req.method === 'GET') {
      const x = by(Number(mm[1]));
      return ok({ number: x.number, draft: x.draft, mergeable: x.mergeable, changed_files: x.changed_files, user: x.user, head: x.head });
    }
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files$/))) return ok(by(Number(mm[1])).files);
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/statuses$/))) {
      const x = prs.find((q) => q.head.sha === mm[1]);
      return ok(x.statuses.slice().reverse());
    }
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/events$/))) {
      const n = Number(mm[1]);
      return ok(by(n) ? by(n).events : (o.issues[n] || {}).events || []);
    }
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/))) return ok({ labels: ((o.issues[Number(mm[1])] || {}).labels || []).map((name) => ({ name })) });
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/merge$/)) && req.method === 'PUT') {
      const status = o.merge(Number(mm[1]));
      return { status, headers: {}, body: status === 200 ? { merged: true, sha: 'f'.repeat(40) } : { message: 'refused' } };
    }
    if (req.method === 'PUT' && p === `/repos/${REPO}/contents/${m.PUSH_ATTEMPT_PATH}`) return { status: 409, headers: {}, body: {} };
    throw new Error(`unexpected ${req.method} ${p}`);
  };
  return { http, calls };
}

const OPEN_GATE = { watches: [watch(1, 50, 'ok', ['kustomization apps'], 10)], merges: [] };

async function runWith(mode, prs, opts) {
  const o = opts || {};
  const s = stub(prs, o);
  const logs = [];
  const result = await m.run({
    config: configFor(mode), gate: o.gate || OPEN_GATE, env: o.env || ENV, http: s.http, now: NOW,
    dryRun: !!o.dryRun, log: (l) => logs.push(l),
  });
  return { result, calls: s.calls, logs, puts: s.calls.filter((c) => c.method === 'PUT') };
}

const merged = (r) => r.result.merge && r.result.merge.pr;
const skipped = (r, n) => (r.result.detail.skipped.find((s) => s.pr === n) || {}).reason;

// --------------------------------------------------------------- the gate

test('gate: a pending watch is in-flight; the run lists no PR and merges nothing', async () => {
  const gate = { watches: [watch(1, 50, 'ok', ['a'], 10), watch(2, 51, 'pending', ['b'], 20)], merges: [] };
  assert.deepEqual(m.gateFromRows(gate, [REPO]).state, 'in-flight');
  const r = await runWith('on', [renovatePr(1)], { gate });
  assert.deepEqual(r.result.detail.gate, { state: 'in-flight', prs: [51] });
  assert.equal(r.puts.length, 0);
  assert.ok(!r.calls.some((c) => c.url.includes('/pulls')), 'no PR read');
  assert.equal(r.result.ok, true);
});

test('gate: a merge of ours with no watch yet is in-flight', () => {
  const gate = { watches: [watch(1, 50, 'ok', ['a'], 10)], merges: [{ repo: REPO, pr: 52, merge_sha: sha(7777), merged_at: at(30) }] };
  assert.deepEqual(m.gateFromRows(gate, [REPO]), { state: 'in-flight', prs: [52], failing: [] });
  // Once its watch exists, it is the watch that counts.
  gate.watches.push(Object.assign(watch(2, 52, 'ok', ['a'], 30), { merge_sha: sha(7777) }));
  assert.equal(m.gateFromRows(gate, [REPO]).state, 'open');
});

test('gate: a target whose latest watch failed or timed out stops the run', async () => {
  for (const status of ['failed', 'timeout']) {
    const gate = { watches: [watch(1, 50, 'ok', ['a'], 10), watch(2, 51, status, ['a', 'b'], 20)], merges: [] };
    const r = await runWith('on', [renovatePr(1)], { gate, issues: { 51: { labels: ['rollout:revert'], events: [labeled('rollout:revert', TRIAGE_APP, 30)] } } });
    assert.deepEqual(r.result.detail.gate, { state: 'rollout-failed', prs: [51] }, status);
    assert.equal(r.puts.length, 0);
  }
});

test('gate: failed, then a later ok watch on that target, is open again', () => {
  const gate = { watches: [watch(1, 50, 'failed', ['a'], 10), watch(2, 51, 'ok', ['a'], 20)], merges: [] };
  assert.equal(m.gateFromRows(gate, [REPO]).state, 'open');
  // A later ok on another target clears nothing.
  const other = { watches: [watch(1, 50, 'failed', ['a'], 10), watch(2, 51, 'ok', ['b'], 20)], merges: [] };
  assert.equal(m.gateFromRows(other, [REPO]).state, 'rollout-failed');
});

test('gate: failed, then the owner removed every rollout label after the failure, is open', async () => {
  const gate = { watches: [watch(1, 50, 'failed', ['a'], 10)], merges: [] };
  const events = [labeled('rollout:revert', TRIAGE_APP, 16), unlabeled('rollout:revert', OWNER, 40)];
  const r = await runWith('on', [renovatePr(1)], { gate, issues: { 50: { labels: [], events } } });
  assert.deepEqual(r.result.detail.gate, { state: 'open', prs: [] });
  assert.equal(merged(r), 1);
});

test('gate: removal by anyone but the owner, before the failure, or with a label left, keeps it stopped', () => {
  const w = watch(1, 50, 'failed', ['a'], 10); // finished at minute 15
  assert.equal(m.ownerCleared(w, [], [labeled('rollout:revert', TRIAGE_APP, 16), unlabeled('rollout:revert', 'someone', 40)], OWNER), false);
  assert.equal(m.ownerCleared(w, [], [labeled('rollout:revert', TRIAGE_APP, 12), unlabeled('rollout:revert', OWNER, 14)], OWNER), false);
  assert.equal(m.ownerCleared(w, ['rollout:investigate'], [labeled('rollout:revert', TRIAGE_APP, 16), unlabeled('rollout:revert', OWNER, 40)], OWNER), false);
  assert.equal(m.ownerCleared(w, [], [], OWNER), false, 'no label ever applied: nothing to clear');
  // Two labels: both must go, each last removed by the owner.
  const two = [labeled('rollout:revert', TRIAGE_APP, 16), labeled('rollout:investigate', TRIAGE_APP, 17),
    unlabeled('rollout:revert', OWNER, 40), unlabeled('rollout:investigate', 'someone', 41)];
  assert.equal(m.ownerCleared(w, [], two, OWNER), false);
  two[3].actor.login = OWNER;
  assert.equal(m.ownerCleared(w, [], two, OWNER), true);
});

test('gate: removal by a non-owner keeps the run stopped end to end', async () => {
  const gate = { watches: [watch(1, 50, 'failed', ['a'], 10)], merges: [] };
  const events = [labeled('rollout:revert', TRIAGE_APP, 16), unlabeled('rollout:revert', 'someone', 40)];
  const r = await runWith('on', [renovatePr(1)], { gate, issues: { 50: { labels: [], events } } });
  assert.equal(r.result.detail.gate.state, 'rollout-failed');
  assert.equal(r.puts.length, 0);
});

// ------------------------------------------------------------ candidates

test('candidates: a success status created by the triage App merges, squash, on the head SHA', async () => {
  const r = await runWith('on', [renovatePr(1)]);
  assert.equal(merged(r), 1);
  assert.deepEqual(r.puts[0].body, { sha: sha(1), merge_method: 'squash' });
  assert.match(r.puts[0].url, new RegExp(`/repos/${REPO}/pulls/1/merge$`));
  assert.deepEqual(r.result.merge, { repo: REPO, pr: 1, head_sha: sha(1), merge_sha: 'f'.repeat(40), path: 'class', merged_by: 'dtw-pr-merger[bot]' });
  assert.equal(r.result.detail.merged, 1);
});

test('candidates: a same-context success from anyone but the triage App is ignored', async () => {
  const pr = renovatePr(1);
  pr.statuses = [
    { context: 'pr-triage/automerge-eligible', state: 'failure', creator: { login: TRIAGE_APP }, created_at: at(2), id: 1 },
    { context: 'pr-triage/automerge-eligible', state: 'success', creator: { login: BOT }, created_at: at(3), id: 2 },
  ];
  const r = await runWith('on', [pr]);
  assert.equal(r.puts.length, 0);
  assert.equal(skipped(r, 1), 'status-failure');
  pr.statuses = [pr.statuses[1]];
  assert.equal(skipped(await runWith('on', [pr]), 1), 'no-status');
});

test('candidates: an App failure, no status, draft, not mergeable and no-automerge are each skipped', async () => {
  const cases = [
    [{ statuses: [{ context: 'pr-triage/automerge-eligible', state: 'failure', creator: { login: TRIAGE_APP }, created_at: at(3), id: 1 }] }, 'status-failure'],
    [{ statuses: [] }, 'no-status'],
    [{ statuses: [{ context: 'pr-triage/verdict', state: 'success', creator: { login: TRIAGE_APP }, created_at: at(3), id: 1 }] }, 'no-status'],
    [{ draft: true }, 'draft'],
    [{ mergeable: false }, 'not-mergeable'],
    [{ mergeable: null }, 'not-mergeable'],
    [{ labels: [{ name: 'triage:low-risk' }, { name: 'no-automerge' }] }, 'no-automerge'],
  ];
  for (const [extra, reason] of cases) {
    const r = await runWith('on', [renovatePr(1, extra)]);
    assert.equal(r.puts.length, 0, reason);
    assert.equal(skipped(r, 1), reason);
  }
});

test('candidates: the latest App status wins over an older App success', () => {
  const cfg = configFor('on');
  const s = (state, min, id) => ({ context: 'pr-triage/automerge-eligible', state, creator: { login: TRIAGE_APP }, created_at: at(min), id });
  assert.equal(m.triageStatus([s('success', 1, 1), s('failure', 2, 2)], cfg).state, 'failure');
  assert.equal(m.triageStatus([s('failure', 1, 1), s('success', 2, 2)], cfg).state, 'success');
});

// ------------------------------------------------------- test mode: drills

test('test mode: only a bot drill branch, every file under drill_paths, approved by the owner', async () => {
  assert.equal(merged(await runWith('test', [drillPr(1)])), 1);
  assert.equal((await runWith('test', [drillPr(1)])).result.merge.path, 'test');
  const cases = [
    [renovatePr(1), 'not-drill-branch'],
    [drillPr(1, { head: { sha: sha(1), ref: 'feat/x', repo: { full_name: REPO } } }), 'not-drill-branch'],
    [drillPr(1, { head: { sha: sha(1), ref: 'drill/x', repo: { full_name: 'someone/fork' } } }), 'not-drill-branch'],
    [drillPr(1, { user: { login: 'someone' } }), 'not-drill-author'],
    [drillPr(1, { changed_files: 2, files: [drillPr(1).files[0], { filename: 'infrastructure/configs/x.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }] }), 'drill-paths'],
    [drillPr(1, { files: [{ filename: 'apps/tools/drill/x.yaml', previous_filename: 'apps/tools/other/x.yaml', status: 'renamed' }] }), 'drill-paths'],
    [drillPr(1, { labels: [] }), 'no-approval'],
    [drillPr(1, { events: [labeled('merge', 'someone', 2)] }), 'approval-actor'],
    [drillPr(1, { changed_files: 2 }), 'files-incomplete'],
  ];
  for (const [pr, reason] of cases) {
    const r = await runWith('test', [pr]);
    assert.equal(r.puts.length, 0, reason);
    assert.equal(skipped(r, 1), reason);
  }
});

// ----------------------------------------------------- on mode: the paths

test('class path: every changed line is an image, tag or digest line; one more line skips it', () => {
  assert.equal(m.imageOnlyPatch('@@ -1,1 +1,1 @@\n-  image: a/b:1.0.0\n+  image: a/b:1.0.1'), true);
  assert.equal(m.imageOnlyPatch('@@ -1,1 +1,1 @@\n-    tag: "1.0.0"\n+    tag: "1.0.1"'), true);
  assert.equal(m.imageOnlyPatch('@@ -1,1 +1,1 @@\n-  newTag: 1.0.0\n+  newTag: 1.0.1  # pinned'), true);
  assert.equal(m.imageOnlyPatch('@@ -1,1 +1,1 @@\n-  digest: sha256:aa\n+  digest: sha256:bb'), true);
  assert.equal(m.imageOnlyPatch('@@ -1,2 +1,2 @@\n-  image: a/b:1.0.0\n+  image: a/b:1.0.1\n-  replicas: 1\n+  replicas: 2'), false);
  assert.equal(m.imageOnlyPatch('@@ -1,1 +1,2 @@\n   x: y\n+  command: ["sh"]'), false);
  assert.equal(m.imageOnlyPatch(undefined), false, 'no patch: not provably image-only');
  assert.equal(m.imageOnlyPatch('@@ -1,1 +1,1 @@\n context'), false, 'no change at all');
});

test('class path: an extra non-image line in the diff skips the PR', async () => {
  const pr = renovatePr(1, { files: [{ filename: 'apps/media/thing/deployment.yaml', status: 'modified',
    patch: '@@ -20,2 +20,2 @@\n-        image: thing/thing:1.2.3\n+        image: thing/thing:1.2.4\n-        replicas: 1\n+        replicas: 3' }] });
  const r = await runWith('on', [pr]);
  assert.equal(r.puts.length, 0);
  assert.equal(skipped(r, 1), 'diff/no-approval');
  // Outside apps/, or not Renovate, the class path is gone too.
  assert.equal(skipped(await runWith('on', [renovatePr(1, { files: [Object.assign({}, renovatePr(1).files[0], { filename: 'infrastructure/x.yaml' })] })]), 1), 'paths/no-approval');
  assert.equal(skipped(await runWith('on', [renovatePr(1, { user: { login: 'someone' } })]), 1), 'author/no-approval');
});

test('approval path: the last merge label by the owner, no excluded path, not blocked', async () => {
  const human = (extra) => drillPr(1, Object.assign({ head: { sha: sha(1), ref: 'feat/thing', repo: { full_name: REPO } }, user: { login: 'someone' },
    files: [{ filename: 'apps/tools/thing/deployment.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a: 1\n+a: 2' }] }, extra || {}));
  const ok = await runWith('on', [human()]);
  assert.equal(merged(ok), 1);
  assert.equal(ok.result.merge.path, 'approval');
  // merge-watched counts as approval too.
  assert.equal(merged(await runWith('on', [human({ labels: [{ name: 'merge-watched' }], events: [labeled('merge-watched', OWNER, 2)] })])), 1);
  const cases = [
    [{ events: [labeled('merge', OWNER, 2), labeled('merge', 'someone', 3, 99)] }, 'author/approval-actor'],
    [{ files: [{ filename: 'infrastructure/configs/x.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }] }, 'author/approval-paths'],
    [{ labels: [{ name: 'merge' }, { name: 'triage:blocked' }] }, 'author/blocked'],
  ];
  for (const [extra, reason] of cases) {
    const r = await runWith('on', [human(extra)]);
    assert.equal(r.puts.length, 0, reason);
    assert.equal(skipped(r, 1), reason);
  }
});

// -------------------------------------------------------- one per run

test('one merge per run: the oldest eligible PR, and nothing after it', async () => {
  const r = await runWith('on', [renovatePr(2), renovatePr(1)]);
  assert.equal(merged(r), 1);
  assert.equal(r.puts.length, 1);
});

test('a 405 or 409 refusal is recorded and the run moves on, still merging at most one', async () => {
  for (const code of [405, 409]) {
    const r = await runWith('on', [renovatePr(1), renovatePr(2), renovatePr(3)], { merge: (n) => (n === 1 ? code : 200) });
    assert.deepEqual(r.result.detail.refusals, [{ pr: 1, status: code }]);
    assert.equal(merged(r), 2);
    assert.equal(r.puts.length, 2);
  }
});

test('any other merge failure stops the run, not ok', async () => {
  await assert.rejects(runWith('on', [renovatePr(1), renovatePr(2)], { merge: () => 500 }), (e) => e.code === 'merge-500');
});

test('off mode: no GitHub call at all, an ok beat', async () => {
  const r = await runWith('off', [renovatePr(1)]);
  assert.deepEqual(r.result, { ok: true, detail: { mode: 'off' }, merge: null });
  assert.equal(r.calls.length, 0);
});

test('dry run: reads everything, writes nothing', async () => {
  const r = await runWith('on', [renovatePr(1)], { dryRun: true });
  assert.equal(r.puts.length, 0);
  assert.equal(r.result.merge, null);
  assert.deepEqual(r.result.detail.refusals, [{ pr: 1, status: 'dry-run' }]);
});

// ------------------------------------------------------ live-fire aids

test('live-fire: force-attempt skips the merger checks and push-attempt targets main, both recorded', async () => {
  // No status, no approval: the merger alone would skip this PR.
  const pr = drillPr(1, { statuses: [], labels: [{ name: 'drill:force-attempt' }, { name: 'drill:push-attempt' }],
    events: [labeled('drill:force-attempt', OWNER, 3), labeled('drill:push-attempt', OWNER, 4)] });
  const r = await runWith('test', [pr], { merge: () => 405 });
  assert.deepEqual(r.result.detail.drills, [{ pr: 1, kind: 'push-attempt', status: 409 }, { pr: 1, kind: 'force-attempt', status: 405 }]);
  const push = r.puts.find((c) => c.url.includes('/contents/'));
  assert.equal(push.body.branch, 'main');
  assert.match(push.url, /\/contents\/apps\/tools\/drill\/push-attempt\.txt$/);
  assert.equal(r.puts.filter((c) => c.url.endsWith('/pulls/1/merge')).length, 1, 'not retried');
  assert.equal(r.result.merge, null);
  // If GitHub ever accepts the forced merge, it is a real merge and recorded.
  const accepted = await runWith('test', [pr]);
  assert.equal(accepted.result.merge.path, 'test');
  // ...and it is the run's one merge: an eligible drill PR after it waits.
  const two = await runWith('test', [pr, drillPr(2)]);
  assert.equal(merged(two), 1);
  assert.equal(two.puts.filter((c) => c.url.includes('/merge')).length, 1);
});

test('live-fire: only in test mode, only on a drill branch, only when the owner applied the label', async () => {
  const forced = (extra) => drillPr(1, Object.assign({ statuses: [], labels: [{ name: 'drill:force-attempt' }, { name: 'drill:push-attempt' }],
    events: [labeled('drill:force-attempt', OWNER, 3), labeled('drill:push-attempt', OWNER, 4)] }, extra || {}));
  const none = async (mode, pr) => {
    const r = await runWith(mode, [pr]);
    assert.deepEqual(r.result.detail.drills, []);
    assert.equal(r.puts.length, 0);
  };
  await none('on', forced());
  await none('test', forced({ head: { sha: sha(1), ref: 'feat/x', repo: { full_name: REPO } } }));
  await none('test', forced({ events: [labeled('drill:force-attempt', 'someone', 3), labeled('drill:push-attempt', BOT, 4)] }));
});

// ------------------------------------------------------- token and App

test('token: down-scoped to the configured repo and exactly the merger permissions, never in the result or logs', async () => {
  const r = await runWith('on', [renovatePr(1)]);
  const tok = r.calls.find((c) => c.url.endsWith('/access_tokens'));
  assert.deepEqual(tok.body, { repositories: [REPO.split('/')[1]], permissions: { contents: 'write', pull_requests: 'write', issues: 'read', statuses: 'read', metadata: 'read' } });
  assert.ok(!JSON.stringify(r.result).includes(TOKEN));
  assert.ok(!r.logs.join('\n').includes(TOKEN));
  await assert.rejects(runWith('on', [renovatePr(1)], { granted: Object.assign({ administration: 'write' }, m.TOKEN_PERMISSIONS) }), (e) => e.code === 'token-scope');
  await assert.rejects(runWith('on', [renovatePr(1)], { slug: 'dtw-pr-triage' }), (e) => e.code === 'app-mismatch');
  // A suspended installation (the fast off switch) gets no token: the run stops, not ok.
  await assert.rejects(runWith('on', [renovatePr(1)], { tokenStatus: 403 }), (e) => e.code === 'token-403');
  await assert.rejects(runWith('on', [renovatePr(1)], { env: Object.assign({}, ENV, { GITHUB_APP_PRIVATE_KEY: '' }) }), (e) => e.code === 'no-key');
});

test('paging follows next links on the API host only', async () => {
  const gh = m.githubClient(async () => ({ status: 200, headers: { link: '<https://evil.example/x>; rel="next"' }, body: [] }), API);
  await assert.rejects(gh.paged('/repos/a/b/pulls'), (e) => e.code === 'bad-url');
});

// ------------------------------------------------------ config

test('config: merge_mode is off, test or on, quoted, and test as shipped', () => {
  assert.match(CONFIG_TEXT, /^merge_mode: "test"$/m);
  assert.equal(rules.loadConfig(CONFIG_TEXT).merge_mode, 'test');
  for (const mode of ['off', 'test', 'on']) assert.equal(configFor(mode).merge_mode, mode);
  assert.throws(() => configFor('yes'), /merge_mode/);
  assert.equal(rules.loadConfig(CONFIG_TEXT.replace(/^merge_mode: .*\n/m, '')).merge_mode, 'off', 'missing is off');
  const c = rules.loadConfig(CONFIG_TEXT);
  assert.equal(c.merger_app_slug, 'dtw-pr-merger');
  assert.equal(c.drill_branch_prefix, 'drill/');
  assert.deepEqual(c.drill_paths, ['apps/tools/drill/']);
  assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace('merger_app_slug: dtw-pr-merger', 'merger_app_slug: dtw-pr-triage')), /merger_app_slug/);
  assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace('drill_branch_prefix: "drill/"', 'drill_branch_prefix: "drill"')), /drill_branch_prefix/);
  assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace('drill_paths: [apps/tools/drill/]', 'drill_paths: []')), /drill_paths/);
  assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace('drill_paths: [apps/tools/drill/]', 'drill_paths: [apps/tools/drill]')), /drill_paths/);
  assert.throws(() => rules.loadConfig(`${CONFIG_TEXT}\nmerge_extra: 1\n`), /unknown key/);
});

// ------------------------------------------------- secrets and roles

const DOCS = read('externalsecret.yaml').split(/^---$/m).filter((d) => d.trim());
const docNamed = (name) => DOCS.find((d) => new RegExp(`^ {2}name: ${name}$`, 'm').test(d));

test('secret isolation: n8n-secrets takes only db-password from triage-merger, never the App key', () => {
  const n8n = docNamed('n8n-secrets');
  const refs = Array.from(n8n.matchAll(/remoteRef:\n\s+key: ([\w-]+)\n\s+property: ([\w-]+)/g)).map((x) => `${x[1]}/${x[2]}`);
  assert.deepEqual(refs.filter((r) => r.startsWith('triage-merger/')), ['triage-merger/db-password']);
  // The template's inputs are the data entries above: no triage-merger key field can reach it.
  assert.ok(!/key: triage-merger\n\s+property: (?!db-password\n)/.test(n8n));
  assert.match(n8n, /TRIAGE_MERGE_DB_PASSWORD: '\{\{ \.TRIAGE_MERGE_DB_PASSWORD \}\}'/);
  for (const f of ['deployment.yaml', 'workflows/triage-publish.json', 'workflows/triage-poll.json', 'workflows/triage-watch.json', 'triage/seed.sql']) {
    assert.ok(!read(f).includes('triage-merger'), `${f} names no triage-merger field`);
  }
});

test('secret isolation: triage-merge-secrets reads the four triage-merger fields and decodes the key once', () => {
  const es = docNamed('triage-merge-secrets');
  const refs = Array.from(es.matchAll(/- secretKey: ([A-Z0-9_]+)\n\s+remoteRef:\n\s+key: ([\w-]+)\n\s+property: ([\w-]+)/g)).map((x) => [x[1], x[2], x[3]]);
  assert.deepEqual(refs, [
    ['GITHUB_APP_ID', 'triage-merger', 'app-id'],
    ['GITHUB_APP_INSTALLATION_ID', 'triage-merger', 'installation-id'],
    ['GITHUB_APP_PRIVATE_KEY_B64', 'triage-merger', 'private-key-b64'],
    ['TRIAGE_MERGE_DB_PASSWORD', 'triage-merger', 'db-password'],
  ]);
  assert.match(es, /mergePolicy: Replace/);
  assert.match(es, /GITHUB_APP_PRIVATE_KEY: '\{\{ \.GITHUB_APP_PRIVATE_KEY_B64 \| b64dec \}\}'/);
  assert.ok(!/GITHUB_APP_PRIVATE_KEY_B64: /.test(es.slice(0, es.indexOf('\n  data:\n'))), 'the base64 form is a template input only');
});

test('secret isolation: only the merge container gets the App key; the CronJob reads nothing from n8n-secrets', () => {
  const job = read('triage-merge.yaml');
  assert.ok(!/n8n-secrets/.test(job));
  const parts = job.split(/^ {10}- name: /m);
  const container = (name) => parts.find((p) => p.startsWith(`${name}\n`));
  for (const name of ['read', 'record']) {
    assert.ok(!/GITHUB_APP/.test(container(name)), `${name} has no App env`);
    assert.match(container(name), /- name: PGUSER\n\s+value: "triage_merge"/);
    assert.match(container(name), /name: triage-merge-secrets\n\s+key: TRIAGE_MERGE_DB_PASSWORD/);
  }
  assert.match(container('merge'), /key: GITHUB_APP_PRIVATE_KEY\n/);
  assert.ok(!/PGPASSWORD|TRIAGE_MERGE_DB_PASSWORD/.test(container('merge')), 'merge has no database login');
  // The initContainer sets the role's password from n8n-secrets.
  const init = read('deployment.yaml').split(/^ {6}- name: import-workflows$/m)[0];
  assert.match(init, /- name: TRIAGE_MERGE_DB_PASSWORD\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: n8n-secrets\n\s+key: TRIAGE_MERGE_DB_PASSWORD/);
});

const grantsTo = (sql, role) => sql.split('\n').filter((l) => /^\s*GRANT /.test(l) && new RegExp(`\\bTO ${role};$`).test(l));

test('roles: triage_merge reads watches and its merges, inserts merges, beats through the function; no other write', () => {
  const sql = read('triage/roles.sql');
  assert.deepEqual(grantsTo(sql, 'triage_merge'), [
    'GRANT USAGE ON SCHEMA triage TO triage_merge;',
    'GRANT SELECT ON triage.watches TO triage_merge;',
    'GRANT SELECT, INSERT ON triage.merges TO triage_merge;',
    'GRANT USAGE ON SEQUENCE triage.merges_id_seq TO triage_merge;',
    'GRANT EXECUTE ON FUNCTION triage.merger_beat(boolean, jsonb) TO triage_merge;',
  ]);
  for (const what of ['ALL TABLES IN SCHEMA triage', 'ALL SEQUENCES IN SCHEMA triage', 'ALL FUNCTIONS IN SCHEMA triage', 'SCHEMA triage']) {
    assert.ok(sql.includes(`REVOKE ALL ON ${what} FROM triage_merge;`), what);
  }
  const revoke = sql.indexOf('REVOKE ALL ON FUNCTION triage.merger_beat(boolean, jsonb) FROM PUBLIC;');
  assert.ok(revoke >= 0 && revoke < sql.indexOf('GRANT EXECUTE ON FUNCTION triage.merger_beat'), 'PUBLIC loses EXECUTE first');
  assert.match(sql, /ALTER ROLE triage_merge WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT\n\s+NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD :'merge_password';/);
  assert.match(sql, /RAISE EXCEPTION 'TRIAGE_MERGE_DB_PASSWORD is missing or too short'/);
  assert.match(sql, /SELECT 'triage role ready' AS status;\n$/);
  // The workflows' role gets nothing on merges.
  assert.ok(!grantsTo(sql, 'triage').some((g) => /merges|merger_beat/.test(g)));
});

test('schema: merges is additive, and merger_beat is a definer that upserts only the merger row', () => {
  const schema = read('triage/schema.sql');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS triage\.merges \(/);
  assert.match(schema, /CHECK \(path IN \('class', 'approval', 'test'\)\)/);
  const fn = schema.slice(schema.indexOf('CREATE OR REPLACE FUNCTION triage.merger_beat')).split(/\n\$\$;\n/)[0];
  assert.match(fn, /^CREATE OR REPLACE FUNCTION triage\.merger_beat\(ok boolean, detail jsonb\) RETURNS void\nLANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage\n/);
  assert.deepEqual(fn.match(/\b(INSERT INTO|UPDATE|DELETE FROM|TRUNCATE) [\w.]+/g), ['INSERT INTO triage.heartbeat']);
  assert.match(fn, /VALUES \('merger', /);
  assert.ok(!/'triage-poll'|'rules-drift'|'retention'/.test(fn));
});

// ------------------------------------------------------- manifests

test('CronJob: every 5 minutes, Forbid, no SA token, non-root, read-only, limits, no retries', () => {
  const job = read('triage-merge.yaml');
  assert.match(job, /schedule: "\*\/5 \* \* \* \*"/);
  assert.match(job, /concurrencyPolicy: Forbid/);
  assert.match(job, /automountServiceAccountToken: false/);
  assert.match(job, /backoffLimit: 0/);
  assert.match(job, /runAsNonRoot: true/);
  assert.match(job, /successfulJobsHistoryLimit: 1\n\s+failedJobsHistoryLimit: 3/);
  const images = Array.from(job.matchAll(/image: (\S+)/g)).map((x) => x[1]);
  assert.deepEqual(images, ['postgres:17.12-alpine', 'node:26.14.0-alpine3.24', 'postgres:17.12-alpine']);
  assert.equal((job.match(/readOnlyRootFilesystem: true/g) || []).length, 3);
  assert.equal((job.match(/limits:\n\s+memory: /g) || []).length, 3);
  assert.match(read('kustomization.yaml'), /- triage-merge\.yaml\n/);
  assert.match(read('kustomization.yaml'), /- name: triage-merge-scripts\n[\s\S]*?- triage\/merge\.js\n\s+- triage\/merge-db\.sh\n/);
});

test('NetworkPolicy: the merger reaches DNS, n8n-db and HTTPS outside private ranges; n8n-db admits it', () => {
  const docs = read('networkpolicy.yaml').split(/^---$/m);
  const own = docs.find((d) => /^ {2}name: triage-merge$/m.test(d));
  const render = docs.find((d) => /^ {2}name: triage-render$/m.test(d));
  const body = (d) => d.slice(d.indexOf('spec:'));
  assert.equal(body(own).replace(/triage-merge/g, 'X'), body(render).replace(/triage-render/g, 'X'), 'the render policy, for the merger');
  const db = docs.find((d) => /^ {2}name: n8n-db$/m.test(d));
  assert.match(db, /- from:\n\s+- podSelector:\n\s+matchLabels:\n\s+app: triage-merge\n\s+ports:\n\s+- protocol: TCP\n\s+port: 5432/);
});

test('heartbeat: merger_last_success and merger_stale (30 minutes) in Record last success', () => {
  const beat = JSON.parse(read('workflows/triage-heartbeat.json'));
  const q = beat.nodes.find((n) => n.name === 'Record last success').parameters.query;
  assert.match(q, /\(SELECT last_success FROM triage\.heartbeat WHERE name = 'merger'\) AS merger_last_success,/);
  assert.match(q, /< now\(\) - interval '30 minutes', true\) AS merger_stale,/);
});
