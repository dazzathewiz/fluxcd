'use strict';
// Run with: node --test apps/tools/n8n/triage/
// The local-model review queue (shadow): the payload, evidence checks and
// outcome in rules.js, the TriageModelHook workflow, and the poll's queue
// branch, which must leave every GitHub plan exactly as it was.
// The SQL itself runs against Postgres in model-db.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rules = require('./rules.js');
const h = require('./poll-harness.js');

const HERE = __dirname;
const N8N = path.join(HERE, '..');
const read = (p) => fs.readFileSync(path.join(N8N, p), 'utf8');
const CONFIG_TEXT = read('triage/config.yaml');
const CONFIG = rules.loadConfig(CONFIG_TEXT);
const FX = JSON.parse(read('triage/fixtures/model/payload.json'));
const HOOK = JSON.parse(read('workflows/triage-model-hook.json'));
const MODEL = CONFIG.model_allowed[0];
const SHA = (c) => c.repeat(40);
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const withLine = (text, key, line) => {
  const re = new RegExp(`^${key}: .*$`, 'm');
  assert.ok(re.test(text), `config.yaml has a ${key} line`);
  return text.replace(re, line);
};
// The repo's config with model_mode shadow, whatever the repo itself runs.
const SHADOW_TEXT = withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "shadow"');

// ------------------------------------------------------------ config

test('config: model_mode is on, quoted, with the values the plan sets', () => {
  assert.match(CONFIG_TEXT, /^model_mode: "on"$/m);
  assert.equal(CONFIG.model_mode, 'on');
  assert.equal(CONFIG.model_merge_min_confidence, 0.75);
  assert.deepEqual(CONFIG.model_allowed, [{ name: 'qwen3.6:35b-a3b', digest: '0ce5ff81f9ffdf89dd8192ca7b5d34cefd8996a875b3aaaaafaf5c4813569eba' }]);
  assert.deepEqual([CONFIG.model_max_attempts, CONFIG.model_lease_min, CONFIG.model_claim_max, CONFIG.model_diff_max, CONFIG.model_body_max], [3, 30, 3, 15000, 30000]);
});

