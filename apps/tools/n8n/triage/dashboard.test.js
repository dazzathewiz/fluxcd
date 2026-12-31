'use strict';
// Run with: node --test apps/tools/n8n/triage/
// The Dependency Dashboard watch: parsing, the four checks, readiness, caps,
// the negative controls, TriageDashboard01 walked node by node, the poll's
// hook and the dead-man check. fixtures/dashboard.md is a copy of a live
// Dashboard body. The SQL runs only against a scratch Postgres, as in
// model-db.test.js (TRIAGE_TEST_PG=1 and PG*); run the two files one at a time,
// since they share the schema.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const rules = require('./rules.js');
const { checkWrites } = require('./sync-code-nodes.js');
const h = require('./poll-harness.js');

const N8N = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(N8N, p), 'utf8');
const wf = (f) => JSON.parse(read(`workflows/${f}`));
const WF = wf('triage-dashboard.json');
const BEAT = wf('triage-heartbeat.json');
const CONFIG_TEXT = read('triage/config.yaml');
const CONFIG = rules.loadConfig(CONFIG_TEXT);
const RENOVATE = fs.readFileSync(path.resolve(N8N, '../../../renovate.json'), 'utf8');
const BODY = read('triage/fixtures/dashboard.md');
const DASH = rules.parseDashboard(BODY);
const NOW = '2026-12-31T00:00:00.000Z';
const daysAgo = (n) => new Date(Date.parse(NOW) - n * 86400000).toISOString();
const squash = (s) => s.replace(/\s+/g, ' ');

const SRC = { source: 'https://example.invalid/dashboard', source_sha: 'etag' };
const item = (o) => Object.assign({ key: 'k', section: 'pending', package: 'x', kind: 'image', current: '1.0.0', target: '1.0.1', update_type: 'patch', files: [] }, SRC, o);
const ghRel = (tag, days, body, extra) => Object.assign({ tag_name: tag, published_at: daysAgo(days), body: body === undefined ? 'Bug fixes' : body, html_url: `https://example.invalid/${tag}` }, extra || {});
const rels = (list, pkg) => rules.normaliseReleases(list, pkg || 'x', 'https://example.invalid/releases', 'W/"r"');
const cluster = (v) => ({ url: 'https://cluster.invalid/version', gitVersion: v, etag_or_sha: 'commit' });
const chart = (kubeVersion) => ({ url: 'https://charts.invalid/index.yaml', etag: 'W/"i"', found: true, kubeVersion: kubeVersion || null });

// ------------------------------------------------------------ config

test('config: dashboard_mode is shadow; on, a typo and bad caps, ages or links are rejected', () => {
  assert.equal(CONFIG.dashboard_mode, 'shadow');
  assert.deepEqual(CONFIG.dashboard_min_age_days, { patch: 3, minor: 14, major: 14 });
  assert.equal(CONFIG.dashboard_first_patch_grace_days, 30);
  const bad = (from, to, re) => {
    assert.equal(CONFIG_TEXT.split(from).length, 2, from);
    assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace(from, to)), re, `${from} -> ${to}`);
  };
  assert.equal(rules.loadConfig(CONFIG_TEXT.replace('dashboard_mode: "shadow"', 'dashboard_mode: "off"')).dashboard_mode, 'off');
  bad('dashboard_mode: "shadow"', 'dashboard_mode: "on"', /dashboard_mode on is not available yet/);
  bad('dashboard_mode: "shadow"', 'dashboard_mode: "live"', /dashboard_mode must be one of off, shadow, on/);
  bad('dashboard_issue_title: "Dependency Dashboard"', 'dashboard_issue_title: ""', /dashboard_issue_title/);
  bad('  patch: 3\n', '  patch: soon\n', /dashboard_min_age_days\.patch/);
  bad('  patch: 3\n', '', /dashboard_min_age_days\.patch/);
  bad('dashboard_first_patch_grace_days: 30', 'dashboard_first_patch_grace_days: 400', /grace_days/);
  bad('cluster_minor_gte: "1.35"', 'cluster_minor_gte: "1.35.2"', /Kubernetes minor/);
  bad('cluster_minor_gte: "1.35"', 'cluster_gte: "1.35"', /unknown key/);
  bad('    below: "3.0.0"\n    clear: manual', '    below: "3.0.0"\n    clear: later', /manual or cluster_minor_gte/);
  bad('    versions: ">=2.10.0"', '    versions: "newest"', /version range/);
  bad('    versions: ">=2.10.0"\n    issues: [277]', '    versions: ">=2.10.0"\n    issues: []', /issue numbers/);
  // Without the keys (an older config.yaml), the watch is off.
  assert.equal(rules.loadConfig(CONFIG_TEXT.slice(0, CONFIG_TEXT.indexOf('# The Renovate Dependency Dashboard watch'))).dashboard_mode, 'off');
});

// ------------------------------------------------------------ parsing

test('parseDashboard: every held update in the fixture, once, with its full versions', () => {
  assert.deepEqual(DASH.items.map((i) => [i.key, i.section, i.package, i.current, i.target, i.update_type, i.kind]), [
    ['renovate/k3s-io-k3s-1.x', 'pending', 'k3s-io/k3s', 'v1.35.11+k3s1', 'v1.35.12+k3s1', 'patch', 'release'],
    ['renovate/k3s-io-k3s-1.36.x', 'pending', 'k3s-io/k3s', 'v1.35.11+k3s1', 'v1.36.8+k3s1', 'minor', 'release'],
    ['renovate/k3s-io-k3s-1.37.x', 'pending', 'k3s-io/k3s', 'v1.35.11+k3s1', 'v1.37.4+k3s1', 'minor', 'release'],
    ['renovate/external-secrets-3.x', 'pending', 'external-secrets', '2.15.0', '3.0.0', 'major', 'chart'],
    ['renovate/nico640-docker-unms-3.x', 'pending', 'nico640/docker-unms', '2.4.220', '3.1.73', 'major', 'image'],
    ['renovate/postgres-19.x', 'pending', 'postgres', '17.12-alpine', '19.0-alpine', 'major', 'image'],
    ['renovate/n8nio-n8n-2.x', 'scheduled', 'n8nio/n8n', '2.50.16', '2.50.19', 'patch', 'image'],
    ['renovate/alert-1.x', 'closed', 'alert', 'notification.toolkit.fluxcd.io/v1beta3', 'notification.toolkit.fluxcd.io/v1', 'api', 'api'],
    ['renovate/provider-1.x', 'closed', 'provider', 'notification.toolkit.fluxcd.io/v1beta3', 'notification.toolkit.fluxcd.io/v1', 'api', 'api'],
    ['renovate/n8nio-n8n-3.x', 'closed', 'n8nio/n8n', '2.50.16', '3.8.1', 'major', 'image'],
  ]);
  assert.equal(DASH.items.length, (BODY.match(/<!-- (?:approve|unschedule|recreate)-branch=/g) || []).length, 'none dropped');
  assert.ok(DASH.items.every((i) => i.files.length > 0), 'each names the files it would change');
  assert.equal(DASH.items[7].pr, 272);
  assert.ok(DASH.detected.some((d) => d.package === 'fluxcd/flux2' && d.current === 'v2.9.6' && d.manager === 'flux'));
});

