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
// The same, with model_mode shadow whatever the repo itself runs: the class,
// approval and package path tests below, without the model path's refusals.
const shadowFor = (mode) => rules.loadConfig(CONFIG_TEXT.replace(/^merge_mode: .*$/m, `merge_mode: "${mode}"`).replace(/^model_mode: .*$/m, 'model_mode: "shadow"'));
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

// A Renovate image bump under apps/, eligible on the class path: the triage
// App published it low-risk on this head (its label event).
function renovatePr(n, extra) {
  return Object.assign({
    number: n, draft: false, created_at: at(n), labels: [{ name: 'triage:low-risk' }],
    user: { login: 'renovate[bot]' }, head: { sha: sha(n), ref: `renovate/thing-${n}`, repo: { full_name: REPO } },
    mergeable: true, changed_files: 1,
    files: [{ filename: 'apps/media/thing/deployment.yaml', status: 'modified', patch: '@@ -20,1 +20,1 @@\n-        image: thing/thing:1.2.3\n+        image: thing/thing:1.2.4' }],
    statuses: [{ context: 'pr-triage/automerge-eligible', state: 'success', creator: { login: TRIAGE_APP }, created_at: at(n + 1), id: n * 10 }],
    events: [labeled('triage:low-risk', TRIAGE_APP, n + 1, n * 100)],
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
  const o = Object.assign({ slug: 'dtw-pr-merger', granted: m.TOKEN_PERMISSIONS, merge: () => 200, issues: {}, tokenStatus: 201, closed: [], graphql: null }, opts || {});
  const calls = [];
  // Open PRs first, then closed (merged) ones the run may read.
  const by = (n) => prs.find((p) => p.number === n) || o.closed.find((p) => p.number === n);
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
    if (req.method === 'GET' && p === `/repos/${REPO}/pulls` && req.url.includes('state=all')) {
      // Every PR, newest first: the existing-revert search.
      const all = prs.concat(o.closed).map((x) => ({ number: x.number, created_at: x.created_at, user: x.user, body: x.body || '', state: x.state || 'open' }));
      return ok(all.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)));
    }
    if (req.method === 'POST' && p === '/graphql') {
      assert.ok(o.graphql, 'no GraphQL expected');
      return o.graphql(req.body);
    }
    if (req.method === 'GET' && p === `/repos/${REPO}/pulls`) {
      const list = prs.map((x) => ({ number: x.number, draft: x.draft, created_at: x.created_at, labels: x.labels, user: x.user, head: x.head, body: x.body || '' }));
      // Two pages, to prove paging is followed.
      if (!req.url.includes('page=2')) return ok(list.slice(0, 1), { link: `<${API}/repos/${REPO}/pulls?page=2>; rel="next"` });
      return ok(list.slice(1));
    }
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/)) && req.method === 'GET' && req.headers.Accept === 'application/vnd.github.diff') {
      const x = by(Number(mm[1]));
      return { status: 200, headers: {}, body: null, text: x.diff || '' };
    }
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/))) return ok(by(Number(mm[1])).comments || []);
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/)) && req.method === 'GET') {
      const x = by(Number(mm[1]));
      return ok({
        number: x.number, draft: x.draft, mergeable: x.mergeable, changed_files: x.changed_files, user: x.user, head: x.head, body: x.body || '',
        labels: x.labels || [], title: x.title || `PR ${x.number}`, node_id: `PR_node${x.number}`,
        merged_at: x.merged_at || null, merge_commit_sha: x.merge_commit_sha || null, merged_by: x.merged_by ? { login: x.merged_by } : null,
      });
    }
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files$/))) return ok(by(Number(mm[1])).files);
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/statuses$/))) {
      const x = prs.find((q) => q.head.sha === mm[1]);
      return ok(x.statuses.slice().reverse());
    }
    if ((mm = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/events$/))) {
      const n = Number(mm[1]);
      return ok(by(n) && by(n).events ? by(n).events : (o.issues[n] || {}).events || []);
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
    config: o.config || configFor(mode), gate: o.gate || OPEN_GATE, env: o.env || ENV, http: s.http, now: NOW,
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

test('gate: a failed watch holds until the watcher resolves it; the merger computes no later-ok itself', () => {
  // A later ok watch on the same target no longer opens the gate by itself.
  const gate = { watches: [watch(1, 50, 'failed', ['a'], 10), watch(2, 51, 'ok', ['a'], 20)], merges: [] };
  assert.equal(m.gateFromRows(gate, [REPO]).state, 'rollout-failed');
  // Each resolution the watcher (later-ok, pruned) or the merger (owner-cleared) records opens it.
  for (const resolution of ['later-ok', 'pruned', 'owner-cleared']) {
    gate.watches[0] = watch(1, 50, 'failed', ['a'], 10, { resolved_at: at(30), resolution });
    assert.equal(m.gateFromRows(gate, [REPO]).state, 'open', resolution);
  }
  // Pruned: the drill whose Deployment a revert removed never gets a later ok, and still opens.
  const pruned = { watches: [watch(1, 293, 'failed', ['kustomization apps', 'deployment tools/drill'], 10, { resolved_at: at(40), resolution: 'pruned' })], merges: [] };
  assert.equal(m.gateFromRows(pruned, [REPO]).state, 'open');
});

test('gate: failed, then the owner removed every rollout label after the failure, is open', async () => {
  const gate = { watches: [watch(1, 50, 'failed', ['a'], 10)], merges: [] };
  const events = [labeled('rollout:revert', TRIAGE_APP, 16), unlabeled('rollout:revert', OWNER, 40)];
  const r = await runWith('on', [renovatePr(1)], { gate, issues: { 50: { labels: [], events } } });
  assert.deepEqual(r.result.detail.gate, { state: 'open', prs: [] });
  assert.equal(merged(r), 1);
  // Recorded as owner-cleared through merger_resolve (merge-db.sh).
  assert.deepEqual(r.result.resolved, [1]);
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

// ------------------------------------------------------------ auto-revert

const MERGER = 'dtw-pr-merger[bot]';
const DRILL_FILES = [
  { filename: 'apps/tools/drill/deploy.yaml', status: 'added', patch: '@@ -0,0 +1,3 @@\n+kind: Deployment\n+metadata:\n+  name: drill' },
  { filename: 'apps/tools/drill/kustomization.yaml', status: 'modified', patch: '@@ -1,2 +1,3 @@\n resources:\n - netpol.yaml\n+- deploy.yaml' },
];
const INVERSE_FILES = [
  { filename: 'apps/tools/drill/deploy.yaml', status: 'removed', patch: '@@ -1,3 +0,0 @@\n-kind: Deployment\n-metadata:\n-  name: drill' },
  { filename: 'apps/tools/drill/kustomization.yaml', status: 'modified', patch: '@@ -1,3 +1,2 @@\n resources:\n - netpol.yaml\n-- deploy.yaml' },
];
// Drill A (#400), merged by the merger; its watch (id 1) failed.
const mergedDrill = (extra) => Object.assign({
  number: 400, created_at: at(5), state: 'closed', user: { login: BOT }, head: { sha: sha(400), ref: 'drill/l9-a', repo: { full_name: REPO } },
  body: 'drill A', title: 'drill: L9 A', merged_at: at(20), merge_commit_sha: sha(9001), merged_by: MERGER, changed_files: 2, files: DRILL_FILES, labels: [],
}, extra || {});
const failGate = (wextra, extra) => Object.assign({
  watches: [watch(1, 400, 'failed', ['kustomization apps', 'deployment tools/drill'], 20, Object.assign({ action: 'revert' }, wextra || {}))],
  merges: [{ repo: REPO, pr: 400, merge_sha: sha(9001), merged_at: at(20), path: 'test' }],
  reverts: [],
}, extra || {});
const created = (n) => () => ({ status: 200, headers: {}, body: { data: { revertPullRequest: { revertPullRequest: { number: n } } } } });
// The merger's revert of #400, open, with the triage App's success.
const revertPr = (n, extra) => Object.assign({
  number: n, draft: false, created_at: at(60), labels: [], user: { login: MERGER },
  head: { sha: sha(n), ref: 'revert-400-drill/l9-a', repo: { full_name: REPO } }, body: m.revertBody(REPO, 400, sha(9001)),
  mergeable: true, changed_files: 2, files: INVERSE_FILES,
  statuses: [{ context: 'pr-triage/automerge-eligible', state: 'success', creator: { login: TRIAGE_APP }, created_at: at(61), id: n * 10 }],
  events: [],
}, extra || {});
const graphqlCalls = (r) => r.calls.filter((c) => c.url.endsWith('/graphql'));

test('auto-revert: a failed merger merge with action revert gets one revert PR, through GraphQL; nothing merges', async () => {
  let vars = null;
  const graphql = (body) => { vars = body.variables; assert.equal(body.query, m.REVERT_MUTATION); return created(411)(); };
  const r = await runWith('test', [drillPr(410)], { gate: failGate(), closed: [mergedDrill()], graphql });
  assert.deepEqual(r.result.revert, { repo: REPO, pr: 400, merge_sha: sha(9001), watch_id: 1, revert_pr: 411, error: null });
  assert.equal(r.result.detail.revert, 'revert-opened');
  assert.deepEqual(r.result.detail.gate, { state: 'rollout-failed', prs: [400] });
  assert.equal(r.puts.length, 0, 'B is not merged while A\'s failure stands');
  assert.equal(vars.id, 'PR_node400');
  assert.equal(vars.title, 'Revert "drill: L9 A"');
  assert.deepEqual(rules.parseRevertMarker(vars.body), { pr: 400, merge_sha: sha(9001) });
  assert.match(vars.body, /^rollback: revert$/m);
  assert.ok(!/#400\b/.test(vars.body.replace(`${REPO}#400`, '')), 'names the PR only as repo#n');
  assert.match(m.summary(r.result.detail), /revert-opened/);
});

test('auto-revert: merged_by is enough when the merges row is missing; a human merge gets none', async () => {
  const noRow = failGate(null, { merges: [] });
  const r = await runWith('test', [], { gate: noRow, closed: [mergedDrill()], graphql: created(411) });
  assert.equal(r.result.revert.revert_pr, 411);
  const human = await runWith('test', [], { gate: noRow, closed: [mergedDrill({ merged_by: OWNER })] });
  assert.equal(human.result.revert, null);
  assert.deepEqual(human.result.detail.reverts, [{ pr: 400, step: 'skip', reason: 'human-merge' }]);
  assert.equal(graphqlCalls(human).length, 0);
});

test('auto-revert: never for fix-forward (L11), investigate, or no recorded action', async () => {
  for (const action of ['fix-forward', 'investigate', null]) {
    const r = await runWith('test', [], { gate: failGate({ action }), closed: [mergedDrill()] });
    assert.equal(r.result.revert, null, String(action));
    assert.equal(graphqlCalls(r).length, 0);
    assert.equal(r.result.detail.reverts[0].reason, `action-${action || 'unknown'}`);
    assert.equal(r.puts.length, 0);
  }
});

test('auto-revert: one revert per merge — a recorded one, or one found by its marker', async () => {
  // Recorded: the merger only waits for it (and tries to merge it).
  const recorded = await runWith('test', [], { gate: failGate(null, { reverts: [{ repo: REPO, pr: 400, merge_sha: sha(9001), watch_id: 1, revert_pr: 411, error: null, attempts: 1 }] }), closed: [mergedDrill()] });
  assert.equal(recorded.result.revert, null);
  assert.equal(recorded.result.detail.revert, 'revert-open');
  assert.equal(graphqlCalls(recorded).length, 0);
  // Opened earlier by the merger but not recorded: adopted, not opened again.
  const adopt = await runWith('test', [revertPr(411)], { gate: failGate(), closed: [mergedDrill()] });
  assert.deepEqual(adopt.result.revert, { repo: REPO, pr: 400, merge_sha: sha(9001), watch_id: 1, revert_pr: 411, error: null });
  assert.equal(graphqlCalls(adopt).length, 0);
  // Opened by someone else: left to a person.
  const theirs = await runWith('test', [revertPr(411, { user: { login: OWNER } })], { gate: failGate(), closed: [mergedDrill()] });
  assert.equal(theirs.result.revert, null);
  assert.equal(theirs.result.detail.reverts[0].reason, 'revert-exists');
  assert.equal(graphqlCalls(theirs).length, 0);
});

test('auto-revert: never a revert of a revert; its failed watch stops everything as revert-failed', async () => {
  // The failing watch is the merger's merged revert (#411).
  const gate = {
    watches: [watch(1, 400, 'failed', ['a'], 10, { action: 'revert', resolved_at: at(50), resolution: 'pruned' }),
      Object.assign(watch(2, 411, 'failed', ['kustomization apps'], 40, { action: 'revert' }), { merge_sha: sha(9411) })],
    merges: [{ repo: REPO, pr: 411, merge_sha: sha(9411), merged_at: at(40), path: 'revert' }],
    reverts: [{ repo: REPO, pr: 400, merge_sha: sha(9001), watch_id: 1, revert_pr: 411, error: null, attempts: 1, merged_at: at(40) }],
  };
  const r = await runWith('test', [drillPr(410)], { gate });
  assert.equal(r.result.revert, null);
  assert.equal(r.result.detail.revert, 'revert-failed');
  assert.deepEqual(r.result.detail.reverts, [{ pr: 411, step: 'failed', reason: 'revert-watch-failed' }]);
  assert.equal(graphqlCalls(r).length + r.puts.length, 0);
  // Same when only the merged PR's body says it is a revert.
  const body = await runWith('test', [], { gate: failGate(null, { merges: [] }), closed: [mergedDrill({ body: m.revertBody(REPO, 399, sha(9399)) })] });
  assert.equal(body.result.detail.revert, 'revert-failed');
  assert.equal(graphqlCalls(body).length, 0);
});

test('auto-revert: a revert GitHub refuses is recorded and stops merging; one retry, then no more', async () => {
  const refuse = () => ({ status: 200, headers: {}, body: { data: { revertPullRequest: null }, errors: [{ type: 'UNPROCESSABLE', message: 'merge conflict on apps/x' }] } });
  const r = await runWith('test', [drillPr(410)], { gate: failGate(), closed: [mergedDrill()], graphql: refuse });
  assert.deepEqual(r.result.revert, { repo: REPO, pr: 400, merge_sha: sha(9001), watch_id: 1, revert_pr: null, error: 'graphql-unprocessable' });
  assert.equal(r.result.detail.revert, 'revert-failed');
  assert.equal(r.puts.length, 0);
  assert.ok(!JSON.stringify(r.result).includes('merge conflict'), 'a code, never the message');
  const http = await runWith('test', [], { gate: failGate(), closed: [mergedDrill()], graphql: () => ({ status: 403, headers: {}, body: {} }) });
  assert.equal(http.result.revert.error, 'github-403');
  // After one failed try: one retry.
  const one = { repo: REPO, pr: 400, merge_sha: sha(9001), watch_id: 1, revert_pr: null, error: 'graphql-unprocessable', attempts: 1 };
  const retry = await runWith('test', [], { gate: failGate(null, { reverts: [one] }), closed: [mergedDrill()], graphql: created(412) });
  assert.equal(retry.result.revert.revert_pr, 412);
  // After two: never again.
  const done = await runWith('test', [], { gate: failGate(null, { reverts: [Object.assign({}, one, { attempts: 2 })] }), closed: [mergedDrill()] });
  assert.equal(done.result.revert, null);
  assert.equal(done.result.detail.revert, 'revert-failed');
  assert.equal(graphqlCalls(done).length, 0);
});

test('auto-revert: test mode reverts only a drill merge; on mode any merger merge; off nothing', async () => {
  const notDrill = mergedDrill({ head: { sha: sha(400), ref: 'renovate/thing', repo: { full_name: REPO } } });
  const gate = failGate(null, { merges: [] });
  const t = await runWith('test', [], { gate, closed: [notDrill] });
  assert.equal(t.result.detail.reverts[0].reason, 'not-drill');
  const on = await runWith('on', [], { gate, closed: [notDrill], graphql: created(411) });
  assert.equal(on.result.revert.revert_pr, 411);
  const off = await runWith('off', [], { gate, closed: [notDrill] });
  assert.equal(off.calls.length, 0);
});

test('auto-revert: the dry run reads everything and opens nothing', async () => {
  const r = await runWith('test', [], { gate: failGate(), closed: [mergedDrill()], dryRun: true });
  assert.equal(r.result.revert, null);
  assert.equal(graphqlCalls(r).length, 0);
  assert.equal(r.result.detail.reverts[0].error, 'dry-run');
});

// ------------------------------------------------------------ the revert path

const openRevert = (extra) => failGate(null, Object.assign({ reverts: [{ repo: REPO, pr: 400, merge_sha: sha(9001), watch_id: 1, revert_pr: 411, error: null, attempts: 1 }] }, extra || {}));

test('revert path: while the failure stands, only the exact revert merges, squash, recorded as path revert', async () => {
  const r = await runWith('test', [drillPr(30), revertPr(411)], { gate: openRevert(), closed: [mergedDrill()] });
  assert.equal(merged(r), 411);
  assert.equal(r.result.merge.path, 'revert');
  assert.deepEqual(r.puts.map((c) => c.body), [{ sha: sha(411), merge_method: 'squash' }]);
  assert.equal(skipped(r, 30), 'gate-revert-only', 'B waits');
});

test('revert path: the merger re-checks independently and rejects each forgery', async () => {
  const cases = [
    ['an extra file', revertPr(411, { changed_files: 3, files: INVERSE_FILES.concat([{ filename: 'apps/tools/drill/x.yaml', status: 'added', patch: '@@ -0,0 +1 @@\n+x: 1' }]) }), 'revert-diff'],
    ['a changed line', revertPr(411, { files: [INVERSE_FILES[0], Object.assign({}, INVERSE_FILES[1], { patch: '@@ -1,3 +1,2 @@\n resources:\n - netpol.yaml\n-- other.yaml' })] }), 'revert-diff'],
    ['a file it can\'t read in full', revertPr(411, { changed_files: 3 }), 'files-incomplete'],
    ['the wrong author', revertPr(411, { user: { login: BOT } }), 'gate-revert-only'],
    ['no triage status', revertPr(411, { statuses: [] }), 'no-status'],
    ['a status from someone else', revertPr(411, { statuses: [{ context: 'pr-triage/automerge-eligible', state: 'success', creator: { login: OWNER }, created_at: at(61), id: 1 }] }), 'no-status'],
    ['the no-automerge label', revertPr(411, { labels: [{ name: 'no-automerge' }] }), 'no-automerge'],
  ];
  for (const [what, pr, reason] of cases) {
    const r = await runWith('test', [pr], { gate: openRevert(), closed: [mergedDrill()] });
    assert.equal(r.puts.length, 0, what);
    assert.equal(skipped(r, 411), reason, what);
  }
  // A marker naming a human-merged PR whose watch also failed with action revert.
  const gate = openRevert();
  gate.watches.push(Object.assign(watch(2, 402, 'failed', ['a'], 25, { action: 'revert' }), { merge_sha: sha(9402) }));
  const human = { number: 402, created_at: at(3), state: 'closed', user: { login: OWNER }, head: { sha: sha(402), ref: 'fix', repo: { full_name: REPO } }, body: '', merged_at: at(25), merge_commit_sha: sha(9402), merged_by: OWNER, changed_files: 1, files: [DRILL_FILES[0]] };
  const forged = revertPr(413, { body: m.revertBody(REPO, 402, sha(9402)), changed_files: 1, files: [INVERSE_FILES[0]] });
  const r = await runWith('test', [forged], { gate, closed: [mergedDrill(), human] });
  assert.equal(r.puts.length, 0);
  assert.equal(skipped(r, 413), 'revert-merge');
  // A revert of a merge whose failure has resolved is no longer eligible.
  const resolved = openRevert();
  resolved.watches.push(Object.assign(watch(3, 499, 'failed', ['b'], 30, { action: 'revert' }), { merge_sha: sha(9499) }));
  resolved.watches[0].resolved_at = at(70);
  const other = Object.assign({}, human, { number: 499, merge_commit_sha: sha(9499) });
  const late = await runWith('test', [revertPr(411)], { gate: resolved, closed: [mergedDrill(), other] });
  assert.deepEqual(late.result.detail.reverts, [{ pr: 499, step: 'skip', reason: 'human-merge' }]);
  assert.equal(late.puts.length, 0, 'not merged: its failure resolved');
  // With another revert open, it is skipped by name.
  resolved.reverts.push({ repo: REPO, pr: 499, merge_sha: sha(9499), watch_id: 3, revert_pr: 498, error: null, attempts: 1 });
  const late2 = await runWith('test', [revertPr(411)], { gate: resolved, closed: [mergedDrill(), other] });
  assert.equal(skipped(late2, 411), 'revert-not-failing');
  assert.equal(late2.puts.length, 0);
});

test('rails: the gate stays closed until the revert\'s own watch is ok and the failure resolves', async () => {
  const after = openRevert();
  after.reverts[0].merged_at = at(80);
  after.merges.push({ repo: REPO, pr: 411, merge_sha: sha(9411), merged_at: at(80), path: 'revert' });
  // Merged, no watch yet: in-flight.
  assert.equal(m.gateFromRows(after, [REPO]).state, 'in-flight');
  // Its watch pending: in-flight.
  after.watches.push(Object.assign(watch(2, 411, 'pending', ['kustomization apps'], 80), { merge_sha: sha(9411) }));
  assert.equal(m.gateFromRows(after, [REPO]).state, 'in-flight');
  // Its watch ok, the failure not resolved yet: still closed, waiting.
  after.watches[1] = Object.assign(watch(2, 411, 'ok', ['kustomization apps'], 80), { merge_sha: sha(9411) });
  const waiting = await runWith('test', [drillPr(405)], { gate: after, closed: [mergedDrill()] });
  assert.equal(waiting.result.detail.revert, 'revert-merged');
  assert.equal(waiting.puts.length, 0);
  // The watcher resolved it: open, and B merges.
  after.watches[0].resolved_at = at(95);
  after.watches[0].resolution = 'pruned';
  const open = await runWith('test', [drillPr(405)], { gate: after, closed: [mergedDrill()] });
  assert.equal(merged(open), 405);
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
  const r = await runWith('on', [pr], { config: shadowFor('on') });
  assert.equal(r.puts.length, 0);
  assert.equal(skipped(r, 1), 'diff/no-approval');
  // Outside apps/, or not Renovate, the class path is gone too.
  assert.equal(skipped(await runWith('on', [renovatePr(1, { files: [Object.assign({}, renovatePr(1).files[0], { filename: 'infrastructure/x.yaml' })] })], { config: shadowFor('on') }), 1), 'paths/no-approval');
  assert.equal(skipped(await runWith('on', [renovatePr(1, { user: { login: 'someone' } })], { config: shadowFor('on') }), 1), 'author/no-approval');
});

test('approval path: the last merge label by the owner, no excluded path, not blocked', async () => {
  const human = (extra) => drillPr(1, Object.assign({ head: { sha: sha(1), ref: 'feat/thing', repo: { full_name: REPO } }, user: { login: 'someone' },
    files: [{ filename: 'apps/tools/thing/deployment.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a: 1\n+a: 2' }] }, extra || {}));
  const ok = await runWith('on', [human()], { config: shadowFor('on') });
  assert.equal(merged(ok), 1);
  assert.equal(ok.result.merge.path, 'approval');
  // merge-watched counts as approval too.
  assert.equal(merged(await runWith('on', [human({ labels: [{ name: 'merge-watched' }], events: [labeled('merge-watched', OWNER, 2)] })], { config: shadowFor('on') })), 1);
  const cases = [
    [{ events: [labeled('merge', OWNER, 2), labeled('merge', 'someone', 3, 99)] }, 'author/approval-actor'],
    [{ files: [{ filename: 'infrastructure/configs/x.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }] }, 'author/approval-paths'],
    [{ labels: [{ name: 'merge' }, { name: 'triage:blocked' }] }, 'author/blocked'],
  ];
  for (const [extra, reason] of cases) {
    const r = await runWith('on', [human(extra)], { config: shadowFor('on') });
    assert.equal(r.puts.length, 0, reason);
    assert.equal(skipped(r, 1), reason);
  }
});

// ------------------------------------------------------ on mode: the model path

const modelConfig = (mm, extra) => rules.loadConfig(CONFIG_TEXT.replace(/^merge_mode: .*$/m, 'merge_mode: "on"').replace(/^model_mode: .*$/m, `model_mode: "${mm}"`) + (extra || ''));
const MODEL_ON = modelConfig('on');
const ALLOWED = MODEL_ON.model_allowed[0];
const QUOTE = 'The label editor keeps its zoom level after a save.';
// A Renovate bump with a non-image line (no class path), published at review
// by the triage App on this head, with no merge label (no approval path).
function modelPr(n, extra) {
  const head = sha(n);
  const patch = '@@ -20,2 +20,2 @@\n-        image: thing/thing:1.2.3\n+        image: thing/thing:1.2.4\n-        replicas: 1\n+        replicas: 2';
  const files = [{ filename: 'apps/media/thing/deployment.yaml', status: 'modified', patch }];
  return renovatePr(n, Object.assign({
    title: `Update thing/thing to v1.2.4 (${n})`, body: `Release notes.\n\n${QUOTE}\n`, labels: [{ name: 'triage:review' }], files,
    diff: `diff --git a/apps/media/thing/deployment.yaml b/apps/media/thing/deployment.yaml\n--- a/apps/media/thing/deployment.yaml\n+++ b/apps/media/thing/deployment.yaml\n${patch}\n`,
    events: [labeled('triage:review', TRIAGE_APP, n + 1, n * 100)],
    comments: [{ id: n * 1000, user: { login: TRIAGE_APP }, performed_via_github_app: { slug: 'dtw-pr-triage' },
      body: `${rules.publishMarker(head, 'r1.c1', 'review')}\n**PR triage:** review` }],
  }, extra || {}));
}
// The gate rows the poll would have written for that PR: its job (payload
// rebuilt the way the merger rebuilds it) and one low result.
function modelGate(pr, job, row, more) {
  const built = rules.modelPayloadFor({ title: pr.title, body: pr.body, user_login: pr.user.login, files: pr.files, diff: pr.diff }, MODEL_ON);
  const j = Object.assign({ id: 7, repo: REPO, pr: pr.number, head_sha: pr.head.sha, payload_sha: built.payload_sha, truncated: false, status: 'done', payload: built.payload }, job || {});
  const r = Object.assign({ id: 70, job_id: j.id, payload_sha: j.payload_sha, verdict: 'low', confidence: 0.9, reasons: [{ code: 'patch-only', evidence: QUOTE }],
    model: ALLOWED.name, model_digest: `sha256:${ALLOWED.digest}`, reject_reason: null }, row || {});
  return Object.assign({}, OPEN_GATE, { model_jobs: [j].concat((more || {}).jobs || []), model_results: [r].concat((more || {}).results || []) });
}
const runModel = (pr, gate, mm) => runWith('on', [pr], { config: modelConfig(mm || 'on'), gate: gate || modelGate(pr) });

test('model path: model_mode on, every check re-derived, merges squash on the head and records path model', async () => {
  const pr = modelPr(1);
  const r = await runModel(pr);
  assert.equal(merged(r), 1);
  assert.deepEqual(r.puts[0].body, { sha: sha(1), merge_method: 'squash' });
  assert.equal(r.result.merge.path, 'model');
  // It read the diff itself, and the PR's comments and label events.
  assert.ok(r.calls.some((c) => c.url.endsWith(`/pulls/1`) && c.method === 'GET'));
  assert.ok(r.calls.some((c) => /\/issues\/1\/comments/.test(c.url)));
  // The same PR in shadow or off: no model merge (approval path missing).
  for (const mm of ['shadow', 'off']) {
    const x = await runModel(pr, null, mm);
    assert.equal(x.puts.length, 0, mm);
    assert.equal(skipped(x, 1), 'diff/no-approval');
  }
});

test('model path: refuses each failing shape even with an App success status', async () => {
  const pr = modelPr(1);
  const cases = [
    // A tampered row: whatever its stored flags say, the evidence is matched again.
    ['tampered row', modelGate(pr, null, { valid: true, kept: true, confidence: 0.95, reasons: [{ code: 'patch-only', evidence: 'A sentence that appears nowhere in the payload at all.', kept: true }] }), 'model-evidence'],
    ['result on an older payload, newer job pending', modelGate(pr, null, null, { jobs: [{ id: 8, repo: REPO, pr: 1, head_sha: sha(1), payload_sha: 'b'.repeat(64), truncated: false, status: 'pending' }] }), 'model-job-not-done'],
    ['result on an older payload, newer job done with no result', modelGate(pr, null, null, { jobs: [{ id: 8, repo: REPO, pr: 1, head_sha: sha(1), payload_sha: 'b'.repeat(64), truncated: false, status: 'done', payload: 'B' }] }), 'model-no-result'],
    ['truncated job', modelGate(pr, { truncated: true }), 'model-truncated'],
    ['disallowed digest', modelGate(pr, null, { model_digest: `sha256:${'0'.repeat(64)}` }), 'model-not-allowed'],
    ['disallowed model', modelGate(pr, null, { model: 'another:7b' }), 'model-not-allowed'],
    ['confidence 0.74', modelGate(pr, null, { confidence: 0.74 }), 'model-confidence'],
    ['verdict block', modelGate(pr, null, { verdict: 'block' }), 'model-verdict'],
    ['a rejected row only', modelGate(pr, null, { reject_reason: 'bad-schema' }), 'model-no-result'],
    ['two rows claim the job', modelGate(pr, null, null, { results: [{ id: 71, job_id: 7, payload_sha: modelGate(pr).model_jobs[0].payload_sha, verdict: 'low', confidence: 0.9, reasons: [], model: ALLOWED.name, model_digest: ALLOWED.digest, reject_reason: null }] }), 'model-ambiguous'],
    ['no job', Object.assign({}, OPEN_GATE), 'model-no-job'],
    ['the stored payload is not this PR\'s', modelGate(pr, { payload: modelGate(pr).model_jobs[0].payload.replace('Release notes.', 'Other notes.') }), 'model-payload'],
  ];
  for (const [name, gate, reason] of cases) {
    const r = await runModel(pr, gate);
    assert.equal(r.puts.length, 0, name);
    assert.equal(skipped(r, 1), `diff/${reason}/no-approval`, name);
  }
  const prCases = [
    ['human-applied triage:review', { events: [labeled('triage:review', TRIAGE_APP, 2, 200), unlabeled('triage:review', OWNER, 3, 300), labeled('triage:review', OWNER, 4, 400)] }, 'model-label-actor'],
    ['no review label', { labels: [{ name: 'triage:low-risk' }] }, 'model-label'],
    ['a human override on the head', { events: [labeled('triage:review', TRIAGE_APP, 2, 200), labeled('merge-watched', 'someone', 3, 300)] }, 'model-override'],
    ['R11 render pending', { comments: [Object.assign({}, modelPr(1).comments[0], { body: `${modelPr(1).comments[0].body}\n- R11: render pending` })] }, 'model-r11-pending'],
    ['no App comment on this head', { comments: [Object.assign({}, modelPr(1).comments[0], { body: rules.publishMarker(sha(2), 'r1.c1', 'review') })] }, 'model-no-comment'],
    ['a comment by someone else', { comments: [Object.assign({}, modelPr(1).comments[0], { user: { login: 'someone' } })] }, 'model-no-comment'],
    ['comment verdict not review', { comments: [Object.assign({}, modelPr(1).comments[0], { body: rules.publishMarker(sha(1), 'r1.c1', 'deep-review') })] }, 'model-comment-verdict'],
  ];
  for (const [name, extra, reason] of prCases) {
    const p = modelPr(1, extra);
    const r = await runModel(p, modelGate(pr));
    assert.equal(r.puts.length, 0, name);
    assert.equal(skipped(r, 1), `diff/${reason}/no-approval`, name);
  }
  // Status, author, draft, no-automerge: the merger's own checks come first.
  for (const [extra, reason] of [
    [{ statuses: [] }, 'no-status'],
    [{ statuses: [{ context: 'pr-triage/automerge-eligible', state: 'failure', creator: { login: TRIAGE_APP }, created_at: at(3), id: 1 }] }, 'status-failure'],
    [{ draft: true }, 'draft'],
    [{ labels: [{ name: 'triage:review' }, { name: 'no-automerge' }] }, 'no-automerge'],
  ]) assert.equal(skipped(await runModel(modelPr(1, extra), modelGate(pr)), 1), reason);
  assert.equal(skipped(await runModel(modelPr(1, { user: { login: 'someone' } }), modelGate(pr)), 1), 'author/model-author/no-approval');
});

test('model path, shadow: one log line per candidate, would-merge or refuse <reason>, and nothing merged', async () => {
  const pr = modelPr(1);
  const r = await runModel(pr, null, 'shadow');
  assert.equal(r.puts.length, 0);
  assert.ok(r.logs.includes('merge: PR 1: model path -> would-merge'), r.logs.join('\n'));
  assert.deepEqual(r.result.detail.model_shadow, { would_merge: 1, refused: 0 });
  // Shadow skips only the status check: the publish never sets it in shadow.
  const noStatus = await runModel(modelPr(1, { statuses: [] }), modelGate(pr), 'shadow');
  assert.ok(noStatus.logs.includes('merge: PR 1: model path -> would-merge'));
  const low = await runModel(pr, modelGate(pr, null, { confidence: 0.74 }), 'shadow');
  assert.ok(low.logs.includes('merge: PR 1: model path -> refuse model-confidence'));
  assert.deepEqual(low.result.detail.model_shadow, { would_merge: 0, refused: 1 });
  // A head with no job reads nothing more from GitHub for the model path.
  const none = await runModel(pr, OPEN_GATE, 'shadow');
  assert.ok(none.logs.includes('merge: PR 1: model path -> refuse model-no-job'));
  assert.ok(!none.calls.some((c) => /\/comments/.test(c.url)));
  assert.match(m.summary(none.result.detail), /, model shadow would-merge 0 refused 1$/);
  // In mode on and off, no shadow line.
  for (const mm of ['on', 'off']) assert.ok(!(await runModel(pr, null, mm)).logs.some((l) => /model path -> (would-merge|refuse)/.test(l)), mm);
});

// ----------------------------------- the class path needs the App's low-risk

// The model PR's fixture with an image-only patch: the class path's shape fits,
// but the App published it at review, so only the model path may merge it.
function imageModelPr(n, extra) {
  const patch = '@@ -20,1 +20,1 @@\n-        image: thing/thing:1.2.3\n+        image: thing/thing:1.2.4';
  return modelPr(n, Object.assign({
    files: [{ filename: 'apps/media/thing/deployment.yaml', status: 'modified', patch }],
    diff: `diff --git a/apps/media/thing/deployment.yaml b/apps/media/thing/deployment.yaml\n--- a/apps/media/thing/deployment.yaml\n+++ b/apps/media/thing/deployment.yaml\n${patch}\n`,
  }, extra || {}));
}

test('class path: an image-only PR the App published at review, with a valid model row, merges as model, not class', async () => {
  const pr = imageModelPr(1);
  const r = await runModel(pr);
  assert.equal(merged(r), 1);
  assert.equal(r.result.merge.path, 'model');
  // The model path's own reads ran: the PR's comments and its diff.
  assert.ok(r.calls.some((c) => /\/issues\/1\/comments/.test(c.url)));
});

test('class path: the same image-only review PR with a forged model row merges on no path', async () => {
  const pr = imageModelPr(1);
  const forged = modelGate(pr, null, { reasons: [{ code: 'patch-only', evidence: 'A sentence that appears nowhere in the payload at all.', kept: true }], valid: true });
  const r = await runModel(pr, forged);
  assert.equal(r.puts.length, 0);
  assert.equal(skipped(r, 1), 'class-verdict/model-evidence/no-approval');
});

test('class path: an image-only shape and an App success status are not enough without the App\'s low-risk', async () => {
  // At review with no model row: the class refusal leads the reason.
  const noRow = await runModel(imageModelPr(1), OPEN_GATE);
  assert.equal(noRow.puts.length, 0);
  assert.equal(skipped(noRow, 1), 'class-verdict/model-no-job/no-approval');
  // triage:low-risk applied by a person, not the App: not class.
  const byHand = renovatePr(1, { events: [labeled('triage:low-risk', OWNER, 2, 200)] });
  const h = await runWith('on', [byHand]);
  assert.equal(h.puts.length, 0);
  assert.equal(skipped(h, 1), 'class-label-actor/model-no-job/no-approval');
  // The App labelled it, then the label was removed and put back by hand.
  const relabelled = renovatePr(1, { events: [labeled('triage:low-risk', TRIAGE_APP, 2, 200), unlabeled('triage:low-risk', 'someone', 3, 300), labeled('triage:low-risk', 'someone', 4, 400)] });
  assert.equal(skipped(await runWith('on', [relabelled]), 1), 'class-label-actor/model-no-job/no-approval');
  // An App-set low-risk with a human override on the head: not class.
  const overridden = renovatePr(1, { labels: [{ name: 'triage:low-risk' }, { name: 'merge-watched' }],
    events: [labeled('triage:low-risk', TRIAGE_APP, 2, 200), labeled('merge-watched', 'someone', 3, 300)] });
  assert.equal(skipped(await runWith('on', [overridden]), 1), 'class-override/model-no-job/approval-actor');
  // An override before the latest force push belongs to an earlier commit.
  const earlier = renovatePr(1, { events: [labeled('triage:review', 'someone', 2, 200), { id: 250, event: 'head_ref_force_pushed', actor: { login: 'renovate[bot]' }, created_at: at(3) },
    labeled('triage:low-risk', TRIAGE_APP, 4, 400)] });
  assert.equal((await runWith('on', [earlier])).result.merge.path, 'class');
  // The label event alone, without the label on the PR now: not class.
  assert.equal(skipped(await runWith('on', [renovatePr(1, { labels: [] })]), 1), 'class-verdict/model-no-job/no-approval');
});

test('class path: an owner-approved image-only PR merges as approval, not class', async () => {
  // At review, with the owner's merge label.
  const review = renovatePr(1, { labels: [{ name: 'triage:review' }, { name: 'merge' }],
    events: [labeled('triage:review', TRIAGE_APP, 2, 200), labeled('merge', OWNER, 3, 300)] });
  const r = await runWith('on', [review]);
  assert.equal(merged(r), 1);
  assert.equal(r.result.merge.path, 'approval');
  // App-set low-risk plus the owner's merge label: the owner's label is a human
  // label on the head, so the class path stands aside and approval merges it.
  const lowRisk = renovatePr(1, { labels: [{ name: 'triage:low-risk' }, { name: 'merge' }],
    events: [labeled('triage:low-risk', TRIAGE_APP, 2, 200), labeled('merge', OWNER, 3, 300)] });
  assert.equal((await runWith('on', [lowRisk])).result.merge.path, 'approval');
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

test('config: merge_mode is off, test or on, quoted, and on as shipped', () => {
  assert.match(CONFIG_TEXT, /^merge_mode: "on"$/m);
  assert.equal(rules.loadConfig(CONFIG_TEXT).merge_mode, 'on');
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
  const fns = ['merger_beat(boolean, jsonb)', 'merger_reverts()', 'merger_resolve(bigint)', 'merger_revert(text, integer, text, bigint, integer, text)', 'merger_revert_merged(text, integer, text)'];
  // Table rights as before P9d; reverts and resolutions only through definer functions.
  assert.deepEqual(grantsTo(sql, 'triage_merge'), [
    'GRANT USAGE ON SCHEMA triage TO triage_merge;',
    'GRANT SELECT ON triage.watches TO triage_merge;',
    // P4c: the model path reads the queue itself; nothing else on those tables.
    'GRANT SELECT ON triage.model_jobs, triage.model_results TO triage_merge;',
    'GRANT SELECT, INSERT ON triage.merges TO triage_merge;',
    'GRANT USAGE ON SEQUENCE triage.merges_id_seq TO triage_merge;',
  ].concat(fns.map((f) => `GRANT EXECUTE ON FUNCTION triage.${f} TO triage_merge;`)));
  assert.ok(!grantsTo(sql, 'triage_merge').some((g) => /ON triage\.(reverts|watches)\b/.test(g) && /INSERT|UPDATE/.test(g)), 'no write on watches or reverts');
  for (const f of fns) {
    const revoke = sql.indexOf(`REVOKE ALL ON FUNCTION triage.${f} FROM PUBLIC;`);
    assert.ok(revoke >= 0 && revoke < sql.indexOf(`GRANT EXECUTE ON FUNCTION triage.${f} TO triage_merge;`), `PUBLIC loses ${f} first`);
  }
  for (const what of ['ALL TABLES IN SCHEMA triage', 'ALL SEQUENCES IN SCHEMA triage', 'ALL FUNCTIONS IN SCHEMA triage', 'SCHEMA triage']) {
    assert.ok(sql.includes(`REVOKE ALL ON ${what} FROM triage_merge;`), what);
  }
  const revoke = sql.indexOf('REVOKE ALL ON FUNCTION triage.merger_beat(boolean, jsonb) FROM PUBLIC;');
  assert.ok(revoke >= 0 && revoke < sql.indexOf('GRANT EXECUTE ON FUNCTION triage.merger_beat'), 'PUBLIC loses EXECUTE first');
  assert.match(sql, /ALTER ROLE triage_merge WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT\n\s+NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD :'merge_password';/);
  assert.match(sql, /RAISE EXCEPTION 'TRIAGE_MERGE_DB_PASSWORD is missing or too short'/);
  assert.match(sql, /SELECT 'triage role ready' AS status;\n$/);
  // The workflows' role reads merges and reverts (the revert path, the alert's
  // auto_revert), and gets none of the merger's functions.
  assert.deepEqual(grantsTo(sql, 'triage').filter((g) => /merges|reverts|merger_/.test(g)), ['GRANT SELECT ON triage.merges, triage.reverts TO triage;']);
});

test('schema: merges is additive, and merger_beat is a definer that upserts only the merger row', () => {
  const schema = read('triage/schema.sql');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS triage\.merges \(/);
  assert.match(schema, /CHECK \(path IN \('class', 'approval', 'test'\)\)/);
  // P9d widens it by name: drop and re-add, so it runs twice.
  assert.match(schema, /ALTER TABLE triage\.merges DROP CONSTRAINT IF EXISTS merges_path_check;\nALTER TABLE triage\.merges ADD CONSTRAINT merges_path_check CHECK \(path IN \('class', 'approval', 'test', 'revert', 'package', 'model'\)\);/);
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
  // Exact pins, in the shape Renovate bumps; the version itself is Renovate's.
  assert.equal(images.length, 3);
  assert.match(images[0], /^postgres:\d+\.\d+-alpine$/);
  assert.match(images[1], /^node:\d+\.\d+\.\d+-alpine\d+\.\d+$/);
  assert.equal(images[2], images[0]);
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

// ------------------------------------------------------ on mode: package path

// tailscale-operator's chart, the one automerge_packages entry, with a success
// status from the triage App on its head SHA.
const tsBody = (update, from, to) => `| Package | Type | Update | Change |\n|---|---|---|---|\n| [tailscale-operator](https://example.invalid/tailscale) | HelmChart | ${update} | \`${from}\` → \`${to}\` |\n`;
const tsPatch = (chart, from, to) => `@@ -24,7 +24,7 @@ spec:\n   chart:\n     spec:\n       chart: ${chart}\n-      version: ${from}\n+      version: ${to}\n       sourceRef:\n`;
const TS_FILE = 'infrastructure/tailscale/helmrelease.yaml';
function tailscalePr(n, extra) {
  return renovatePr(n, Object.assign({
    labels: [{ name: 'triage:deep-review' }], body: tsBody('minor', '1.104.7', '1.106.3'),
    files: [{ filename: TS_FILE, status: 'modified', patch: tsPatch('tailscale-operator', '1.104.7', '1.106.3') }],
  }, extra || {}));
}

test('package path: a tailscale-operator minor or patch merges, squash, on the head SHA, recorded as path package', async () => {
  const r = await runWith('on', [tailscalePr(1)]);
  assert.equal(merged(r), 1);
  assert.deepEqual(r.puts[0].body, { sha: sha(1), merge_method: 'squash' });
  assert.equal(r.result.merge.path, 'package');
  assert.ok(r.logs.includes('merge: PR 1: package path -> 200'), r.logs.join('\n'));
  const patch = tailscalePr(1, {
    body: tsBody('patch', '1.106.3', '1.106.4'),
    files: [{ filename: TS_FILE, status: 'modified', patch: tsPatch('tailscale-operator', '1.106.3', '1.106.4') }],
  });
  assert.equal((await runWith('on', [patch])).result.merge.path, 'package');
});

test('package path: the merger rejects each failing shape even with a success status', async () => {
  const extraFile = { filename: 'infrastructure/tailscale/kustomization.yaml', status: 'modified', patch: '@@ -1,3 +1,3 @@\n resources:\n-  - a.yaml\n+  - b.yaml\n' };
  const cases = [
    ['major', tailscalePr(1, { body: tsBody('major', '1.106.3', '2.0.0'), files: [{ filename: TS_FILE, status: 'modified', patch: tsPatch('tailscale-operator', '1.106.3', '2.0.0') }] }), /package-update|package-change/],
    ['extra file', tailscalePr(1, { changed_files: 2, files: tailscalePr(1).files.concat(extraFile) }), /package-files/],
    ['rename', tailscalePr(1, { files: [Object.assign({}, tailscalePr(1).files[0], { status: 'renamed', previous_filename: 'infrastructure/old/helmrelease.yaml' })] }), /package-files/],
    ['a second changed line', tailscalePr(1, { files: [{ filename: TS_FILE, status: 'modified', patch: `${tsPatch('tailscale-operator', '1.104.7', '1.106.3')}@@ -40,1 +40,1 @@\n-      logging: info\n+      logging: debug\n` }] }), /package-change/],
    ['a different chart in the same directory', tailscalePr(1, {
      body: tsBody('minor', '1.0.0', '1.1.0').replace('[tailscale-operator]', '[other-chart]'),
      files: [{ filename: 'infrastructure/tailscale/other.yaml', status: 'modified', patch: tsPatch('other-chart', '1.0.0', '1.1.0') }],
    }), /^paths\/no-approval$/],
    ['no Renovate table', tailscalePr(1, { body: '' }), /package-change/],
    ['no-automerge', tailscalePr(1, { labels: [{ name: 'triage:deep-review' }, { name: 'no-automerge' }] }), /^no-automerge$/],
    ['not Renovate', tailscalePr(1, { user: { login: 'someone' } }), /^author\/author\//],
    ['blocked', tailscalePr(1, { labels: [{ name: 'triage:blocked' }] }), /\/blocked\//],
    ['draft', tailscalePr(1, { draft: true }), /^draft$/],
  ];
  for (const [name, pr, want] of cases) {
    const r = await runWith('on', [pr], { config: shadowFor('on') });
    assert.equal(r.puts.length, 0, name);
    assert.match(String(skipped(r, 1)), want, name);
  }
  // Off and test modes never take the package path.
  assert.equal((await runWith('test', [tailscalePr(1)])).puts.length, 0);
  assert.equal((await runWith('off', [tailscalePr(1)])).puts.length, 0);
});

test('class, approval and package paths under model_mode on: the same PRs stay unmerged, with the model path\'s refusal in the reason', async () => {
  const on = rules.loadConfig(CONFIG_TEXT.replace(/^merge_mode: .*$/m, 'merge_mode: "on"').replace(/^model_mode: .*$/m, 'model_mode: "on"'));
  const human = (extra) => drillPr(1, Object.assign({ head: { sha: sha(1), ref: 'feat/thing', repo: { full_name: REPO } }, user: { login: 'someone' },
    files: [{ filename: 'apps/tools/thing/deployment.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a: 1\n+a: 2' }] }, extra || {}));
  const cases = [
    ['class: an extra non-image line', renovatePr(1, { files: [{ filename: 'apps/media/thing/deployment.yaml', status: 'modified',
      patch: '@@ -20,2 +20,2 @@\n-        image: thing/thing:1.2.3\n+        image: thing/thing:1.2.4\n-        replicas: 1\n+        replicas: 3' }] }), 'diff/model-no-job/no-approval'],
    ['class: outside apps/', renovatePr(1, { files: [Object.assign({}, renovatePr(1).files[0], { filename: 'infrastructure/x.yaml' })] }), 'paths/model-no-job/no-approval'],
    ['class: not Renovate', renovatePr(1, { user: { login: 'someone' } }), 'author/model-author/no-approval'],
    ['approval: a later merge label by someone else', human({ events: [labeled('merge', OWNER, 2), labeled('merge', 'someone', 3, 99)] }), 'author/model-author/approval-actor'],
    ['approval: an excluded path', human({ files: [{ filename: 'infrastructure/configs/x.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }] }), 'author/model-author/approval-paths'],
    ['approval: blocked', human({ labels: [{ name: 'merge' }, { name: 'triage:blocked' }] }), 'author/model-author/blocked'],
    ['package: a different chart in the same directory', tailscalePr(1, {
      body: tsBody('minor', '1.0.0', '1.1.0').replace('[tailscale-operator]', '[other-chart]'),
      files: [{ filename: 'infrastructure/tailscale/other.yaml', status: 'modified', patch: tsPatch('other-chart', '1.0.0', '1.1.0') }],
    }), 'paths/model-no-job/no-approval'],
  ];
  for (const [name, pr, reason] of cases) {
    const r = await runWith('on', [pr], { config: on });
    assert.equal(r.puts.length, 0, name);
    assert.equal(skipped(r, 1), reason, name);
  }
  // The approval and package paths still merge under model_mode on.
  const ok = await runWith('on', [human()], { config: on });
  assert.equal(merged(ok), 1);
  assert.equal(ok.result.merge.path, 'approval');
  const pkg = await runWith('on', [tailscalePr(1)], { config: on });
  assert.equal(pkg.result.merge.path, 'package');
});

test('package path: packageReason checks the patch itself, not only the parsed change', () => {
  const cfg = configFor('on');
  const pr = tailscalePr(1);
  const full = { user: pr.user, body: pr.body, changed_files: 1 };
  assert.deepEqual(m.packageReason(full, pr.files, ['triage:deep-review'], cfg), { entry: cfg.automerge_packages[0], reason: null });
  const noPatch = [Object.assign({}, pr.files[0], { patch: undefined })];
  const np = m.packageReason(full, noPatch, [], cfg);
  assert.ok(!(np.entry && np.reason === null), 'no patch: not provably one version line');
  assert.equal(m.packageReason(full, pr.files, ['triage:blocked'], cfg).reason, 'blocked');
});