test('config: model_mode on is accepted; anything else is rejected', () => {
  assert.equal(rules.loadConfig(withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "on"')).model_mode, 'on');
  assert.throws(() => rules.loadConfig(withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "maybe"')), /model_mode must be one of off, shadow, on/);
  assert.equal(rules.loadConfig(withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "off"')).model_mode, 'off');
  // Missing keys: off, with the defaults.
  const bare = CONFIG_TEXT.slice(0, CONFIG_TEXT.indexOf('\n# Local-model review'));
  assert.equal(rules.loadConfig(bare).model_mode, 'off');
});

test('config: confidence in (0, 1], integer bounds, model entries checked', () => {
  const bad = [
    ['model_merge_min_confidence', 'model_merge_min_confidence: 0', /\(0, 1\]/],
    ['model_merge_min_confidence', 'model_merge_min_confidence: 1.5', /\(0, 1\]/],
    ['model_merge_min_confidence', 'model_merge_min_confidence: high', /\(0, 1\]/],
    ['model_max_attempts', 'model_max_attempts: 0', /model_max_attempts must be an integer from 1 to 10/],
    ['model_lease_min', 'model_lease_min: 999', /model_lease_min must be an integer from 1 to 240/],
    ['model_claim_max', 'model_claim_max: "3"', /model_claim_max must be an integer/],
    ['model_diff_max', 'model_diff_max: 0', /model_diff_max/],
    ['model_body_max', 'model_body_max: -1', /model_body_max/],
    ['model_body_max', 'model_body_max: 45001', /model_diff_max \+ model_body_max must be at most 60000 \(is 60001\)/],
    ['model_diff_max', 'model_diff_max: 50000', /model_diff_max \+ model_body_max must be at most 60000/],
  ];
  for (const [key, line, err] of bad) assert.throws(() => rules.loadConfig(withLine(CONFIG_TEXT, key, line)), err, line);
  assert.equal(rules.loadConfig(withLine(CONFIG_TEXT, 'model_merge_min_confidence', 'model_merge_min_confidence: 1')).model_merge_min_confidence, 1);
  const atLimit = rules.loadConfig(withLine(CONFIG_TEXT, 'model_body_max', 'model_body_max: 45000'));
  assert.equal(atLimit.model_diff_max + atLimit.model_body_max, 60000, 'the sum may reach 60000');
  assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace(/digest: "0ce5[0-9a-f]+"/, 'digest: "ABC"')), /digest must be 64 lowercase hex/);
  assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace('    digest: "0ce5', '    tag: x\n    digest: "0ce5')), /model_allowed\[0\] has unknown key\(s\) tag/);
  const none = CONFIG_TEXT.replace(/model_allowed:\n {2}- name: .*\n {4}digest: .*\n/, 'model_allowed: []\n');
  assert.throws(() => rules.loadConfig(none), /model_allowed must list a model unless model_mode is off/);
  assert.equal(rules.loadConfig(withLine(none, 'model_mode', 'model_mode: "off"')).model_allowed.length, 0);
});

// ------------------------------------------------------------ payload

// The benchmark's own caps, so the recorded packet does not depend on config.yaml.
const BENCH_CAPS = { model_diff_max: 6000, model_body_max: 12000 };

test('payload: byte for byte the recorded benchmark packet (PR 203, Renovate table stripped)', () => {
  const p = FX.pr203;
  const b = rules.buildModelPayload({ title: p.title }, p.files.map((filename) => ({ filename })), p.diff, p.body, [], BENCH_CAPS);
  assert.equal(b.payload, p.expected);
  assert.equal(b.payload_sha, sha256(p.expected));
  assert.equal(b.truncated, false);
  assert.ok(!b.payload.includes('This PR contains the following updates'), 'table removed');
  assert.ok(!b.payload.includes('### Configuration'), 'cut at Configuration');
});

test('payload: cuts count code points, as the benchmark does, and mark truncated', () => {
  for (const c of FX.synthetic) {
    const b = rules.buildModelPayload({ title: c.title }, c.files, c.diff, c.body, null, { model_diff_max: c.diff_max, model_body_max: c.body_max });
    assert.equal(b.payload, c.expected, c.name);
    assert.equal(b.truncated, true, c.name);
  }
  const p = FX.pr203;
  const cutDiff = rules.buildModelPayload({ title: p.title }, p.files, p.diff, p.body, [], { model_diff_max: 100, model_body_max: 12000 });
  assert.equal(cutDiff.truncated, true);
  assert.ok(cutDiff.payload.includes(`DIFF:\n${p.diff.slice(0, 100)}\n\nPR BODY`));
  const cutBody = rules.buildModelPayload({ title: p.title }, p.files, p.diff, p.body, [], { model_diff_max: 6000, model_body_max: 500 });
  assert.equal(cutBody.truncated, true);
});

test('payload: under config.yaml, a body up to 30000 and a diff up to 15000 are not cut', () => {
  const p = FX.pr203;
  const run = (diff, body) => rules.buildModelPayload({ title: p.title }, p.files, diff, body, [], CONFIG);
  // Past the benchmark caps (12000 and 6000), inside the new ones.
  for (const n of [12001, 20000, 30000]) {
    const body = 'n'.repeat(n);
    const b = run(p.diff.slice(0, 100), body);
    assert.equal(b.truncated, false, `body ${n}`);
    assert.ok(b.payload.endsWith(`\n${body}`), `body ${n} whole`);
  }
  for (const n of [6001, 10000, 15000]) {
    const diff = 'd'.repeat(n);
    const b = run(diff, 'notes');
    assert.equal(b.truncated, false, `diff ${n}`);
    assert.ok(b.payload.includes(`DIFF:\n${diff}\n\nPR BODY`), `diff ${n} whole`);
  }
  // Past the new caps: cut at them, and marked.
  const longBody = run('d', 'n'.repeat(30001));
  assert.equal(longBody.truncated, true);
  assert.ok(longBody.payload.endsWith(`\n${'n'.repeat(30000)}`));
  assert.ok(!longBody.payload.includes('n'.repeat(30001)));
  const longDiff = run('d'.repeat(15001), 'notes');
  assert.equal(longDiff.truncated, true);
  assert.ok(longDiff.payload.includes(`DIFF:\n${'d'.repeat(15000)}\n\nPR BODY`));
});

test('payload: DEPENDANTS only for a package that has them; null with no release-note text', () => {
  const p = FX.pr203;
  const deps = CONFIG.dependants['inventree/inventree'];
  const b = rules.buildModelPayload({ title: p.title }, p.files, p.diff, p.body, deps, CONFIG);
  assert.equal(b.payload, `${p.expected}\n\nDEPENDANTS:\n${deps[0].check}`);
  assert.notEqual(b.payload_sha, sha256(p.expected));
  const table = 'This PR contains the following updates:\n\n| Package | Change |\n|---|---|\n| x | `1` → `2` |\n\n---\n\n### Configuration\n\nx';
  assert.equal(rules.buildModelPayload({ title: 't' }, [], 'diff', table, [], CONFIG), null);
  assert.equal(rules.buildModelPayload({ title: 't' }, [], 'diff', '<!-- only a comment -->', [], CONFIG), null);
  assert.equal(rules.buildModelPayload({ title: 't' }, [], null, 'notes', [], CONFIG), null, 'no diff, no job');
  assert.match(rules.buildModelPayload({ title: 'x - autoclosed' }, ['a'], 'd', 'notes', [], CONFIG).payload, /^TITLE: x\nFILES: a\n/);
});

test('normMd: the benchmark norm_md, case for case', () => {
  for (const c of FX.norm_md) assert.equal(rules.normMd(c.in), c.out, JSON.stringify(c.in));
  assert.equal(rules.normMd('[#&#8203;12850](https://e.test/x) Tokens → `v2`'), '12850 tokens -> v2');
  assert.equal(rules.normMd('A​B &#X200B;C'), 'ab c');
  assert.equal(rules.normMd(null), '');
});

// ------------------------------------------------------------ validation

const PAYLOAD = FX.pr203.expected;
const JOB = () => ({ id: 7, repo: 'o/r', pr: 203, head_sha: SHA('a'), payload: PAYLOAD, payload_sha: sha256(PAYLOAD), truncated: false, status: 'claimed', lease_token: 'f'.repeat(64), lease_expired: false });
const LINE = 'Tokens are now issued in the v2 format and might be longer.';
const BODY = (o) => Object.assign({
  job_id: 7, lease_token: 'f'.repeat(64), head_sha: SHA('a'), model: MODEL.name, model_digest: MODEL.digest,
  verdict: 'review', confidence: 0.8, reasons: [{ code: 'api-change', evidence: LINE }], summary: 'API tokens change format.',
}, o || {});
const check = (o, job) => rules.validateModelResult(job === undefined ? JOB() : job, BODY(o), CONFIG);

test('validate: a verbatim quote passes, and the stored fields come back', () => {
  assert.ok(PAYLOAD.includes(LINE));
  const v = check();
  assert.equal(v.valid, true);
  assert.equal(v.reject_reason, null);
  assert.deepEqual(v.reasons, [{ code: 'api-change', evidence: LINE, kept: true }]);
  assert.equal(v.verdict, 'review');
  assert.equal(v.confidence, 0.8);
  assert.equal(v.model, MODEL.name);
  assert.equal(check({ model_digest: `sha256:${MODEL.digest}` }).valid, true, 'a sha256: prefix is the same digest');
});

test('validate: a quote that differs only in markdown passes once normalised', () => {
  const raw = PAYLOAD.split('\n').find((l) => l.includes('#&#8203;12850'));
  assert.ok(raw, 'the payload line has a link and a zero-width entity');
  const plain = '#12850 Tokens are now issued in the v2 format and might be longer';
  assert.ok(!PAYLOAD.includes(plain), 'not verbatim');
  assert.equal(check({ reasons: [{ code: 'tokens', evidence: plain }] }).valid, true);
});

test('validate: fabricated, elided and too-short evidence is dropped; nothing left is evidence-not-found', () => {
  const v = check({
    reasons: [
      { code: 'made-up', evidence: 'Drops support for PostgreSQL 15 entirely.' },
      { code: 'elided', evidence: 'Tokens are now issued ... longer' },
      { code: 'unicode-elided', evidence: 'Tokens are now issued in the v2 format…' },
    ],
  });
  assert.equal(v.valid, false);
  assert.equal(v.reject_reason, 'evidence-not-found');
  assert.deepEqual(v.reasons.map((r) => [r.kept, r.why]), [[false, 'not-found'], [false, 'elided'], [false, 'elided']]);
  assert.equal(check({ reasons: [{ code: 'short', evidence: 'v2 format' }] }).reject_reason, 'evidence-not-found');
  assert.equal(check({ reasons: [{ code: 'short', evidence: 'v2 format' }] }).reasons[0].why, 'too-short');
  // One good reason is enough; the bad one stays, marked.
  const mixed = check({ reasons: [{ code: 'made-up', evidence: 'Drops support for PostgreSQL 15 entirely.' }, { code: 'api-change', evidence: LINE }] });
  assert.equal(mixed.valid, true);
  assert.deepEqual(mixed.reasons.map((r) => r.kept), [false, true]);
});

test('validate: lease, job state and head are checked before anything else', () => {
  assert.equal(check({ lease_token: 'e'.repeat(64) }).reject_reason, 'bad-lease');
  assert.equal(check({ lease_token: undefined }).reject_reason, 'bad-lease');
  assert.equal(check({ job_id: 8 }).reject_reason, 'bad-lease');
  assert.equal(check({}, Object.assign(JOB(), { lease_expired: true })).reject_reason, 'bad-lease');
  assert.equal(check({}, Object.assign(JOB(), { status: 'done', lease_token: null })).reject_reason, 'bad-lease');
  assert.equal(check({}, Object.assign(JOB(), { status: 'pending', lease_token: null })).reject_reason, 'bad-lease');
  assert.equal(check({}, null).reject_reason, 'bad-lease');
  assert.equal(check({}, Object.assign(JOB(), { status: 'superseded' })).reject_reason, 'superseded');
  assert.equal(check({ head_sha: SHA('b') }).reject_reason, 'stale-head');
  // A bad schema on a stale head is still stale-head: the order is fixed.
  assert.equal(check({ head_sha: SHA('b'), verdict: 'maybe' }).reject_reason, 'stale-head');
});

test('validate: a model or digest not in model_allowed is rejected', () => {
  assert.equal(check({ model: 'other:7b' }).reject_reason, 'model-not-allowed');
  assert.equal(check({ model_digest: 'a'.repeat(64) }).reject_reason, 'model-not-allowed');
  assert.equal(check({ model_digest: undefined }).reject_reason, 'model-not-allowed');
});

test('validate: every schema failure is bad-schema', () => {
  const r = (o) => [{ code: 'api-change', evidence: LINE }].map((x) => Object.assign({}, x, o));
  const cases = {
    'verdict not low/review/block': { verdict: 'merge' },
    'verdict missing': { verdict: undefined },
    'confidence a string': { confidence: '0.9' },
    'confidence above 1': { confidence: 1.2 },
    'confidence below 0': { confidence: -0.1 },
    'confidence NaN': { confidence: NaN },
    'no reasons': { reasons: [] },
    'four reasons': { reasons: r({}).concat(r({}), r({}), r({})) },
    'reasons not a list': { reasons: { code: 'x', evidence: LINE } },
    'code not kebab-case': { reasons: r({ code: 'API_change' }) },
    'code over 40 chars': { reasons: r({ code: 'a'.repeat(41) }) },
    'code missing': { reasons: [{ evidence: LINE }] },
    'evidence not a string': { reasons: r({ evidence: 42 }) },
    'reason with an extra key': { reasons: r({ note: 'x' }) },
    'summary over 600 chars': { summary: 'x'.repeat(601) },
    'summary missing': { summary: undefined },
    'an unknown top-level key': { extra: true },
  };
  for (const [name, o] of Object.entries(cases)) {
    const body = BODY(o);
    for (const k of Object.keys(o)) if (o[k] === undefined) delete body[k];
    assert.equal(rules.validateModelResult(JOB(), body, CONFIG).reject_reason, 'bad-schema', name);
  }
  assert.equal(rules.validateModelResult(JOB(), 'not json', CONFIG).reject_reason, 'bad-lease');
  assert.equal(check({ reasons: r({ code: 'a'.repeat(40) }) }).valid, true, '40 chars is fine');
  assert.equal(check({ summary: 'x'.repeat(600) }).valid, true);
});

// ------------------------------------------------------------ outcome

test('outcome: merge only for a valid, confident low on a full payload while the rules say review', () => {
  const res = (o) => Object.assign({ valid: true, verdict: 'low', confidence: 0.75 }, o || {});
  const job = (o) => Object.assign({ status: 'done', truncated: false }, o || {});
  const pr = (o) => Object.assign({ verdict: 'review', r11_pending: false }, o || {});
  const out = (r, j, p) => rules.modelOutcome(res(r), job(j), CONFIG, pr(p));
  assert.equal(out(), 'merge');
  assert.equal(out({ confidence: 0.74 }), 'escalate');
  assert.equal(out({ verdict: 'review', confidence: 0.99 }), 'escalate');
  assert.equal(out({ verdict: 'block', confidence: 0.99 }), 'escalate');
  assert.equal(out({}, { truncated: true }), 'escalate');
  assert.equal(out({}, {}, { r11_pending: true }), 'escalate');
  assert.equal(out({}, {}, { verdict: 'low-risk' }), 'escalate');
  assert.equal(out({}, {}, { verdict: 'deep-review' }), 'escalate');
  assert.equal(out({}, {}, { verdict: null }), 'escalate');
  assert.equal(out({ valid: false }), 'escalate');
  assert.equal(out({}, { status: 'failed' }), 'escalate');
  assert.equal(out({}, { status: 'superseded' }), 'escalate');
  assert.equal(rules.modelOutcome(null, { status: 'failed' }, CONFIG, null), 'escalate', 'a failed job with no result');
});

// ------------------------------------------------------------ planModelQueue

test('planModelQueue: queues a Renovate PR at review that has release notes; off does nothing', () => {
  const p = FX.pr203;
  const pr = (o) => Object.assign({
    repo: 'o/r', number: 203, head_sha: SHA('a'), draft: false, user_login: 'renovate[bot]', title: p.title,
    body: p.body, files: p.files.map((filename) => ({ filename, patch: '' })), diff: p.diff, verdict: 'review',
  }, o || {});
  const q = rules.planModelQueue([pr()], [{ repo: 'o/r', open: [203] }], [], CONFIG);
  assert.equal(q.enqueue.length, 1);
  assert.equal(q.enqueue[0].payload_sha, sha256(q.enqueue[0].payload));
  assert.deepEqual(q.seen, [{ repo: 'o/r', pr: 203, head_sha: SHA('a'), known: true, payload_sha: q.enqueue[0].payload_sha }]);
  const none = (o) => rules.planModelQueue([pr(o)], [], [], CONFIG);
  assert.equal(none({ verdict: 'low-risk' }).enqueue.length, 0);
  assert.equal(none({ verdict: 'low-risk' }).seen[0].known, true);
  assert.equal(none({ user_login: 'someone' }).enqueue.length, 0);
  assert.equal(none({ draft: true }).enqueue.length, 0);
  assert.equal(none({ verdict: null }).seen[0].known, false, 'no verdict yet: unknown');
  assert.equal(none({ diff: null }).seen[0].known, false, 'no diff: unknown');
  assert.equal(none({ body: '' }).seen[0].payload_sha, null, 'no notes: known, nothing queued');
  const off = rules.loadConfig(withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "off"'));
  assert.equal(rules.planModelQueue([pr()], [], [], off), null);
  const r = rules.planModelQueue([], [], [{ id: 1, valid: true, verdict: 'low', confidence: 0.9, job_status: 'done', truncated: false, verdict_now: 'review', r11_pending: false }], CONFIG);
  assert.deepEqual(r.outcomes, [{ id: 1, outcome: 'merge' }]);
});

// Open PRs for modelReads and the PR read URLs node: number, head, author,
// created_at (older first by day), draft.
const listPr = (n, head, o) => Object.assign({
  number: n, url: `https://api.github.com/repos/o/r/pulls/${n}`, issue_url: `https://api.github.com/repos/o/r/issues/${n}`,
  draft: false, user: { login: 'renovate[bot]' }, head: { sha: head, ref: `renovate/x-${n}` }, body: '',
  created_at: `2026-11-${String(n % 28 + 1).padStart(2, '0')}T00:00:00Z`,
  base: { repo: { full_name: 'o/r', url: 'https://api.github.com/repos/o/r', owner: { login: 'owner' } } },
}, o || {});

test('modelReads: new heads first, then catch-up heads oldest first in what per_run_cap leaves; off reads none', () => {
  const cap3 = Object.assign({}, CONFIG, { per_run_cap: 3 });
  const prs = [listPr(5, SHA('5')), listPr(1, SHA('1')), listPr(2, SHA('2')), listPr(3, SHA('3'), { user: { login: 'someone' } }),
    listPr(4, SHA('4'), { draft: true }), listPr(6, SHA('6'))];
  const lists = [{ repo: 'o/r', response: { statusCode: 200, headers: {}, body: prs } }];
  const k = (n) => `o/r#${n}@${SHA(String(n))}`;
  // 3 and 6 are new heads; 1, 2, 4 (a draft) and 5 have a review verdict and no job.
  const picked = rules.selectPRs(lists, [k(1), k(2), k(4), k(5)], cap3);
  assert.deepEqual(picked.selected.map((s) => s.number), [3, 6]);
  const r = rules.modelReads(lists, picked.selected, [k(1), k(2), k(4), k(5)], cap3);
  // 3 isn't Renovate's, so no diff, but it takes a slot: one is left, for 1.
  assert.deepEqual(r, { diff: [k(6), k(1)], catch_up: [k(1)], deferred: [k(2), k(5)] });
  // A full cap of new heads leaves no catch-up; a 304 list lists nothing.
  const full = rules.modelReads(lists, picked.selected, [k(1)], Object.assign({}, cap3, { per_run_cap: 2 }));
  assert.deepEqual(full, { diff: [k(6)], catch_up: [], deferred: [k(1)] });
  assert.deepEqual(rules.modelReads([{ repo: 'o/r', response: { statusCode: 304 } }], [], [k(1)], cap3), { diff: [], catch_up: [], deferred: [] });
  const off = rules.loadConfig(withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "off"'));
  assert.deepEqual(rules.modelReads(lists, picked.selected, [k(1)], off), { diff: [], catch_up: [], deferred: [] });
});

test('PR read URLs: asks for a diff for exactly the heads modelReads picks, across caps and modes', () => {
  const node = h.nodeOf(h.POLL, 'PR read URLs');
  const prs = [listPr(5, SHA('5')), listPr(1, SHA('1')), listPr(2, SHA('2')), listPr(3, SHA('3'), { user: { login: 'someone' } }),
    listPr(4, SHA('4'), { draft: true }), listPr(6, SHA('6')),
    listPr(7, SHA('7'), { user: { login: `${CONFIG.merger_app_slug}[bot]` }, body: `<!-- merger-revert: pr=9 merge=${SHA('e')} -->` })];
  const k = (n) => `o/r#${n}@${SHA(String(n))}`;
  const seen = [k(1), k(2), k(4), k(5)];
  for (const [cap, mode] of [[3, 'shadow'], [2, 'shadow'], [10, 'shadow'], [1, 'shadow'], [10, 'off']]) {
    let text = withLine(withLine(CONFIG_TEXT, 'per_run_cap', `per_run_cap: ${cap}`), 'model_mode', `model_mode: "${mode}"`);
    text = withLine(text, 'repos', 'repos: ["o/r"]');
    const cfg = rules.loadConfig(text);
    const list = { statusCode: 200, headers: {}, body: prs };
    const out = {
      'Start run': [{ json: { repo: 'o/r', seen, model_missing: seen, config_body: text, publications: {} } }],
      'List PRs': [{ json: list }],
      'Get PR': prs.map((p, i) => ({ json: { statusCode: 200, headers: {}, body: p }, pairedItem: { item: i } })),
    };
    const items = h.code(node, out, out['Get PR'], 0);
    const asked = items.filter((it) => it.json.diff_url !== 'https://api.github.com/rate_limit').map((it) => it.json.key);
    const lists = [{ repo: 'o/r', response: list }];
    const want = rules.modelReads(lists, rules.selectPRs(lists, seen, cfg).selected, seen, cfg).diff;
    assert.deepEqual(asked.slice().sort(), want.slice().sort(), `cap ${cap}, ${mode}`);
    for (const it of items) if (want.includes(it.json.key)) assert.equal(it.json.diff_url, prs.find((p) => it.json.key.startsWith(`o/r#${p.number}@`)).url);
  }
});

// ------------------------------------------------------------ the hook workflow

const hookNode = (name) => h.nodeOf(HOOK, name);
const hookNext = (name, branch) => (((HOOK.connections[name] || {}).main || [])[branch || 0] || []).map((l) => l.node);

test('hook: three POST webhooks behind Header Auth, answered by the Respond node', () => {
  const hooks = HOOK.nodes.filter((n) => n.type === 'n8n-nodes-base.webhook');
  assert.deepEqual(hooks.map((n) => [n.name, n.parameters.httpMethod, n.parameters.path]),
    [['Claim', 'POST', 'triage/claim'], ['Heartbeat', 'POST', 'triage/heartbeat'], ['Result', 'POST', 'triage/result']]);
  for (const n of hooks) {
    assert.equal(n.parameters.authentication, 'headerAuth', n.name);
    assert.equal(n.parameters.responseMode, 'responseNode', n.name);
    assert.deepEqual(n.credentials, { httpHeaderAuth: { id: 'triageModelTok01', name: 'Triage model token (credential overwrite)' } });
    assert.match(n.webhookId, /^[0-9a-f-]{36}$/);
  }
  assert.equal(new Set(hooks.map((n) => n.webhookId)).size, 3);
  const cred = JSON.parse(read('credentials/model-token.json'));
  assert.deepEqual(cred, { id: 'triageModelTok01', name: 'Triage model token (credential overwrite)', type: 'httpHeaderAuth', data: {} });
  assert.equal(HOOK.nodes.filter((n) => /trigger$/i.test(n.type)).length, 0, 'no other trigger');
  assert.equal(HOOK.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest').length, 0, 'makes no request');
});

test('hook: saves no execution (request headers carry the token) and is not offered to MCP', () => {
  const s = HOOK.settings;
  assert.equal(s.saveDataSuccessExecution, 'none');
  assert.equal(s.saveDataErrorExecution, 'none');
  assert.equal(s.saveManualExecutions, false);
  assert.equal(s.saveExecutionProgress, false);
  assert.equal(s.availableInMCP, false);
  assert.equal(HOOK.id, 'TriageModelHook1');
});

test('hook: wired claim/heartbeat/result -> Load -> Model hook -> Route -> one definer call -> Respond', () => {
  assert.deepEqual(hookNext('Claim'), ['Load claim']);
  assert.deepEqual(hookNext('Heartbeat'), ['Load heartbeat']);
  assert.deepEqual(hookNext('Result'), ['Load result']);
  for (const l of ['Load claim', 'Load heartbeat', 'Load result']) {
    assert.deepEqual(hookNext(l), ['Model hook']);
    assert.equal(hookNode(l).credentials.postgres.id, 'triagePostgres01');
    assert.ok(!/\b(INSERT|UPDATE|DELETE)\b/.test(hookNode(l).parameters.query), `${l} only reads`);
  }
  assert.deepEqual(hookNext('Model hook'), ['Route']);
  assert.deepEqual([0, 1, 2, 3].map((b) => hookNext('Route', b)), [['Respond'], ['Claim jobs'], ['Extend lease'], ['Store result']]);
  assert.match(hookNode('Claim jobs').parameters.query, /^SELECT triage\.model_claim\(\$1, \$2::integer, \$3::integer, \$4::integer\) AS response;$/);
  assert.match(hookNode('Extend lease').parameters.query, /^SELECT triage\.model_heartbeat\(\$1, \$2::integer\) AS response;$/);
  assert.match(hookNode('Store result').parameters.query, /SELECT triage\.model_submit\(NULLIF\(\$1, ''\)::bigint, [\s\S]*\$9::boolean, NULLIF\(\$10, ''\), NULLIF\(\$11, ''\)::jsonb\) AS response;$/);
  for (const n of ['Claim jobs', 'Extend lease', 'Store result']) assert.deepEqual(hookNext(n), ['Respond']);
  assert.equal(hookNode('Respond').parameters.responseBody, '={{ JSON.stringify($json.response) }}');
  const code = HOOK.nodes.filter((n) => n.type === 'n8n-nodes-base.code');
  assert.deepEqual(code.map((n) => n.name), ['Model hook']);
  assert.ok(!/\b(helpers|fetch|require|XMLHttpRequest|httpRequest)\(/.test(code[0].parameters.jsCode.split('// ==== END rules.js ====')[1]), 'its own code makes no request');
});

// Runs the Load node's output through the Code node and the Route switch.
function runHook(route, body, load) {
  const webhook = { claim: 'Claim', heartbeat: 'Heartbeat', result: 'Result' }[route];
  const out = { [webhook]: [{ json: { headers: {}, body } }] };
  const loaded = [{ json: Object.assign({ route, config_body: CONFIG_TEXT }, load || {}) }];
  out[`Load ${route}`] = loaded;
  const items = h.code(hookNode('Model hook'), out, loaded, 0);
  assert.equal(items.length, 1);
  const branch = Number(h.param(hookNode('Route').parameters.output, h.scope(out, items[0].json, 0)));
  const args = branch > 0 ? h.param(hookNode(hookNext('Route', branch)[0]).parameters.options.queryReplacement, h.scope(out, items[0].json, 0)) : null;
  return { json: items[0].json, branch, next: hookNext('Route', branch)[0], args };
}

test('hook claim: capped by model_claim_max with the configured lease; mode off returns no jobs', () => {
  const r = runHook('claim', { device: 'lap top!', max: 9 });
  assert.equal(r.next, 'Claim jobs');
  assert.deepEqual(r.args, ['laptop', 3, 30, 3]);
  assert.deepEqual(runHook('claim', {}).args, ['unknown', 3, 30, 3]);
  assert.deepEqual(runHook('claim', { max: 1 }).args.slice(1, 2), [1]);
  const off = runHook('claim', { max: 1 }, { config_body: withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "off"') });
  assert.equal(off.next, 'Respond');
  assert.deepEqual(off.json.response, { jobs: [], lease_token: null });
  const broken = runHook('claim', {}, { config_body: 'not: [valid' });
  assert.deepEqual(broken.json.response, { jobs: [], lease_token: null });
});

test('hook heartbeat: only a well-formed lease token reaches the database', () => {
  const r = runHook('heartbeat', { lease_token: 'a'.repeat(64) });
  assert.equal(r.next, 'Extend lease');
  assert.deepEqual(r.args, ['a'.repeat(64), 30]);
  for (const bad of [{}, { lease_token: 'x' }, { lease_token: 'A'.repeat(64) }]) {
    const b = runHook('heartbeat', bad);
    assert.equal(b.next, 'Respond');
    assert.deepEqual(b.json.response, { ok: false });
  }
});

test('hook result: validated, then stored by model_submit with the checked fields', () => {
  const job = JOB();
  const ok = runHook('result', BODY(), { job });
  assert.equal(ok.next, 'Store result');
  assert.deepEqual(ok.args.slice(0, 6), ['7', 'f'.repeat(64), MODEL.name, MODEL.digest, 'review', '0.8']);
  assert.deepEqual(JSON.parse(ok.args[6]), [{ code: 'api-change', evidence: LINE, kept: true }]);
  assert.deepEqual(ok.args.slice(7), ['API tokens change format.', true, '', ''], 'no resolve: the eleventh argument is empty');
  const withResolve = runHook('result', BODY({ resolve: ['  Check the token format in the client.  ', 'Re-run the intake script.'] }), { job });
  assert.equal(withResolve.args[8], true);
  assert.deepEqual(JSON.parse(withResolve.args[10]), ['Check the token format in the client.', 'Re-run the intake script.'], 'trimmed');
  const badResolve = runHook('result', BODY({ resolve: 'not a list' }), { job });
  assert.deepEqual(badResolve.args.slice(8), [false, 'bad-schema', '']);
  const stale = runHook('result', BODY({ head_sha: SHA('b') }), { job });
  assert.deepEqual(stale.args.slice(8, 10), [false, 'stale-head']);
  const missing = runHook('result', BODY(), { job: null });
  assert.deepEqual([missing.args[0], missing.args[8], missing.args[9]], ['', false, 'bad-lease']);
  // The Load result node reads only a numeric job id.
  const q = hookNode('Load result').parameters.options.queryReplacement;
  const ids = (b) => JSON.parse(JSON.stringify(h.param(q, h.scope({}, { body: b }, 0))));
  assert.deepEqual(ids({ job_id: 12 }), ['12']);
  assert.deepEqual(ids({ job_id: '1; DROP' }), ['']);
  assert.deepEqual(ids('text'), ['']);
});

test('hook: imported and published like the other workflows, and only with a token', () => {
  const dep = read('deployment.yaml');
  const k = read('kustomization.yaml');
  assert.match(k, /^ {6}- workflows\/triage-model-hook\.json$/m);
  assert.match(k, /^ {6}- credentials\/model-token\.json$/m);
  const gen = k.slice(k.indexOf('- name: n8n-workflows'), k.indexOf('- name: n8n-triage'));
  assert.match(gen, /kustomize\.toolkit\.fluxcd\.io\/substitute: disabled/);
  const block = dep.slice(dep.indexOf('n8n publish:workflow --id=TriageWatch00001'), dep.indexOf('        envFrom:', dep.indexOf('n8n publish:workflow --id=TriageWatch00001')));
  assert.match(block, /if node -e '[\s\S]*httpHeaderAuth[\s\S]*\^Bearer \[\^\\s\]\{32,\}\$[\s\S]*'; then\n\s+n8n publish:workflow --id=TriageModelHook1\n\s+else\n/);
  // The token check itself, run the way the initContainer runs it.
  const script = block.match(/node -e '([\s\S]*?)'; then/)[1];
  const { spawnSync } = require('node:child_process');
  const run = (v) => spawnSync(process.execPath, ['-e', script], { env: { PATH: process.env.PATH, CREDENTIALS_OVERWRITE_DATA: JSON.stringify(v) } }).status;
  assert.equal(run({ httpHeaderAuth: { name: 'Authorization', value: `Bearer ${'t'.repeat(32)}` } }), 0);
  assert.equal(run({ httpHeaderAuth: { name: 'Authorization', value: 'Bearer ' } }), 1);
  assert.equal(run({ httpHeaderAuth: { name: 'Authorization', value: `Bearer ${'t'.repeat(31)}` } }), 1);
  assert.equal(run({}), 1);
});

// ------------------------------------------------------------ the poll

const REPO = 'dazzathewiz/fluxcd';
const API = `https://api.github.com/repos/${REPO}`;
const INV = JSON.parse(read('triage/fixtures/inventree-minor.json'));
const NOTES = '### Release Notes\n\n<details>\n<summary>inventree/InvenTree (inventree/inventree)</summary>\n\n##### Fixed\n\n- The label editor keeps its zoom level after a save.\n\n</details>\n\n';
// As Renovate writes it: the sentence the table follows, the table, then the notes.
const INV_BODY = `This PR contains the following updates:\n\n${INV.facts.pr.body.replace('\n---\n', `\n${NOTES}---\n`)}`;
const DIFF = 'diff --git a/apps/tools/inventory/deployment.yaml b/apps/tools/inventory/deployment.yaml\n-        image: inventree/inventree:1.6.3\n+        image: inventree/inventree:1.7.2\n';

// GitHub, read-only: one open Renovate PR (the inventree fixture, with
// release notes), served as JSON or, with the diff Accept header, as a diff.
function fakeGithub(extra) {
  const f = INV.facts;
  const n = f.pr.number;
  const pr = {
    number: n, url: `${API}/pulls/${n}`, issue_url: `${API}/issues/${n}`, html_url: `https://github.com/${REPO}/pull/${n}`,
    state: 'open', draft: false, title: f.pr.title, body: INV_BODY, created_at: f.pr.created_at, user: { login: 'renovate[bot]' },
    head: { sha: f.pr.head_sha, ref: f.pr.head_ref }, base: { repo: { full_name: REPO, url: API, owner: { login: 'owner' } } },
    labels: [], mergeable: true, mergeable_state: 'clean', changed_files: f.files.items.length,
  };
  const requests = [];
  const github = (method, url, body, headers) => {
    requests.push({ method, url, accept: headers.Accept });
    const p = new URL(url).pathname.replace(`/repos/${REPO}`, '');
    if (url === 'https://api.github.com/rate_limit') return { statusCode: 200, headers: {}, body: {} };
    const x = extra ? extra(method, url, body, headers, p) : null;
    if (x) return x;
    if (p === '/issues') return { statusCode: 200, headers: {}, body: [{ title: 'Dependency Dashboard', html_url: f.dashboard.url, body: f.dashboard.body, updated_at: 'x' }] };
    if (p === '/labels') return { statusCode: 200, headers: {}, body: [] };
    if (p === '/pulls') return { statusCode: 200, headers: { etag: '"l"' }, body: [pr] };
    if (p === `/pulls/${n}` && headers.Accept === 'application/vnd.github.diff') return { statusCode: 200, headers: {}, body: DIFF };
    if (p === `/pulls/${n}`) return { statusCode: 200, headers: { etag: f.pr.etag }, body: pr };
    if (p === `/pulls/${n}/files`) return { statusCode: 200, headers: { etag: f.files.etag }, body: f.files.items };
    if (/^\/issues\/\d+\/(events|comments)$/.test(p)) return { statusCode: 200, headers: {}, body: [] };
    return { statusCode: 404, headers: {}, body: {} };
  };
  return { github, requests, pr };
}

function poll(db, configText, o) {
  const gh = (o && o.gh) || fakeGithub();
  const external = async (q) => INV.http[q.url] || { statusCode: 404, headers: {}, body: '' };
  return h.runPoll(Object.assign({ db, github: gh.github, repo: REPO, ruleset: 'r1.c1', config: configText, config_sha: 'c1', patterns: ['/example-private-term/'], external }, o || {}))
    .then((r) => Object.assign(r, { requests: gh.requests, pr: gh.pr }));
}

// fakeGithub, writable by the App: labels, comments and statuses are kept, so
// a later run finds its earlier writes and plans up-to-date.
function writableGithub(db) {
  const app = { id: 4242, slug: CONFIG.app_slug };
  const login = `${app.slug}[bot]`;
  const st = { repoLabels: [], comments: {}, next: 5000, statuses: {}, events: [] };
  let seq = 0;
  let gh = null;
  const n = INV.facts.pr.number;
  const ok = (code, body) => ({ statusCode: code, headers: {}, body });
  const names = () => gh.pr.labels.map((l) => l.name);
  const setLabels = (list) => { gh.pr.labels = list.map((name) => ({ name })); };
  const event = (ev, name) => st.events.push({ id: 100000 + (++seq), event: ev, label: { name }, actor: { login }, created_at: h.iso(db.clock + seq * 1000) });
  const extra = (method, url, body, headers, p) => {
    let m;
    if (method === 'GET' && url === 'https://api.github.com/app') return ok(200, { id: app.id, slug: app.slug });
    if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(p)) return ok(201, { token: 'inst-token-1', expires_at: 'x' });
    if (p === '/labels' && method === 'GET') return ok(200, st.repoLabels.map((name) => ({ name })));
    if (p === '/labels' && method === 'POST') { st.repoLabels.push(body.name); return ok(201, { name: body.name }); }
    if (method === 'GET' && (m = p.match(/^\/labels\/(.+)$/))) {
      const name = decodeURIComponent(m[1]);
      return st.repoLabels.includes(name) ? ok(200, { name }) : ok(404, {});
    }
    if (p === `/issues/${n}/events`) return ok(200, st.events);
    if (p === `/issues/${n}/comments` && method === 'GET') return ok(200, Object.values(st.comments));
    if (p === `/issues/${n}/comments` && method === 'POST') {
      const c = { id: st.next++, body: body.body, user: { login }, performed_via_github_app: { id: app.id, slug: app.slug } };
      st.comments[c.id] = c;
      return ok(201, c);
    }
    if ((m = p.match(/^\/issues\/comments\/(\d+)$/))) {
      const c = st.comments[m[1]];
      if (!c) return ok(404, {});
      if (method === 'PATCH') c.body = body.body;
      return ok(200, JSON.parse(JSON.stringify(c)));
    }
    if (p === `/issues/${n}/labels` && method === 'POST') {
      for (const name of body.labels) if (!names().includes(name)) { setLabels(names().concat(name)); event('labeled', name); }
      return ok(200, gh.pr.labels);
    }
    if (method === 'DELETE' && (m = p.match(/^\/issues\/\d+\/labels\/(.+)$/))) {
      const name = decodeURIComponent(m[1]);
      if (!names().includes(name)) return ok(404, {});
      setLabels(names().filter((x) => x !== name));
      event('unlabeled', name);
      return ok(200, gh.pr.labels);
    }
    if (method === 'POST' && (m = p.match(/^\/statuses\/([0-9a-f]{40})$/))) {
      (st.statuses[m[1]] = st.statuses[m[1]] || []).unshift(Object.assign({ creator: { login } }, body));
      return ok(201, body);
    }
    if (method === 'GET' && (m = p.match(/^\/commits\/([0-9a-f]{40})\/statuses$/))) return ok(200, st.statuses[m[1]] || []);
    return null;
  };
  gh = fakeGithub(extra);
  // What anyone looking at the PR sees: its labels, the App's comments, the statuses.
  gh.visible = () => JSON.parse(JSON.stringify({ labels: gh.pr.labels, comments: st.comments, statuses: st.statuses }));
  return gh;
}

// Model rows for the PR's head: a done job with a valid low result awaiting
// its outcome, an open job for an old head, and a rejected result.
function seedModel(db, head) {
  db.model_jobs.push(
    { id: 1, repo: REPO, pr: 252, head_sha: head, payload_sha: 'a'.repeat(64), payload: 'x', truncated: false, status: 'done', attempts: 1 },
    { id: 2, repo: REPO, pr: 252, head_sha: SHA('9'), payload_sha: 'b'.repeat(64), payload: 'y', truncated: false, status: 'claimed', attempts: 1 },
  );
  db.model_results.push(
    { id: 1, job_id: 1, valid: true, verdict: 'low', confidence: 0.9, reject_reason: null, outcome: null },
    { id: 2, job_id: 2, valid: false, verdict: null, confidence: null, reject_reason: 'bad-schema', outcome: null },
  );
}

test('poll: the model rows and model_mode change no GitHub plan and no GitHub request; only reads, plus the diff', async () => {
  const offText = withLine(withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "off"'), 'write_mode', 'write_mode: "off"');
  const shadowText = withLine(SHADOW_TEXT, 'write_mode', 'write_mode: "off"');
  const a = await poll(h.newDb(), offText);
  const dbB = h.newDb();
  seedModel(dbB, INV.facts.pr.head_sha);
  const b = await poll(dbB, shadowText);
  assert.equal(a.runItem.triaged, 1);
  assert.equal(a.plans.length, 1);
  assert.equal(a.plans[0].verdict, 'review', 'the inventree dependant floors it at review');
  assert.ok(a.plans[0].actions.length > 0, 'the plan has actions to compare');
  assert.deepEqual(b.plans, a.plans, 'byte-identical plans');
  assert.deepEqual(b.calls, a.calls);
  assert.deepEqual(b.run, Object.assign({}, a.run, { id: b.run.id }));
  const isDiff = (q) => q.accept === 'application/vnd.github.diff';
  assert.deepEqual(b.requests.filter((q) => !isDiff(q)), a.requests.filter((q) => !isDiff(q)), 'the same GitHub reads, in the same order');
  assert.deepEqual(b.requests.filter(isDiff).map((q) => [q.method, q.url]), [['GET', `${API}/pulls/252`]]);
  // Mode off: the PR diff node reads /rate_limit, which costs no quota.
  assert.deepEqual(a.requests.filter(isDiff).map((q) => [q.method, q.url]), [['GET', 'https://api.github.com/rate_limit']]);
  assert.ok(b.requests.every((q) => q.method === 'GET'), 'no write of any kind');
  // Mode off records nothing; shadow queues the head and records the outcome.
  assert.equal(a.out['Model queue only'].length, 0);
  assert.equal(dbB.model_syncs.length, 1);
  const job = dbB.model_jobs.find((j) => j.id === 3);
  assert.equal(job.status, 'pending');
  assert.equal(job.head_sha, INV.facts.pr.head_sha);
  assert.match(job.payload, /^TITLE: chore\(deps\): update inventree\/inventree docker tag to v1\.7\.2\nFILES: apps\/tools\/inventory\/deployment\.yaml\n\nDIFF:\n/);
  assert.match(job.payload, /- The label editor keeps its zoom level after a save\./);
  assert.match(job.payload, /\n\nDEPENDANTS:\nREST API changes in the release notes/);
  assert.ok(!job.payload.includes('| Package |'), 'the Renovate table is not in the payload');
  assert.equal(dbB.model_jobs.find((j) => j.id === 2).status, 'superseded', 'the old head');
  assert.deepEqual(dbB.model_results.map((r) => r.outcome), ['merge', null], 'outcome on the finished result only');
});

test('poll: a second run with the same results plans the same, reads no diff and queues nothing new', async () => {
  const shadowText = withLine(CONFIG_TEXT, 'write_mode', 'write_mode: "off"');
  const db = h.newDb();
  const first = await poll(db, shadowText);
  const second = await poll(db, shadowText);
  assert.deepEqual(second.plans.map((p) => p.actions), first.plans.map((p) => p.actions));
  assert.equal(db.model_jobs.length, 1);
  // The head has a pending job, so it is neither new nor missing: no diff read.
  assert.deepEqual(second.requests.filter((q) => q.accept === 'application/vnd.github.diff').map((q) => q.url), ['https://api.github.com/rate_limit']);
  assert.deepEqual(db.model_syncs[1].enqueue, []);
  assert.deepEqual([second.runItem.model_enqueued, second.runItem.model_unknown], [0, 0]);
  assert.deepEqual(db.heartbeat['model-queue'].detail, { run_id: 2, enqueued: 0, unknown: 0, catch_up: 0, deferred: 0, synced: { outcomes: 0, superseded: 0, enqueued: 0, failed: 0 } });
});

// Execution 10792 (run 2054): the diff came back in data, body was undefined,
// and nothing was queued. The harness now returns what n8n returns.
test('poll: the PR diff item is {statusCode, headers, data} as n8n returns it, and that shape queues the job', async () => {
  const db = h.newDb();
  const r = await poll(db, withLine(CONFIG_TEXT, 'write_mode', 'write_mode: "off"'));
  const item = r.out['PR diff'][0].json;
  assert.deepEqual(Object.keys(item).sort(), ['data', 'headers', 'statusCode']);
  assert.equal(item.data, DIFF);
  assert.equal(db.model_jobs.length, 1);
  assert.equal(db.model_jobs[0].status, 'pending');
  assert.ok(db.model_jobs[0].payload.includes('+        image: inventree/inventree:1.7.2'), 'the diff is in the payload');
  assert.deepEqual([r.runItem.model_enqueued, r.runItem.model_unknown], [1, 0]);
  assert.equal(db.model_syncs[0].seen[0].known, true);
});

test('poll: a PR diff whose data is not a string gives known false and no job, and is not retried', async () => {
  for (const data of [{ diff: DIFF }, null, 42, undefined]) {
    const db = h.newDb();
    const reshape = { 'PR diff': (j) => (j.statusCode === 200 && j.data === DIFF ? { statusCode: 200, headers: {}, data } : j) };
    const r = await poll(db, withLine(CONFIG_TEXT, 'write_mode', 'write_mode: "off"'), { reshape });
    assert.equal(db.model_jobs.length, 0, String(data));
    assert.deepEqual(db.model_syncs[0].seen.map((x) => x.known), [false]);
    assert.deepEqual([r.runItem.model_enqueued, r.runItem.model_unknown], [0, 1]);
    assert.equal(r.runItem.list_etags[REPO], '"l"', 'a 200 that gave nothing usable keeps the ETag');
  }
  // A 502 is retried: the repo's list ETag is cleared so the next run reads it again.
  const db = h.newDb();
  const r = await poll(db, withLine(CONFIG_TEXT, 'write_mode', 'write_mode: "off"'), { reshape: { 'PR diff': (j) => (j.data === DIFF ? { statusCode: 502, headers: {}, data: '' } : j) } });
  assert.equal(db.model_jobs.length, 0);
  assert.equal(r.runItem.list_etags[REPO], null);
});

// A head triaged at review before this fix has no job. A later run reads its
// diff as catch-up, and must plan exactly what a run with the model off plans.
test('poll: a catch-up read changes no label, comment or status; its plan is up-to-date, as with the model off', async () => {
  const labels = withLine(CONFIG_TEXT, 'write_mode', 'write_mode: "labels"');
  const labelsOff = withLine(labels, 'model_mode', 'model_mode: "off"');
  const db = h.newDb();
  db.config = { 'github-app-id': '4242', 'github-app-installation-id': '77' };
  const gh = writableGithub(db);
  const run = async (text) => {
    const from = gh.requests.length;
    const r = await poll(db, text, { gh });
    r.mine = gh.requests.slice(from);
    r.writes = r.mine.filter((q) => q.method !== 'GET');
    return r;
  };
  // Triaged and published with the model off, until a run writes nothing.
  const first = await run(labelsOff);
  assert.equal(first.plans[0].verdict, 'review');
  assert.ok(first.writes.length > 0, 'the first run publishes');
  let settled = first;
  for (let i = 0; i < 3 && settled.writes.length; i++) settled = await run(labelsOff);
  assert.deepEqual(settled.writes, [], 'published, then quiet');
  assert.deepEqual(db.model_jobs, []);
  const isDiff = (q) => q.accept === 'application/vnd.github.diff';
  const before = gh.visible();
  assert.ok(before.labels.length > 0 && Object.keys(before.comments).length === 1, 'a label and a comment to keep');
  // The same state, read with the model off, then as catch-up in shadow.
  const key = `${REPO}#252@${INV.facts.pr.head_sha}`;
  const off = await run(labelsOff);
  const outcomeOff = db.publications[key].outcome;
  const shadow = await run(labels);
  assert.equal(shadow.runItem.triaged, 0, 'not a new head');
  assert.deepEqual(shadow.out['Start run'][0].json.model_missing, [key]);
  assert.deepEqual(shadow.out['Model queue only'][0].json.counts, { run_id: shadow.runItem.run_id, enqueued: 1, unknown: 0, catch_up: 1, deferred: 0 });
  // GitHub: the same plan, publish outcome and requests (but the diff), and no write.
  assert.deepEqual(shadow.plans, off.plans);
  assert.deepEqual([outcomeOff, db.publications[key].outcome], ['up-to-date', 'up-to-date']);
  assert.deepEqual([off.run.publish, shadow.run.publish], ['no-op', 'no-op']);
  assert.deepEqual(shadow.writes, []);
  assert.deepEqual(shadow.calls, off.calls);
  assert.deepEqual(shadow.mine.filter((q) => !isDiff(q)), off.mine.filter((q) => !isDiff(q)));
  assert.deepEqual(shadow.mine.filter(isDiff).map((q) => q.url), [`${API}/pulls/252`]);
  assert.deepEqual(gh.visible(), before, 'labels, comments and statuses as they were');
  // The database: one pending job for the head, and nothing left to catch up.
  assert.deepEqual(db.model_jobs.map((j) => [j.head_sha, j.status]), [[INV.facts.pr.head_sha, 'pending']]);
  const next = await run(labels);
  assert.deepEqual(next.out['Start run'][0].json.model_missing, []);
  assert.deepEqual(next.mine.filter(isDiff).map((q) => q.url), ['https://api.github.com/rate_limit']);
  assert.deepEqual(next.writes, []);
});

test('poll: Record model queue runs the sync and writes its counts row, above Finish run', () => {
  const n = h.nodeOf(h.POLL, 'Record model queue');
  assert.equal(n.credentials.postgres.id, 'triagePostgres01');
  const sql = n.parameters.query.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
  assert.equal(sql, [
    'WITH s AS (',
    '  SELECT triage.model_queue_sync($1::jsonb, $2::integer) AS synced',
    ')',
    'INSERT INTO triage.heartbeat AS h (name, last_success, checked, detail)',
    "SELECT 'model-queue', now(), now(), $3::jsonb || jsonb_build_object('synced', s.synced) FROM s",
    'ON CONFLICT (name) DO UPDATE',
    '  SET last_success = excluded.last_success, checked = excluded.checked, detail = excluded.detail',
    'RETURNING detail;',
  ].join('\n'), 'the sync, then the counts row; nothing else');
  assert.ok(h.nodeOf(h.POLL, 'Model queue only').position[1] < h.nodeOf(h.POLL, 'Run summary only').position[1]);
  const diff = h.nodeOf(h.POLL, 'PR diff');
  assert.equal(diff.parameters.method, 'GET');
  assert.equal(diff.parameters.options.response.response.responseFormat, 'text');
  assert.deepEqual(diff.parameters.headerParameters.parameters.map((p) => [p.name, p.value]),
    [['Accept', 'application/vnd.github.diff'], ['X-GitHub-Api-Version', '2022-11-28']]);
});

test('heartbeat: records the queue counts and the last result in its detail, and pings Home Assistant the same eight keys', () => {
  const beat = JSON.parse(read('workflows/triage-heartbeat.json'));
  const q = h.nodeOf(beat, 'Record last success').parameters.query;
  assert.match(q, /'pending', count\(\*\) FILTER \(WHERE status = 'pending'\),\n\s+'claimed', count\(\*\) FILTER \(WHERE status = 'claimed'\),\n\s+'failed', count\(\*\) FILTER \(WHERE status = 'failed'\),\n\s+'last_received', \(SELECT max\(received\) FROM triage\.model_results\)/);
  assert.match(q, /detail = excluded\.detail/);
  assert.ok(!/model/.test(h.nodeOf(beat, 'Ping payload').parameters.jsCode), 'no alert on the laptop sleeping');
});

// ------------------------------------------------------------ P4c: resolve, the current payload, model_mode on

test('validate: resolve is optional, 0 to 3 strings of 1 to 200 characters once trimmed; any other shape is bad-schema', () => {
  assert.equal(check().resolve, null, 'absent: still valid, nothing stored');
  assert.equal(check().valid, true);
  assert.deepEqual(check({ resolve: [] }).resolve, []);
  const ok = check({ resolve: ['  Check the token format.  ', 'x', 'y'.repeat(200)] });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.resolve, ['Check the token format.', 'x', 'y'.repeat(200)]);
  for (const bad of [['a', 'b', 'c', 'd'], ['   '], [''], ['z'.repeat(201)], [1], 'text', {}, null, [['a']]]) {
    const r = check({ resolve: bad });
    assert.deepEqual([r.valid, r.reject_reason, r.resolve], [false, 'bad-schema', null], JSON.stringify(bad));
  }
  // resolve never changes the outcome.
  const res = (o) => Object.assign({ valid: true, verdict: 'low', confidence: 0.9 }, o || {});
  const job = { status: 'done', truncated: false };
  const pr = { verdict: 'review', r11_pending: false };
  assert.equal(rules.modelOutcome(res({ resolve: ['Do this first.'] }), job, CONFIG, pr), rules.modelOutcome(res(), job, CONFIG, pr));
});

const ON_TEXT = withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "on"');
const ON = rules.loadConfig(ON_TEXT);
const PSHA = (c) => c.repeat(64);
const headRow = (res, job) => ({
  job: Object.assign({ id: 3, payload_sha: PSHA('b'), status: 'done', truncated: false }, job || {}),
  result: res === null ? null : Object.assign({
    job_id: 3, payload_sha: PSHA('b'), valid: true, verdict: 'low', confidence: 0.9,
    reasons: [{ code: 'patch-only', evidence: 'The label editor keeps its zoom level.', kept: true }, { code: 'no-api-change', evidence: 'x', kept: false, why: 'too-short' }],
    summary: 'Bug fixes only.', resolve: ['Open a part image after rollout.'],
  }, res || {}),
});

test('current payload: the outcome comes only from the head\'s latest job; an older payload\'s result is never used', () => {
  assert.deepEqual(rules.modelForHead(headRow(), ON), {
    outcome: 'merge', failed: false, valid: true, verdict: 'low', confidence: 0.9, codes: ['patch-only'],
    summary: 'Bug fixes only.', resolve: ['Open a part image after rollout.'],
  });
  // A merge result on payload A, and a pending job on payload B: no model outcome.
  const db = h.newDb();
  const head = SHA('c');
  db.model_jobs.push(
    { id: 1, repo: 'o/r', pr: 9, head_sha: head, payload_sha: PSHA('a'), payload: 'A', truncated: false, status: 'superseded' },
    { id: 2, repo: 'o/r', pr: 9, head_sha: head, payload_sha: PSHA('b'), payload: 'B', truncated: false, status: 'pending' },
  );
  db.model_results.push({ id: 1, job_id: 1, valid: true, verdict: 'low', confidence: 0.95, reject_reason: null, outcome: 'merge' });
  const row = h.modelHeads(db)[`o/r#9@${head}`];
  assert.equal(row.job.id, 2);
  assert.equal(rules.modelForHead(row, ON), null, 'no outcome while the current payload\'s job is open');
  assert.equal(db.model_results[0].outcome, 'merge', 'the older result keeps its recorded outcome');
  // The same once the newer job is done with no result, or claimed, or superseded.
  for (const status of ['claimed', 'superseded']) assert.equal(rules.modelForHead(headRow(null, { status }), ON), null, status);
  assert.equal(rules.modelForHead(headRow(null), ON), null);
  // A result whose job or payload isn't the latest one is not used.
  assert.equal(rules.modelForHead(headRow({ job_id: 2 }), ON), null);
  assert.equal(rules.modelForHead(headRow({ payload_sha: PSHA('a') }), ON), null);
  // Escalations: a failed job, evidence-not-found, a block, a low under the floor, a cut payload.
  assert.deepEqual(rules.modelForHead(headRow(null, { status: 'failed' }), ON).outcome, 'escalate');
  assert.equal(rules.modelForHead(headRow(null, { status: 'failed' }), ON).failed, true);
  assert.equal(rules.modelForHead(headRow({ valid: false }), ON).outcome, 'escalate');
  assert.equal(rules.modelForHead(headRow({ verdict: 'block' }), ON).outcome, 'escalate');
  assert.equal(rules.modelForHead(headRow({ confidence: 0.74 }), ON).outcome, 'escalate');
  assert.equal(rules.modelForHead(headRow({}, { truncated: true }), ON).outcome, 'escalate');
  assert.equal(rules.modelForHead(undefined, ON), null);
});

// planPublish in model_mode on. A Renovate image bump at review, published
// at review on this head by an earlier run.
const RS = 'r1.c1';
const APPL = rules.appLoginOf(CONFIG);
const HEADP = SHA('c');
const pages = (body) => [{ statusCode: 200, headers: {}, body }];
const appEvent = (ev, name, t, actor) => ({ id: t, event: ev, label: { name }, actor: { login: actor || APPL }, created_at: new Date(Date.UTC(2026, 11, 1, 0, t)).toISOString() });
const AM_FACTS = {
  author: 'renovate[bot]', files: ['apps/tools/inventory/deployment.yaml'],
  file_items: [{ filename: 'apps/tools/inventory/deployment.yaml', previous_filename: null, status: 'modified' }], files_complete: true,
  changes: [{ kind: 'image', update: 'minor', package: 'inventree/inventree', datasource: 'docker', versionOnly: true }],
  table: [{ package: 'inventree/inventree', update: 'minor' }],
};
const pstate = (o) => Object.assign({
  repo: 'o/r', number: 252, head_sha: HEADP, state: 'open', labels: ['triage:review'], repo_labels: ['triage:review', 'triage:deep-review'],
  since: null, comments: { stored_id: null, stored: null, list: pages([]) },
}, o || {});
const PUB = { verdict: 'review', ruleset: RS, label: 'triage:review', status_state: 'pending', automerge_state: 'failure', automerge_description: rules.AUTOMERGE_DESCRIPTIONS.verdict };
const pctx = (config, o) => Object.assign({
  config, healthy: true, patterns: ['/example-private-term/'], app_id: '4242', installation_id: '77', r11: rules.r11Summary([], config.r11_mode),
  automerge: { facts: AM_FACTS, owner: 'owner', current_ruleset: RS, head_recorded_at: '2026-11-30T00:00:00Z', now: '2026-12-01T00:00:00Z' },
}, o || {});
const planOn = (config, row, o) => {
  const x = o || {};
  return rules.planPublish(pstate(x.state), { verdict: x.verdict || 'review', reasons: [], ruleset: RS }, x.pub === undefined ? PUB : x.pub,
    pages(x.events || [appEvent('labeled', 'triage:review', 1)]), APPL,
    pctx(config, Object.assign({ model: row === null ? null : rules.modelForHead(row, config) }, x.ctx || {})));
};
const SHADOW = rules.loadConfig(SHADOW_TEXT);
const OFF = rules.loadConfig(withLine(CONFIG_TEXT, 'model_mode', 'model_mode: "off"'));
const types = (p) => p.actions.map((a) => `${a.type}${a.name ? ` ${a.name}` : ''}`);
const commentOf = (p) => (p.actions.find((a) => a.type === 'create_comment' || a.type === 'edit_comment') || {}).body || '';

test('shadow: every model shape plans byte for byte what no model plans (and what mode off plans)', () => {
  const rows = [headRow(), headRow({ verdict: 'block' }), headRow(null, { status: 'failed' }), headRow({ valid: false }), headRow(null, { status: 'pending' }),
    headRow({ summary: 'mentions example-private-term' })];
  const shapes = [{}, { state: { labels: ['triage:review', 'merge'] } }, { events: [appEvent('labeled', 'triage:review', 1), appEvent('labeled', 'merge', 2, 'owner')] },
    { pub: null }, { verdict: 'low-risk' }, { ctx: { r11: Object.assign(rules.r11Summary([], 'on'), { state: 'pending' }) } }];
  for (const s of shapes) {
    const base = planOn(SHADOW, null, s);
    assert.deepEqual(planOn(OFF, null, s), base, JSON.stringify(s));
    for (const row of rows) assert.deepEqual(planOn(SHADOW, row, s), base, JSON.stringify([s, row.result && row.result.verdict, row.job.status]));
  }
});

test('on: with no model data, every shape plans byte for byte what mode off plans', () => {
  const shapes = [{}, { state: { labels: ['triage:review', 'merge'] } }, { events: [appEvent('labeled', 'triage:review', 1), appEvent('labeled', 'merge', 2, 'owner')] },
    { pub: null }, { verdict: 'low-risk' }, { ctx: { r11: Object.assign(rules.r11Summary([], 'on'), { state: 'pending' }) } }];
  for (const s of shapes) assert.deepEqual(planOn(ON, null, s), planOn(OFF, null, s), JSON.stringify(s));
});

test('on, merge: the Model review line, triage:model-reviewed, the review verdict kept, and eligible: model review', () => {
  const p = planOn(ON, headRow());
  assert.equal(p.verdict, 'review');
  assert.deepEqual(types(p), ['create_comment', 'ensure_label triage:model-reviewed', 'add_label triage:model-reviewed', 'set_automerge_status']);
  assert.deepEqual(p.automerge, { state: 'success', context: 'pr-triage/automerge-eligible', description: 'eligible: model review' });
  const body = commentOf(p);
  assert.match(body, /\n\*\*Model review:\*\* `merge`, verdict `low`, confidence 0\.90; reasons `patch-only`\.\n\nSummary: Bug fixes only\.\n\nTo resolve:\n- Open a part image after rollout\.\n/);
  assert.ok(body.startsWith(rules.publishMarker(HEADP, RS, 'review')));
  // The next run, with the label on: nothing but what changed.
  const again = planOn(ON, headRow(), { state: { labels: ['triage:review', 'triage:model-reviewed'] }, pub: Object.assign({}, PUB, { automerge_state: 'success', automerge_description: 'eligible: model review' }) });
  assert.deepEqual(types(again), ['create_comment']);
  // The label goes once the current payload has no outcome (a new job is pending).
  const gone = planOn(ON, headRow(null, { status: 'pending' }), { state: { labels: ['triage:review', 'triage:model-reviewed'] } });
  assert.deepEqual(types(gone), ['create_comment', 'remove_label triage:model-reviewed'], 'the status is already the verdict failure');
  assert.equal(gone.automerge.description, rules.AUTOMERGE_DESCRIPTIONS.verdict);
  assert.ok(!/Model review/.test(commentOf(gone)));
});

test('on, merge result on payload A with a pending job on payload B: no model outcome, the PR stays review', () => {
  const db = h.newDb();
  db.model_jobs.push(
    { id: 1, repo: 'o/r', pr: 252, head_sha: HEADP, payload_sha: PSHA('a'), payload: 'A', truncated: false, status: 'superseded' },
    { id: 2, repo: 'o/r', pr: 252, head_sha: HEADP, payload_sha: PSHA('b'), payload: 'B', truncated: false, status: 'pending' },
  );
  db.model_results.push({ id: 1, job_id: 1, valid: true, verdict: 'low', confidence: 0.95, reasons: [], reject_reason: null, outcome: 'merge' });
  const p = planOn(ON, h.modelHeads(db)[`o/r#252@${HEADP}`]);
  assert.deepEqual([p.verdict, p.automerge.state, p.automerge.description], ['review', 'failure', rules.AUTOMERGE_DESCRIPTIONS.verdict]);
  assert.deepEqual(p, planOn(ON, null), 'exactly as with no model data');
});

test('on, escalate: deep-review with the usual reset (new comment, merge labels off), the reasons and resolve items shown', () => {
  const blockRow = headRow({ verdict: 'block', confidence: 0.8, reasons: [{ code: 'breaking-api', evidence: 'The REST API drops the v1 endpoints.', kept: true }], resolve: ['Update the intake script first.', 'Check the dependants.'] });
  const p = planOn(ON, blockRow, { state: { labels: ['triage:review', 'merge'] }, events: [appEvent('labeled', 'triage:review', 1)] });
  assert.equal(p.verdict, 'deep-review');
  assert.equal(p.triaged_verdict, 'deep-review');
  assert.deepEqual(types(p), ['create_comment', 'set_status', 'remove_label triage:review', 'remove_label merge', 'add_label triage:deep-review',
    'ensure_label triage:model-reviewed', 'add_label triage:model-reviewed', 'set_automerge_status']);
  const body = commentOf(p);
  assert.ok(body.startsWith(rules.publishMarker(HEADP, RS, 'deep-review')));
  assert.match(body, /\n- model review: escalate\n/);
  assert.match(body, /\*\*Model review:\*\* `escalate`, verdict `block`, confidence 0\.80; reasons `breaking-api`\./);
  assert.match(body, /To resolve:\n- Update the intake script first\.\n- Check the dependants\./);
  assert.equal(p.automerge.state, 'failure');
  // A failed job escalates too.
  const failed = planOn(ON, headRow(null, { status: 'failed' }));
  assert.equal(failed.verdict, 'deep-review');
  assert.match(commentOf(failed), /\*\*Model review:\*\* `escalate`: the model review failed/);
  // Once published at deep-review, a later run keeps it (rule 2), with or without the model.
  const later = planOn(ON, null, { pub: Object.assign({}, PUB, { verdict: 'deep-review', label: 'triage:deep-review' }), state: { labels: ['triage:deep-review'] } });
  assert.equal(later.verdict, 'deep-review');
});

test('on, a human override on the head: the line is shown and nothing else changes', () => {
  const events = [appEvent('labeled', 'triage:review', 1), appEvent('labeled', 'merge-watched', 2, 'owner')];
  for (const row of [headRow(), headRow({ verdict: 'block' }), headRow(null, { status: 'failed' })]) {
    const p = planOn(ON, row, { events, state: { labels: ['triage:review', 'merge-watched'] } });
    const none = planOn(ON, null, { events, state: { labels: ['triage:review', 'merge-watched'] } });
    assert.equal(p.human_override, true);
    assert.equal(p.verdict, 'review');
    assert.deepEqual(types(p), types(none));
    assert.deepEqual(p.automerge, none.automerge);
    assert.match(commentOf(p), /\*\*Model review:\*\*/);
    assert.ok(!/Model review/.test(commentOf(none)));
  }
  // An existing comment is edited to show the line, even under the override.
  const stored = { id: 5001, body: rules.renderTriageComment({ head_sha: HEADP, ruleset: RS, verdict: 'review', triaged_verdict: 'review', reasons: [], override: true }, ON), user: { login: APPL }, performed_via_github_app: { slug: ON.app_slug } };
  const p = planOn(ON, headRow(), { events, state: { labels: ['triage:review', 'merge-watched'], comments: { stored_id: null, stored: null, list: pages([stored]) } } });
  assert.deepEqual(types(p).filter((t) => /comment/.test(t)), ['edit_comment']);
  // A person adding or removing triage:model-reviewed is itself an override.
  const byHand = planOn(ON, headRow(), { events: [appEvent('labeled', 'triage:review', 1), appEvent('unlabeled', 'triage:model-reviewed', 3, 'owner')] });
  assert.deepEqual([byHand.human_override, byHand.override_label], [true, 'triage:model-reviewed']);
  assert.ok(!types(byHand).some((t) => /label/.test(t)));
});

test('on, merge: no-automerge, a stale ruleset, R11 pending or a review label not the App\'s fail the status; free text that hits a pattern is dropped', () => {
  const am = (o) => planOn(ON, headRow(), o).automerge;
  assert.equal(am({ state: { labels: ['triage:review', 'no-automerge'] } }).description, rules.AUTOMERGE_DESCRIPTIONS['no-automerge']);
  assert.equal(am({ ctx: { automerge: Object.assign({}, pctx(ON).automerge, { current_ruleset: 'r2.c2' }) } }).description, rules.AUTOMERGE_DESCRIPTIONS.ruleset);
  assert.equal(am({ ctx: { r11: Object.assign(rules.r11Summary([], 'on'), { state: 'pending' }) } }).description, 'not eligible: rendered-chart diff not finished');
  assert.equal(am({ pub: Object.assign({}, PUB, { label: null }) }).description, rules.AUTOMERGE_DESCRIPTIONS['model-label']);
  assert.equal(am({ state: { labels: [] } }).description, rules.AUTOMERGE_DESCRIPTIONS['model-label']);
  // A draft: automergeStatus fails it (planPublish skips drafts before any status).
  const tri = { verdict: 'review', ruleset: RS, current_ruleset: RS, published_verdict: 'review', published_label: 'triage:review', changes: [], r11: rules.r11Summary([], 'on'), model: rules.modelForHead(headRow(), ON) };
  const pr = Object.assign({}, AM_FACTS, { head_sha: HEADP, labels: ['triage:review'], draft: true, since: null });
  assert.equal(rules.automergeStatus(pr, tri, [], ON, 'owner').description, rules.AUTOMERGE_DESCRIPTIONS.draft);
  assert.equal(rules.automergeStatus(Object.assign({}, pr, { draft: false }), tri, [], ON, 'owner').path, 'model');
  assert.equal(rules.automergeStatus(Object.assign({}, pr, { draft: false }), tri, [], SHADOW, 'owner').path, null, 'shadow never takes the model path');
  assert.equal(rules.automergeStatus(Object.assign({}, pr, { draft: false, author: 'someone' }), tri, [], ON, 'owner').path, null, 'Renovate PRs only');
  // A redaction hit in the summary or a resolve item drops all free text, keeping the codes and outcome.
  for (const res of [{ summary: 'Touches example-private-term.' }, { resolve: ['ok', 'see example-private-term'] }]) {
    const p = planOn(ON, headRow(res));
    assert.equal(p.action, 'publish');
    const body = commentOf(p);
    assert.match(body, /\*\*Model review:\*\* `merge`, verdict `low`, confidence 0\.90; reasons `patch-only`\. Summary withheld\.\n/);
    assert.ok(!/example-private-term|Summary: |To resolve/.test(body));
  }
  // Free text is one plain line: no HTML, no backticks, no link syntax.
  const odd = commentOf(planOn(ON, headRow({ summary: 'a <!-- x --> `b`\n\n# c [d](https://e.test)' })));
  assert.match(odd, /\nSummary: a !-- x -- b # c \[d\] \(https:\/\/e\.test\)\n/);
});

test('poll, model_mode on: the queue work matches shadow, and with write_mode off only GitHub reads', async () => {
  const labelsOff = withLine(CONFIG_TEXT, 'write_mode', 'write_mode: "off"');
  const run = async (mm) => {
    const db = h.newDb();
    seedModel(db, INV.facts.pr.head_sha);
    return Object.assign(await poll(db, withLine(labelsOff, 'model_mode', `model_mode: "${mm}"`)), { db });
  };
  const shadow = await run('shadow');
  const on = await run('on');
  assert.ok(on.requests.every((q) => q.method === 'GET'), 'no write of any kind');
  const isDiff = (q) => q.accept === 'application/vnd.github.diff';
  assert.deepEqual(on.requests.filter(isDiff).map((q) => [q.method, q.url]), [['GET', `${API}/pulls/252`]]);
  assert.equal(on.db.model_syncs.length, 1);
  assert.deepEqual(on.db.model_jobs, shadow.db.model_jobs, 'the same jobs queued, superseded and payloads');
  assert.equal(on.db.model_jobs.find((j) => j.id === 3).status, 'pending');
  assert.equal(on.db.model_jobs.find((j) => j.id === 2).status, 'superseded', 'the old head');
  assert.deepEqual(on.db.model_results.map((r) => r.outcome), ['merge', null], 'outcome on the finished result only');
});

test('poll, model_mode on: the model rows reach the plan; shadow with the same rows plans as off', async () => {
  const labelsOff = withLine(CONFIG_TEXT, 'write_mode', 'write_mode: "off"');
  const run = async (text) => {
    const db = h.newDb();
    seedModel(db, INV.facts.pr.head_sha);
    Object.assign(db.model_results[0], { reasons: [{ code: 'patch-only', evidence: 'The label editor keeps its zoom level after a save.', kept: true }], summary: 'Fixes only.' });
    return poll(db, text);
  };
  const off = await run(withLine(labelsOff, 'model_mode', 'model_mode: "off"'));
  const shadow = await run(withLine(labelsOff, 'model_mode', 'model_mode: "shadow"'));
  const on = await run(withLine(labelsOff, 'model_mode', 'model_mode: "on"'));
  assert.deepEqual(shadow.plans, off.plans);
  assert.notDeepEqual(on.plans, off.plans);
  assert.equal(on.plans[0].verdict, 'review');
  assert.ok(on.plans[0].actions.some((a) => a.type === 'add_label' && a.name === 'triage:model-reviewed'));
  assert.match(on.plans[0].actions.find((a) => a.type === 'create_comment').body, /\*\*Model review:\*\* `merge`/);
  // Start run's SQL: the latest job per head only, and the ETag skip in mode on only.
  const sql = h.nodeOf(h.POLL, 'Start run').parameters.query;
  assert.match(sql, /SELECT DISTINCT ON \(repo, pr, head_sha\) id, repo, pr, head_sha, payload_sha, status, truncated\n\s+FROM triage\.model_jobs WHERE created > now\(\) - interval '30 days'\n\s+ORDER BY repo, pr, head_sha, id DESC\) j\) AS model_heads/);
  assert.match(sql, /WHERE r\.job_id = j\.id AND r\.payload_sha = j\.payload_sha AND \(r\.valid OR r\.reject_reason = 'evidence-not-found'\)\n\s+ORDER BY r\.valid DESC, r\.id DESC LIMIT 1/);
  assert.match(sql, /OR \(\(E'\\n' \|\| cfg\.body\) ~ E'\\nmodel_mode:\[ \\t\]\*"on"'\n\s+AND EXISTS \(SELECT 1 FROM triage\.model_results mr\n\s+WHERE mr\.repo = repos\.repo AND mr\.received > \(SELECT started FROM last\)\)\)/);
  // The Triage node reads model_heads only in mode on.
  assert.match(h.nodeOf(h.POLL, 'Triage').parameters.jsCode, /const model = config\.model_mode === 'on' \? modelForHead\(\(first\.model_heads \|\| \{\}\)\[key\], config\) : null;/);
});