test('parseDashboard: the create-all box is no item, and a title it cannot read keeps its row without versions', () => {
  const d = rules.parseDashboard('## Pending Approval\n - [ ] <!-- approve-all-pending-prs -->all\n - [ ] <!-- approve-branch=renovate/group -->chore(deps): update all things\n');
  assert.deepEqual(d.items.map((i) => [i.key, i.package, i.target]), [['renovate/group', null, null]]);
});

// ------------------------------------------------------------ checkAge

test('checkAge: too new waits, old enough passes, and no dated release is not-run', () => {
  const r = rels([ghRel('v1.0.1', 5), ghRel('v1.0.0', 90)]);
  const c = rules.checkAge(item(), r, NOW, CONFIG);
  assert.equal(c.result, 'pass');
  assert.deepEqual(Object.keys(c.evidence[0]).sort(), ['etag_or_sha', 'source', 'value']);
  assert.match(c.evidence[0].value, /^v1\.0\.1 released 2026-12-26, 5 days ago; patch needs 3$/);
  assert.equal(rules.checkAge(item(), rels([ghRel('1.0.1', 2)]), NOW, CONFIG).result, 'wait');
  assert.equal(rules.checkAge(item(), [], NOW, CONFIG).result, 'not-run');
  assert.equal(rules.checkAge(item({ target: '1.0.9' }), r, NOW, CONFIG).result, 'not-run');
  assert.equal(rules.checkAge(item({ update_type: 'api' }), r, NOW, CONFIG).result, 'not-run');
  // Evidence with no ETag is no evidence.
  assert.equal(rules.checkAge(item(), rules.normaliseReleases([ghRel('1.0.1', 5)], 'x', 'u', null), NOW, CONFIG).result, 'not-run');
});

test('checkAge: a .0 minor or major waits for its first patch, or for the grace', () => {
  const minor = item({ target: '1.1.0', update_type: 'minor' });
  assert.equal(rules.checkAge(minor, rels([ghRel('1.1.0', 20)]), NOW, CONFIG).result, 'wait');
  assert.equal(rules.checkAge(minor, rels([ghRel('1.1.1', 1), ghRel('1.1.0', 20)]), NOW, CONFIG).result, 'pass');
  assert.equal(rules.checkAge(minor, rels([ghRel('1.2.1', 1), ghRel('1.1.0', 20)]), NOW, CONFIG).result, 'wait', 'a patch of another minor does not count');
  assert.equal(rules.checkAge(minor, rels([ghRel('1.1.0', 30)]), NOW, CONFIG).result, 'pass', 'the grace has passed');
  assert.equal(rules.checkAge(item({ target: '1.1.2', update_type: 'minor' }), rels([ghRel('1.1.2', 20)]), NOW, CONFIG).result, 'pass');
  // Two-part versions patch in their second number.
  const pg = item({ package: 'postgres', current: '17.12-alpine', target: '19.0-alpine', update_type: 'major' });
  const at = (list) => rules.checkAge(pg, rels(list, 'postgres'), NOW, CONFIG).result;
  assert.deepEqual([at([ghRel('19.0', 20)]), at([ghRel('19.1', 2), ghRel('19.0', 20)]), at([ghRel('19.0', 45)])], ['wait', 'pass', 'pass']);
});

test('normaliseReleases: prefixes, drafts, prereleases and other packages\' tags', () => {
  const list = [ghRel('helm-chart-3.0.0', 1, ''), ghRel('v3.0.0', 2, 'notes'), ghRel('v3', 1), ghRel('stable', 1), ghRel('v3.1.0-rc1', 1),
    ghRel('v3.2.0', 1, 'x', { prerelease: true }), ghRel('v3.3.0', 1, 'x', { draft: true }), ghRel('crds_v1.4.0', 1)];
  assert.deepEqual(rels(list).map((r) => [r.version, r.body]), [['v3.0.0', 'notes']]);
  assert.deepEqual(rels([ghRel('n8n@2.50.19', 1)], 'n8nio/n8n').map((r) => r.version), ['2.50.19']);
  assert.deepEqual(rels([ghRel('influxdb-4.12.5', 1), ghRel('influxdb2-2.1.2', 1)], 'influxdb').map((r) => r.version), ['4.12.5']);
});

// ------------------------------------------------------------ checkSupport

const EOL = { url: 'https://eol.invalid/x', etag: 'W/"e"', releases: [{ name: '1.1', isEol: false, eolFrom: '2027-01-01' }, { name: '1.0', isEol: true, eolFrom: '2026-01-01' }] };
const adv = (ranges, name) => ({ repo: 'owner/x', url: 'https://example.invalid/adv', etag: 'W/"a"', list: [{ ghsa_id: 'GHSA-1', severity: 'high', vulnerabilities: ranges.map((r) => ({ package: { name: name || 'x' }, vulnerable_version_range: r })) }] });

test('checkSupport: supported, end of life, and no source', () => {
  assert.equal(rules.checkSupport(item({ target: '1.1.3' }), EOL, null).result, 'pass');
  assert.equal(rules.checkSupport(item({ target: '1.0.3' }), EOL, null).result, 'needs-reading');
  const none = rules.checkSupport(item(), null, null);
  assert.deepEqual([none.result, none.reason, none.priority], ['not-run', 'no EOL source', false]);
});

test('checkSupport: an advisory on the current version only adds priority; one on the target needs reading', () => {
  const fixed = rules.checkSupport(item({ target: '1.1.3' }), EOL, adv(['< 1.0.1']));
  assert.deepEqual([fixed.result, fixed.priority], ['pass', true]);
  const still = rules.checkSupport(item({ target: '1.1.3' }), EOL, adv(['<= 1.1.3']));
  assert.deepEqual([still.result, still.priority], ['needs-reading', true]);
  assert.equal(rules.checkSupport(item(), EOL, adv(['< 9.0.0'], 'some-other-package')).priority, false);
  // One "< fixed" range per maintained line: the version's own line decides.
  const lines = adv(['< 1.123.112', '< 2.50.19', '< 3.8.1']);
  const prio = (current) => rules.checkSupport(item({ current, target: '3.9.0' }), null, lines).priority;
  assert.deepEqual([prio('2.50.16'), prio('2.50.22'), prio('3.5.0'), prio('3.8.1')], [true, false, true, false]);
  assert.equal(rules.checkSupport(item(), null, adv(['']) ).priority, false, 'an unreadable range is counted, not guessed');
});

// ------------------------------------------------------------ checkBreaking

test('checkBreaking: markers need reading, clean and complete notes pass, gaps are not-run', () => {
  const notes = (list, full) => ({ current: '1.0.0', target: '1.0.2', releases: rels(list), reaches_current: full !== false });
  assert.equal(rules.checkBreaking(notes([ghRel('1.0.2', 5), ghRel('1.0.1', 9)]), []).result, 'pass');
  for (const body of ['BREAKING CHANGE: x', '## Breaking changes', '* fix(chart)!: rename a value', '- feat!: new default', 'Action required before upgrading', 'v1 is no longer supported']) {
    assert.equal(rules.checkBreaking(notes([ghRel('1.0.2', 5), ghRel('1.0.1', 9, body)]), []).result, 'needs-reading', body);
  }
  assert.equal(rules.checkBreaking(notes([]), []).result, 'not-run');
  assert.equal(rules.checkBreaking(notes([ghRel('1.0.2', 5, '**Full Changelog**: https://example.invalid/compare')]), []).result, 'not-run', 'a link is no notes');
  assert.equal(rules.checkBreaking(notes([ghRel('1.0.2', 5)], false), []).result, 'not-run', 'the list stops short of the current version');
  assert.equal(rules.checkBreaking(notes([ghRel('1.0.1', 5)]), []).result, 'not-run', 'no notes for the target');
});

test('checkBreaking: a named field that the repo uses is in the evidence, with the file and its SHA', () => {
  const n = { target: '1.1.0', releases: rels([ghRel('1.1.0', 40, '**Breaking**: drops `Alert.spec.summary` and `spec.unusedField`')]), reaches_current: true };
  const c = rules.checkBreaking(n, [{ path: 'infrastructure/configs/alerts.yaml', sha: 'blob', text: 'kind: Alert\nspec:\n  summary: "x"\n' }, { path: 'pod.yaml', sha: 'b3', text: 'kind: Pod\nsummary: 1\n' }, { path: 'other.yaml', sha: 'b2', text: 'summaryText: 1\n' }]);
  assert.equal(c.result, 'needs-reading');
  assert.deepEqual(c.evidence.slice(1), [{ source: 'infrastructure/configs/alerts.yaml', etag_or_sha: 'blob', value: 'uses Alert.spec.summary' }]);
});

test('checkBreaking: a breaking-changes heading brings the bullets under it, and stops at the next text', () => {
  const body = '**Breaking changes in this release:**\n\n- Drops `Alert.spec.summary`\n\nOther changes use `spec.unrelated`\n';
  const c = rules.checkBreaking({ target: '1.1.0', releases: rels([ghRel('1.1.0', 40, body)]), reaches_current: true }, [{ path: 'a.yaml', sha: 'b', text: 'kind: Alert\nsummary: 1\nunrelated: 2\n' }]);
  assert.deepEqual(c.evidence.slice(1).map((e) => e.value), ['uses Alert.spec.summary']);
});

// ------------------------------------------------------------ checkPrereqs

const k3s = (target, extra) => item(Object.assign({ package: 'k3s-io/k3s', kind: 'release', current: 'v1.35.11+k3s1', target, update_type: 'minor', charts: [{ package: 'a', version: '1.0.0' }, { package: 'b', version: '2.0.0' }] }, extra || {}));
const INDEX = { 'a@1.0.0': chart('< 1.38.0-0'), 'b@2.0.0': chart() };

test('checkPrereqs: k3s can\'t skip a minor', () => {
  const c = rules.checkPrereqs(k3s('v1.37.4+k3s1'), cluster('v1.35.11+k3s1'), INDEX);
  assert.deepEqual([c.result, c.reason], ['blocked', 'needs 1.36']);
  assert.equal(rules.checkPrereqs(k3s('v1.36.8+k3s1'), cluster('v1.35.11+k3s1'), INDEX).result, 'pass');
  assert.equal(rules.checkPrereqs(k3s('v1.35.12+k3s1'), cluster('v1.35.11+k3s1'), INDEX).result, 'pass');
  // The live cluster decides, not the pinned version.
  assert.equal(rules.checkPrereqs(k3s('v1.37.4+k3s1'), cluster('v1.36.8+k3s1'), INDEX).result, 'pass');
  assert.equal(rules.checkPrereqs(k3s('v1.36.8+k3s1'), null, INDEX).result, 'not-run');
});

test('checkPrereqs: a k3s item checks every pinned chart against the target version', () => {
  const old = Object.assign({}, INDEX, { 'a@1.0.0': chart('< 1.36.0-0') });
  const c = rules.checkPrereqs(k3s('v1.36.8+k3s1'), cluster('v1.35.11+k3s1'), old);
  assert.deepEqual([c.result, c.reason], ['blocked', 'kubeVersion not met: a@1.0.0'], 'fits the cluster today, not the target');
  assert.equal(rules.checkPrereqs(k3s('v1.36.8+k3s1'), cluster('v1.35.11+k3s1'), { 'a@1.0.0': chart() }).result, 'not-run', 'one chart not read');
  assert.equal(rules.checkPrereqs(k3s('v1.36.8+k3s1', { charts: [] }), cluster('v1.35.11+k3s1'), {}).result, 'not-run');
});

test('checkPrereqs: Flux moves one minor at a time; charts check the live cluster; images need nothing', () => {
  const flux = (target) => rules.checkPrereqs(item({ package: 'fluxcd/flux2', kind: 'release', current: 'v2.9.6', target, one_minor: true }), cluster('v1.35.11+k3s1'), {});
  assert.deepEqual([flux('v2.11.0').result, flux('v2.11.0').reason], ['blocked', 'needs 2.10']);
  assert.equal(flux('v2.10.2').result, 'pass');
  const c = (kv, cl) => rules.checkPrereqs(item({ package: 'c', kind: 'chart', target: '3.0.0' }), cl, { 'c@3.0.0': chart(kv) }).result;
  assert.deepEqual([c('>= 1.30.0-0', cluster('v1.35.11+k3s1')), c('>= 1.36.0-0', cluster('v1.35.11+k3s1')), c('>= 1.30.0-0', null)], ['pass', 'blocked', 'not-run']);
  assert.equal(rules.checkPrereqs(item({ package: 'c', kind: 'chart', target: '3.0.0' }), cluster('v1.35.11+k3s1'), {}).result, 'not-run');
  assert.equal(rules.checkPrereqs(item(), null, {}).result, 'pass');
  assert.equal(rules.checkPrereqs(item({ source: null }), null, {}).result, 'not-run', 'no evidence, no pass');
});

// ------------------------------------------------------------ caps

const CAP = CONFIG.dashboard_caps.find((c) => c.package === 'fluxcd/flux2');
const FLUX = rels([ghRel('v2.11.0', 3), ghRel('v2.10.2', 21), ghRel('v2.10.0', 66), ghRel('v2.9.6', 90)], 'fluxcd/flux2');

test('evaluateCap: cleared and held on the cluster minor, manual stays held, no cluster is not-run', () => {
  const at = (v, extra) => rules.evaluateCap(CAP, Object.assign({ cluster: v ? cluster(v) : null, one_minor: true, current: 'v2.9.6' }, extra), FLUX);
  const ok = at('v1.35.11+k3s1');
  assert.deepEqual([ok.status, ok.newest, ok.target], ['cleared', 'v2.11.0', 'v2.10.2'], 'the next minor\'s newest patch, not the newest of all');
  assert.equal(at('v1.36.0+k3s1').status, 'cleared');
  assert.deepEqual([at('v1.34.9+k3s1').status, at('v1.34.9+k3s1').reason], ['held', 'needs cluster 1.35']);
  assert.equal(at(null).status, 'not-run');
  const manual = rules.evaluateCap({ package: 'x', below: '2.0.0', clear: 'manual' }, { cluster: cluster('v1.99.0') }, rels([ghRel('3.0.0', 1), ghRel('2.0.0', 5), ghRel('1.9.0', 9)]));
  assert.deepEqual([manual.status, manual.newest], ['held', '3.0.0']);
  assert.equal(rules.evaluateCap({ package: 'x', below: '4.0.0', clear: 'manual' }, {}, rels([ghRel('3.0.0', 1)])).newest, null);
  assert.equal(rules.evaluateCap({ package: 'x', below: '2.0.0', clear: null }, { cluster: cluster('v1.99.0') }, rels([ghRel('3.0.0', 1)])).status, 'held', 'no dashboard_caps entry never clears');
});

// ------------------------------------------------------------ readiness and controls

test('readiness: blocked, then needs-reading, then wait, then ready', () => {
  const r = (age, support, breaking, prereqs) => rules.readiness({ age: { result: age }, support: { result: support, priority: true }, breaking: { result: breaking }, prereqs: { result: prereqs } });
  assert.equal(r('pass', 'pass', 'pass', 'pass'), 'ready');
  assert.equal(r('wait', 'pass', 'pass', 'pass'), 'wait');
  assert.equal(r('wait', 'pass', 'needs-reading', 'pass'), 'needs-reading');
  assert.equal(r('wait', 'pass', 'needs-reading', 'blocked'), 'blocked');
  assert.equal(r('pass', 'not-run', 'pass', 'pass'), 'ready', 'no EOL source is not a gap');
  for (const at of [0, 2, 3]) assert.equal(r(...['pass', 'pass', 'pass', 'pass'].map((x, i) => (i === at ? 'not-run' : x))), 'needs-reading', `check ${at}`);
  assert.equal(rules.readiness({}), 'needs-reading');
  assert.equal(rules.readiness(null), 'needs-reading');
});

test('negative controls: both hold with the shipped config', () => {
  assert.deepEqual(rules.dashboardControls(CONFIG, NOW), { breaking: true, cap: true });
});

test('negative controls: a check that goes blind breaks the control', () => {
  const src = read('triage/rules.js');
  const load = (from, to) => {
    assert.equal(src.split(from).length, 2, from);
    const m = { exports: {} };
    vm.runInNewContext(src.replace(from, to), { module: m, unescape, escape });
    return m.exports.dashboardControls(CONFIG, NOW);
  };
  assert.equal(load('const BREAKING_RE = /\\bbreaking\\b|', 'const BREAKING_RE = /').breaking, false);
  assert.equal(load("status: met ? 'cleared' : 'held'", "status: 'held'").cap, false);
});

// ------------------------------------------------------------ the whole plan, through the workflow

const LINKED = 277;
const nodeOf = (n) => h.nodeOf(WF, n);
const b64 = (s) => Buffer.from(s).toString('base64');
const OLD_NOTES = [ghRel('v1.35.4+k3s1', 200)];
const RELEASES = {
  'k3s-io/k3s': [ghRel('v1.37.4+k3s1', 15), ghRel('v1.36.8+k3s1', 15), ghRel('v1.35.12+k3s1', 15), ghRel('v1.35.11+k3s1', 60)].concat(OLD_NOTES),
  'fluxcd/flux2': [ghRel('v2.10.2', 21), ghRel('v2.10.0', 66, '⚠️ **Breaking changes**: drops `Alert.spec.summary`'), ghRel('v2.9.6', 90)],
  'external-secrets/external-secrets': [ghRel('v3.0.0', 13, 'fix(chart)!: users'), ghRel('v2.15.0', 40)],
  'nico640/docker-unms': [ghRel('3.1.73', 33), ghRel('2.4.220', 60)],
  'n8n-io/n8n': [ghRel('n8n@2.50.19', 8), ghRel('n8n@2.50.16', 20)],
  'traefik/traefik-helm-chart': [ghRel('v43.4.0', 7), ghRel('v23.2.0', 900)],
  'portainer/agent': [ghRel('1.6.1', 2000)],
};

// Runs TriageDashboard01 from Start dashboard's row to Store dashboard's
// parameters. o: {config, body, issue, cluster, renovateStatus, previous}.
async function run(o) {
  const opts = o || {};
  const requests = [];
  const github = (method, url) => {
    requests.push([method, url]);
    const u = url.replace('https://api.github.com/repos/', '');
    const ok = (body) => ({ statusCode: 200, headers: { etag: 'W/"x"' }, body });
    if (/\/issues\?/.test(u)) return ok([Object.assign({ number: 2, title: 'Dependency Dashboard', user: { login: 'renovate[bot]' }, html_url: 'https://example.invalid/issues/2', updated_at: NOW, body: opts.body || BODY }, opts.issue || {})]);
    if (/\/contents\/renovate\.json$/.test(u)) return opts.renovateStatus ? { statusCode: opts.renovateStatus, headers: {}, body: {} } : ok({ sha: 'blob', content: b64(RENOVATE) });
    if (/\/contents\//.test(u)) return ok({ sha: 'blob', content: b64('kind: Alert\nspec:\n  summary: x\n') });
    const m = u.match(/^([^/]+\/[^/]+)\/(releases|security-advisories)\?/);
    if (m && m[2] === 'releases' && RELEASES[m[1]]) return ok(RELEASES[m[1]]);
    if (m && m[2] === 'security-advisories') return ok([]);
    return { statusCode: 404, headers: {}, body: {} };
  };
  const external = async (r) => {
    requests.push([r.method, r.url]);
    if (/endoflife\.date/.test(r.url)) {
      return /postgresql/.test(r.url) ? { statusCode: 200, headers: { etag: 'W/"e"' }, body: { result: { releases: [{ name: '19', isEol: false, eolFrom: '2031-11-19', latest: { name: '19.0', date: '2026-11-16' } }] } } } : { statusCode: 404, headers: {}, body: '' };
    }
    const charts = DASH.detected.filter((d) => d.manager === 'flux').map((d) => [d.package, d.current]).concat([['external-secrets', '3.0.0']]);
    const entries = {};
    for (const [n, v] of charts) (entries[n] = entries[n] || []).push({ version: v, kubeVersion: '>=1.20.0-0' });
    return { statusCode: 200, headers: { etag: 'W/"i"' }, body: JSON.stringify({ entries }) };
  };
  const out = { 'Start dashboard': [{ json: { repo: 'owner/repo', config_body: opts.config || CONFIG_TEXT, previous_digest: opts.previous || null } }] };
  const each = (name, input) => { out[name] = [].concat(...input.map((it, i) => h.http(nodeOf(name), h.scope(out, it.json, i), github, i))); };
  const nextOf = (n, b) => (((WF.connections[n] || {}).main || [])[b || 0] || []).map((l) => l.node);
  assert.deepEqual(nextOf('Start dashboard'), ['List issues']);
  each('List issues', out['Start dashboard']);
  assert.deepEqual(nextOf('List issues'), ['Cluster version']);
  out['Cluster version'] = [{ json: opts.cluster || { statusCode: 200, headers: {}, body: { gitVersion: 'v1.35.11+k3s1', gitCommit: 'commit' } } }];
  assert.deepEqual(nextOf('Cluster version'), ['Read URLs']);
  out['Read URLs'] = h.code(nodeOf('Read URLs'), out, out['Cluster version'], 0);
  assert.deepEqual(nextOf('Read URLs'), ['Read']);
  each('Read', out['Read URLs']);
  assert.deepEqual(nextOf('Read'), ['Dashboard']);
  class FixedDate extends Date { constructor(...a) { if (a.length) super(...a); else super(NOW); } }
  const ctx = vm.createContext({ helpers: { httpRequest: external }, $input: { first: () => out.Read[0], all: () => out.Read }, console, Date: FixedDate, escape, unescape,
    $: (n) => ({ first: () => (out[n] || [])[0], all: () => out[n] || [] }) });
  const items = JSON.parse(JSON.stringify(await vm.runInContext(`(async function () {${nodeOf('Dashboard').parameters.jsCode}\n})()`, ctx)));
  assert.equal(items.length, 1);
  assert.deepEqual(nextOf('Dashboard'), ['Store dashboard']);
  const [rows, detail, ok] = h.param(nodeOf('Store dashboard').parameters.options.queryReplacement, h.scope(out, items[0].json, 0));
  return { rows: JSON.parse(rows), detail: JSON.parse(detail), ok, requests, urls: out['Read URLs'].map((i) => i.json) };
}

test('TriageDashboard01: the fixture gives one row per item and per cap, with the expected states', async () => {
  const r = await run();
  assert.deepEqual([r.ok, r.detail.broken, r.detail.error], [true, false, null]);
  assert.deepEqual(r.detail.controls, { breaking: true, cap: true });
  const by = Object.fromEntries(r.rows.map((x) => [x.key, x]));
  assert.equal(Object.keys(by).length, r.rows.length);
  assert.deepEqual(Object.fromEntries(r.rows.map((x) => [x.key, x.state])), {
    'renovate/k3s-io-k3s-1.x': 'ready',
    'renovate/k3s-io-k3s-1.36.x': 'ready',
    'renovate/k3s-io-k3s-1.37.x': 'blocked',
    'renovate/external-secrets-3.x': 'needs-reading',
    'renovate/nico640-docker-unms-3.x': 'ready',
    'renovate/postgres-19.x': 'needs-reading',
    'renovate/n8nio-n8n-2.x': 'info',
    'renovate/alert-1.x': 'info',
    'renovate/provider-1.x': 'info',
    'renovate/n8nio-n8n-3.x': 'info',
    'cap:traefik': 'blocked',
    'cap:fluxcd/flux2': 'needs-reading',
    'cap:portainer/agent': 'info',
  });
  assert.equal(by['renovate/k3s-io-k3s-1.37.x'].checks.prereqs.reason, 'needs 1.36');
  const flux = by['cap:fluxcd/flux2'];
  assert.deepEqual([flux.target, flux.links, flux.checks.cap.status, flux.checks.prereqs.result], ['v2.10.2', [LINKED], 'cleared', 'pass']);
  assert.match(flux.checks.prereqs.reason, /cap <2\.10\.0 cleared/);
  assert.ok(flux.checks.breaking.evidence.some((e) => e.value === 'uses Alert.spec.summary'));
  assert.deepEqual([by['renovate/alert-1.x'].links, by['renovate/provider-1.x'].links, by['cap:traefik'].links], [[LINKED], [LINKED], []]);
  assert.equal(Object.values(r.detail.counts).reduce((a, b) => a + b, 0), r.rows.length);
  // Every result other than not-run carries evidence with a source and an ETag or SHA.
  for (const row of r.rows) {
    for (const k of ['cap', 'age', 'support', 'breaking', 'prereqs']) {
      const c = row.checks[k];
      if (!c || c.result === 'not-run') continue;
      assert.ok(c.evidence.length && c.evidence.every((e) => e.source && e.etag_or_sha), `${row.key} ${k}`);
    }
  }
});

test('TriageDashboard01: would_publish is whether the digest changed', async () => {
  const a = await run();
  assert.equal(a.detail.would_publish, true);
  assert.match(a.detail.digest, /^[0-9a-f]{64}$/);
  const b = await run({ previous: a.detail.digest });
  assert.deepEqual([b.detail.would_publish, b.detail.digest], [false, a.detail.digest]);
  const c = await run({ previous: a.detail.digest, cluster: { statusCode: 200, headers: {}, body: { gitVersion: 'v1.36.8+k3s1', gitCommit: 'c' } } });
  assert.equal(c.detail.would_publish, true);
});

test('TriageDashboard01: no cluster version means not-run, never cleared or ready for k3s', async () => {
  const r = await run({ cluster: { error: 'failed' } });
  const by = Object.fromEntries(r.rows.map((x) => [x.key, x]));
  assert.deepEqual([by['cap:fluxcd/flux2'].checks.cap.status, by['cap:fluxcd/flux2'].state], ['not-run', 'needs-reading']);
  assert.equal(by['renovate/k3s-io-k3s-1.x'].state, 'needs-reading');
});

test('TriageDashboard01: an unreadable source breaks the run, sends no rows and keeps the digest', async () => {
  for (const [o, re] of [
    [{ issue: { title: 'Something else' } }, /no open issue/],
    [{ issue: { user: { login: 'someone' } } }, /no open issue/],
    [{ renovateStatus: 500 }, /renovate\.json gave HTTP 500/],
    [{ body: 'Renovate is waiting' }, /no Detected Dependencies/],
  ]) {
    const r = await run(Object.assign({ previous: 'd' }, o));
    assert.deepEqual([r.ok, r.rows, r.detail.broken, r.detail.digest, r.detail.would_publish], [false, [], true, 'd', false]);
    assert.match(r.detail.error, re);
  }
});

test('TriageDashboard01: reads only, and only the expected hosts and files', async () => {
  const r = await run();
  assert.ok(r.requests.every(([m]) => m === 'GET'));
  const hosts = new Set(r.requests.map(([, u]) => new URL(u).host));
  const helm = new Set(Object.values(CONFIG.helm_index).map((u) => new URL(u).host));
  assert.deepEqual(Array.from(hosts).filter((x) => x !== 'api.github.com' && x !== 'endoflife.date' && !helm.has(x)), []);
  assert.equal(r.urls[0].path, 'renovate.json');
  const files = r.urls.filter((u) => u.kind === 'file').map((u) => u.path);
  assert.ok(files.includes('infrastructure/configs/notify-slack.yaml') && files.length <= 20 && files.every((f) => !/gotk-components/.test(f)), files.join());
  assert.equal(new Set(r.urls.map((u) => u.url)).size, r.urls.length, 'no read twice');
});

test('TriageDashboard01 has no write node: GETs, SELECTs and its own two tables only', () => {
  const allowed = ['scheduleTrigger', 'executeWorkflowTrigger', 'postgres', 'httpRequest', 'executeWorkflow', 'code', 'if', 'stopAndError'];
  for (const n of WF.nodes) assert.ok(allowed.includes(n.type.replace('n8n-nodes-base.', '')), n.type);
  for (const n of WF.nodes.filter((x) => x.type === 'n8n-nodes-base.httpRequest')) {
    assert.equal(n.parameters.method, 'GET', n.name);
    assert.ok(!n.parameters.sendBody && !n.parameters.sendQuery, n.name);
    assert.match(n.parameters.url, /https:\/\/api\.github\.com\//);
  }
  const labels = rules.managedLabels(CONFIG);
  assert.deepEqual(checkWrites(WF, labels, CONFIG.status_context, Object.values(rules.WATCH_LABELS), CONFIG.automerge_context), { problems: [], writes: [] });
  // It calls the cluster read and nothing else: no publish, no Home Assistant alert.
  assert.deepEqual(WF.nodes.filter((n) => n.type === 'n8n-nodes-base.executeWorkflow').map((n) => n.parameters.workflowId), ['TriageClusterV01']);
  assert.ok(!/cluster_path/.test(nodeOf('Read URLs').parameters.jsCode), 'GET /version only');
  // The Code nodes' own requests: http() in fetchChartIndex and the EOL read, both GET.
  const glue = nodeOf('Dashboard').parameters.jsCode.split('// ==== END rules.js ====')[1];
  assert.ok(!/method:/.test(glue) && !/helpers|fetch\(/.test(nodeOf('Read URLs').parameters.jsCode));
  const facts = rules.fetchDashboardFacts.toString();
  assert.deepEqual(facts.match(/method: '\w+'/g), ["method: 'GET'"]);
  const sql = WF.nodes.filter((n) => n.type === 'n8n-nodes-base.postgres').map((n) => n.parameters.query.replace(/^\s*--.*$/gm, '')).join('\n');
  assert.deepEqual(Array.from(new Set(sql.match(/(?:INSERT INTO|UPDATE|DELETE FROM|TRUNCATE) triage\.\w+/g))).sort(), ['INSERT INTO triage.dashboard_items', 'INSERT INTO triage.heartbeat', 'UPDATE triage.dashboard_items']);
});

test('TriageDashboard01: settings, triggers, and the source map it shares with rules.js', () => {
  assert.equal(WF.id, 'TriageDashboard01');
  assert.deepEqual(WF.settings, { executionOrder: 'v1', timezone: 'UTC', callerPolicy: 'workflowsFromAList', callerIds: 'TriagePoll000001', saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all', availableInMCP: false });
  assert.equal(nodeOf('Daily').parameters.rule.interval[0].expression, '40 21 * * *');
  const triggers = WF.nodes.filter((n) => /Trigger$/.test(n.type)).map((n) => n.name);
  assert.deepEqual(triggers, ['Daily', 'When called by the poll']);
  for (const t of triggers) assert.deepEqual(WF.connections[t].main, [[{ node: 'Start dashboard', type: 'main', index: 0 }]]);
  const map = JSON.parse(nodeOf('Read URLs').parameters.jsCode.match(/^const SOURCES = (\{.*\});$/m)[1]);
  assert.deepEqual(map, Object.fromEntries(Object.entries(rules.DASHBOARD_SOURCES).map(([k, v]) => [k, v.github])));
  // A broken run fails its execution, after the heartbeat row is written.
  assert.deepEqual(WF.connections['Store dashboard'].main[0][0].node, 'Broken?');
  const broken = (json) => h.ifResult(nodeOf('Broken?'), h.scope({}, json, 0));
  assert.deepEqual([broken({ broken: true }), broken({ broken: null }), broken({ broken: false })], [true, true, false]);
  assert.deepEqual(WF.connections['Broken?'].main, [[{ node: 'Run broken', type: 'main', index: 0 }], []]);
});

test('deployment: published before the poll that calls it, from a mounted ConfigMap with substitution disabled', () => {
  const dep = read('deployment.yaml');
  const at = (id) => dep.indexOf(`n8n publish:workflow --id=${id}\n`);
  assert.ok(at('TriageClusterV01') > 0 && at('TriageClusterV01') < at('TriageDashboard01') && at('TriageDashboard01') < at('TriagePoll000001'));
  assert.match(dep, /- name: workflows\n\s+projected:\n\s+sources:\n\s+- configMap:\n\s+name: n8n-workflows\n\s+- configMap:\n\s+name: n8n-workflows-2\n/);
  const k = read('kustomization.yaml');
  const gens = k.split(/\n {2}- name: /).slice(1);
  const listed = [];
  for (const g of gens) {
    const files = Array.from(g.matchAll(/^ {6}- (workflows\/\S+)$/gm)).map((m) => m[1]);
    if (!files.length) continue;
    listed.push(...files);
    assert.match(g, /kustomize\.toolkit\.fluxcd\.io\/substitute: disabled/);
    const size = files.reduce((n, f) => n + fs.statSync(path.join(N8N, f)).size, 0);
    assert.ok(size < 1000000, `${g.split('\n')[0]} is ${size} bytes; a ConfigMap holds 1 MiB`);
  }
  assert.deepEqual(listed.sort(), fs.readdirSync(path.join(N8N, 'workflows')).map((f) => `workflows/${f}`).sort(), 'every workflow is mounted once');
});

// ------------------------------------------------------------ the poll's hook

test('poll: the watch runs once per Dashboard ETag, for one conditional GET', async () => {
  const db = h.newDb();
  const st = { etag: 'W/"1"', status: null };
  const seen = [];
  const github = (method, url, body, headers, name) => {
    seen.push([name, method, url, headers['If-None-Match']]);
    if (name === 'Get dashboard') return { statusCode: 200, headers: {}, body: [{ number: 2, title: 'Dependency Dashboard', user: { login: 'renovate[bot]' }, html_url: 'x', body: BODY }] };
    if (name === 'Dashboard issue') {
      if (st.status) return { statusCode: st.status, headers: {}, body: {} };
      return headers['If-None-Match'] === st.etag ? { statusCode: 304, headers: { etag: st.etag }, body: '' } : { statusCode: 200, headers: { etag: st.etag }, body: {} };
    }
    if (name === 'List PRs') return { statusCode: 200, headers: { etag: 'l' }, body: [] };
    return { statusCode: 200, headers: {}, body: name === 'Repo labels' ? [] : {} };
  };
  const repo = CONFIG.repos[0];
  const poll = async (config) => {
    seen.length = 0;
    const r = await h.runPoll({ db, github, repo, ruleset: 'r', config: config || CONFIG_TEXT, patterns: ['/x-private/'] });
    return { runs: r.dashboardRuns, gets: seen.filter((s) => s[0] === 'Dashboard issue') };
  };
  const first = await poll();
  assert.deepEqual(first.runs, ['TriageDashboard01']);
  assert.deepEqual(first.gets, [['Dashboard issue', 'GET', `https://api.github.com/repos/${repo}/issues/2`, '"none"']]);
  const same = await poll();
  assert.deepEqual([same.runs, same.gets.length, same.gets[0][3]], [[], 1, 'W/"1"']);
  st.etag = 'W/"2"';
  assert.deepEqual((await poll()).runs, ['TriageDashboard01']);
  assert.deepEqual((await poll()).runs, []);
  st.status = 502;
  assert.deepEqual((await poll()).runs, []);
  assert.equal(db.heartbeat['dashboard-etag'].detail.etag, 'W/"2"', 'a failed read keeps the stored ETag');
  // Mode off: no item, so no read at all.
  const off = await poll(CONFIG_TEXT.replace('dashboard_mode: "shadow"', 'dashboard_mode: "off"'));
  assert.deepEqual([off.runs, off.gets], [[], []]);
});

test('poll: the hook is the lowest branch, below Finish run, and never waits or fails the poll', () => {
  const y = (n) => h.nodeOf(h.POLL, n).position[1];
  assert.ok(y('Dashboard watch only') > y('Run summary only') && y('Dashboard issue') > y('Finish run'));
  const call = h.nodeOf(h.POLL, 'Run dashboard watch');
  assert.deepEqual([call.parameters.workflowId, call.parameters.mode, call.parameters.options.waitForSubWorkflow, call.onError], ['TriageDashboard01', 'once', false, 'continueRegularOutput']);
  assert.equal(h.nodeOf(h.POLL, 'Dashboard issue').onError, 'continueRegularOutput');
  assert.match(h.nodeOf(h.POLL, 'Start run').parameters.query, /\(SELECT detail ->> 'etag' FROM triage\.heartbeat WHERE name = 'dashboard-etag'\) AS dashboard_etag,/);
});

// ------------------------------------------------------------ the dead-man check, and the SQL

test('heartbeat: 26 hours without an ok Dashboard run makes the ping stale, unless the mode is off', () => {
  const q = squash(h.nodeOf(BEAT, 'Record last success').parameters.query);
  assert.match(q, /name = 'dashboard-watch'\), \(SELECT loaded FROM triage\.config WHERE name = 'config\.yaml'\)\) < now\(\) - interval '26 hours', true\)\)\) AS stale;$/);
  assert.match(q, /\(NOT coalesce\(\(SELECT \(E'\\n' \|\| body\) ~ E'\\ndashboard_mode:/);
});

test('schema: dashboard_items is additive, with the six states', () => {
  const s = read('triage/schema.sql');
  const table = s.slice(s.indexOf('CREATE TABLE IF NOT EXISTS triage.dashboard_items (')).split(/\n\);/)[0];
  const states = table.match(/CHECK \(state IN \(([^)]*)\)\)/)[1].split(', ').map((x) => x.replace(/'/g, ''));
  assert.deepEqual(states.slice().sort(), rules.DASHBOARD_STATES.slice().sort());
  assert.deepEqual(read('triage/roles.sql').match(/^GRANT .*dashboard_items.*$/gm), ['GRANT SELECT, INSERT, UPDATE ON triage.dashboard_items TO triage;']);
});

const ON = process.env.TRIAGE_TEST_PG === '1';
const skip = ON ? false : 'set TRIAGE_TEST_PG=1 and PG* for a scratch Postgres';
const PW = { TRIAGE_DB_PASSWORD: 'a'.repeat(40), TRIAGE_RENDER_DB_PASSWORD: 'b'.repeat(40), TRIAGE_MERGE_DB_PASSWORD: 'c'.repeat(40) };
const lit = (v) => (typeof v === 'boolean' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
function psql(sql, asTriage) {
  const env = Object.assign({}, process.env, PW, { PGOPTIONS: '-c client_min_messages=warning' }, asTriage ? { PGUSER: 'triage', PGPASSWORD: PW.TRIAGE_DB_PASSWORD } : {});
  return execFileSync('psql', ['-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', '-c', sql], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\n').filter((l) => l !== '');
}
const bind = (q, args) => q.replace(/\$(\d)/g, (m, n) => lit(args[n - 1]));
const seedConfig = (text) => psql(`INSERT INTO triage.config (name, body, sha256, loaded) VALUES ('config.yaml', ${lit(text)}, 'x', now()) ON CONFLICT (name) DO UPDATE SET body = excluded.body, loaded = excluded.loaded`);

test('SQL, as the triage role: Start, Store (insert, change, gone, back, broken) and retention', { skip }, () => {
  execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', path.join(__dirname, 'schema.sql'), '-f', path.join(__dirname, 'roles.sql')], { env: Object.assign({}, process.env, PW), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  psql('TRUNCATE triage.dashboard_items; DELETE FROM triage.heartbeat');
  seedConfig(CONFIG_TEXT);
  const start = () => psql(nodeOf('Start dashboard').parameters.query.replace(/;$/, ''), true);
  assert.match(start().join('\n'), new RegExp(`^${CONFIG.repos[0].replace('/', '\\/')}\\|`));
  seedConfig(CONFIG_TEXT.replace('dashboard_mode: "shadow"', 'dashboard_mode: "off"'));
  assert.deepEqual(start(), [], 'off: no row, so nothing runs');
  const row = (key, state, extra) => Object.assign({ key, section: 'pending', package: 'p', current: '1', target: '2', update_type: 'major', state, checks: { priority: false }, links: [LINKED] }, extra);
  const store = (rows, ok) => psql(bind(nodeOf('Store dashboard').parameters.query, [JSON.stringify(rows), JSON.stringify({ broken: !ok, error: ok ? null : 'x', digest: 'd1' }), ok]), true);
  assert.deepEqual(store([row('a', 'wait'), row('b', 'ready')], true), ['f|']);
  assert.deepEqual(psql('SELECT key, state, links FROM triage.dashboard_items ORDER BY key'), ['a|wait|{277}', 'b|ready|{277}']);
  psql("UPDATE triage.dashboard_items SET first_seen = now() - interval '40 days', last_changed = now() - interval '40 days', last_checked = now() - interval '40 days'; UPDATE triage.heartbeat SET last_success = now() - interval '30 hours'");
  // Broken: nothing moves but the heartbeat's checked and detail.
  assert.deepEqual(store([], false), ['t|x']);
  const aged = "SELECT key, state, last_changed < now() - interval '1 day', last_checked < now() - interval '1 day' FROM triage.dashboard_items ORDER BY key";
  assert.deepEqual(psql(aged), ['a|wait|t|t', 'b|ready|t|t']);
  assert.deepEqual(psql("SELECT last_success < now() - interval '1 day', checked > now() - interval '1 minute' FROM triage.heartbeat WHERE name = 'dashboard-watch'"), ['t|t']);
  // a unchanged, b gone: only b's last_changed moves.
  store([row('a', 'wait')], true);
  assert.deepEqual(psql(aged), ['a|wait|t|f', 'b|gone|f|f']);
  assert.deepEqual(psql("SELECT detail ->> 'stored', detail ->> 'gone' FROM triage.heartbeat WHERE name = 'dashboard-watch'"), ['1|1']);
  store([row('a', 'ready'), row('b', 'ready')], true);
  assert.deepEqual(psql("SELECT key, state, last_changed > now() - interval '1 day', first_seen < now() - interval '1 day' FROM triage.dashboard_items ORDER BY key"), ['a|ready|t|t', 'b|ready|t|t']);
  // Retention takes only what has been gone for 30 days.
  psql("INSERT INTO triage.dashboard_items (key, state, last_changed) VALUES ('old', 'gone', now() - interval '31 days'), ('new', 'gone', now() - interval '29 days'), ('live', 'ready', now() - interval '90 days')");
  assert.equal(JSON.parse(psql('SELECT triage.prune_runs()', true)[0]).dashboard_items, 1);
  assert.deepEqual(psql("SELECT key FROM triage.dashboard_items WHERE key IN ('old', 'new', 'live') ORDER BY key"), ['live', 'new']);
  assert.throws(() => psql('DELETE FROM triage.dashboard_items', true), /permission denied/);
});

test('SQL: the heartbeat\'s stale follows the Dashboard watch, and the poll\'s ETag row round-trips', { skip }, () => {
  const beat = h.nodeOf(BEAT, 'Record last success').parameters.query;
  const stale = () => psql(beat, true)[0].split('|').pop();
  psql('DELETE FROM triage.heartbeat; TRUNCATE triage.runs, triage.watch_runs CASCADE');
  psql('INSERT INTO triage.runs (started, finished, ok) VALUES (now(), now(), true); INSERT INTO triage.watch_runs (started, finished, ok) VALUES (now(), now(), true)');
  const dash = (age) => psql(`INSERT INTO triage.heartbeat (name, last_success, checked) VALUES ('dashboard-watch', now() - interval '${age} hours', now()) ON CONFLICT (name) DO UPDATE SET last_success = excluded.last_success`);
  seedConfig(CONFIG_TEXT);
  assert.equal(stale(), 'f', 'before the first run the clock starts at the config load');
  psql("UPDATE triage.config SET loaded = now() - interval '27 hours' WHERE name = 'config.yaml'");
  assert.equal(stale(), 't');
  dash(25);
  assert.equal(stale(), 'f');
  dash(27);
  assert.equal(stale(), 't');
  seedConfig(CONFIG_TEXT.replace('dashboard_mode: "shadow"', 'dashboard_mode: "off"'));
  assert.equal(stale(), 'f');
  psql(bind(h.nodeOf(h.POLL, 'Record dashboard ETag').parameters.query, ['W/"1"']), true);
  assert.deepEqual(psql("SELECT detail ->> 'etag' FROM triage.heartbeat WHERE name = 'dashboard-etag'", true), ['W/"1"']);
});
