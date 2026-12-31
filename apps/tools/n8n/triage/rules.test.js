'use strict';
// Run with: node --test apps/tools/n8n/triage/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rules = require('./rules.js');

const HERE = __dirname;
const REPO_ROOT = path.resolve(HERE, '../../../..');
const CONFIG_TEXT = fs.readFileSync(path.join(HERE, 'config.yaml'), 'utf8');
const CONFIG = rules.loadConfig(CONFIG_TEXT);
// Sets the write_mode line, whatever it says now. Exactly one must match, so a
// format change fails here instead of running a test in the wrong mode.
const WRITE_MODE_LINE = /^write_mode: .*$/gm;
function setWriteModeLine(text, line) {
  const n = (text.match(WRITE_MODE_LINE) || []).length;
  assert.equal(n, 1, `config.yaml must have exactly one write_mode line (found ${n})`);
  return text.replace(WRITE_MODE_LINE, line);
}
const withWriteMode = (text, mode) => setWriteModeLine(text, `write_mode: "${mode}"`);
const OFF_TEXT = withWriteMode(CONFIG_TEXT, 'off');
const LABELS_TEXT = withWriteMode(CONFIG_TEXT, 'labels');

function stubHttp(map) {
  const calls = {};
  const http = async (opts) => {
    const entry = map[opts.url];
    if (entry === undefined) return { statusCode: 404, headers: {}, body: '' };
    if (Array.isArray(entry)) {
      calls[opts.url] = (calls[opts.url] || 0) + 1;
      return entry[Math.min(calls[opts.url], entry.length) - 1];
    }
    return entry;
  };
  return http;
}

// Triage fixtures only: a render pair (R11, render.test.js) has no facts.
function loadFixtures() {
  const dir = path.join(HERE, 'fixtures');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => Object.assign({ file: f }, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))))
    .filter((fx) => !fx.render);
}

function withConfigSha(facts) {
  return Object.assign({ config_sha: 'test-config-sha' }, facts);
}

function configFor(fx) {
  const cfg = JSON.parse(JSON.stringify(CONFIG));
  const o = fx.config_overrides || {};
  if (o.helm_index) cfg.helm_index = Object.assign({}, cfg.helm_index, o.helm_index);
  return cfg;
}

function byId(result) {
  const out = {};
  for (const c of result.checks) out[c.id] = c;
  return out;
}

// ------------------------------------------------------------ fixtures

const fixtures = loadFixtures();

test('fixtures directory has the known-answer cases', () => {
  const names = fixtures.map((f) => f.file);
  for (const want of [
    'caddy-patch.json', 'longhorn-kubeversion.json', 'negative-control.json', 'postgres-major.json',
    'tailscale-operator-patch.json', 'n8n-patch.json', 'inventree-minor.json', 'non-renovate-clean.json', 'non-renovate-redaction.json',
  ]) {
    assert.ok(names.includes(want), `missing fixture ${want}`);
  }
});

for (const fx of fixtures) {
  test(`fixture ${fx.file}: ${fx.name}`, async () => {
    const result = await rules.triagePR(stubHttp(fx.http || {}), withConfigSha(fx.facts), configFor(fx), rules.newCaches());
    const checks = byId(result);
    assert.equal(result.verdict, fx.expect.verdict, `verdict; reasons: ${JSON.stringify(result.reasons)}`);
    for (const [id, want] of Object.entries(fx.expect.checks || {})) {
      assert.equal(checks[id].result, want, `${id}: ${JSON.stringify(checks[id].evidence)}`);
    }
    assert.deepEqual(result.checks.map((c) => c.id), rules.CHECK_IDS);
    for (const c of result.checks) {
      assert.ok(rules.RESULTS.includes(c.result), `${c.id} result ${c.result}`);
      if (c.result !== 'not_run') {
        assert.ok(c.evidence.source_url, `${c.id} has source_url`);
        assert.ok(c.evidence.etag_or_sha, `${c.id} has etag_or_sha`);
      }
    }
    if (fx.expect.negative_control) {
      assert.equal(rules.negativeControl(fx.facts.cluster, CONFIG).result, fx.expect.negative_control);
    }
    if (fx.expect.dependants) {
      assert.deepEqual(result.dependants.map((d) => d.id), fx.expect.dependants);
      for (const d of result.dependants) {
        assert.deepEqual(Object.keys(d), ['id', 'where', 'check']);
        assert.ok(result.reasons.includes(`dependant ${d.id} (${d.where}): ${d.check}`), `dependant ${d.id} in reasons`);
      }
    }
    for (const r of fx.expect.reasons_include || []) assert.ok(result.reasons.includes(r), `reason "${r}" in ${JSON.stringify(result.reasons)}`);
    assert.equal(result.finalise, fx.expect.finalise === true, 'finalise');
  });
}

// ------------------------------------------------------------ negative control

test('negative control fails against any real cluster version', () => {
  for (const v of ['v1.30.6+k3s1', 'v1.34.12+k3s1', 'v1.40.0']) {
    const r = rules.negativeControl({ url: 'https://kubernetes.default.svc/version', gitVersion: v, etag_or_sha: 'abc' }, CONFIG);
    assert.equal(r.result, 'fail', v);
  }
});

test('negative control without a cluster version is not_run, never pass', () => {
  assert.equal(rules.negativeControl(null, CONFIG).result, 'not_run');
  assert.equal(rules.negativeControl({ url: 'x', error: 'HTTP 503' }, CONFIG).result, 'not_run');
});

// ------------------------------------------------------------ evidence

test('a pass with no evidence becomes not_run', () => {
  const c = rules.finalize({ id: 'R8', result: 'pass', evidence: { compared: 'x' } });
  assert.equal(c.result, 'not_run');
  assert.equal(c.evidence.missing_evidence, true);
  const f = rules.finalize({ id: 'R4', result: 'fail', evidence: { source_url: 'u' } });
  assert.equal(f.result, 'not_run');
});

test('missing registry evidence turns a caddy patch into review, not low-risk', async () => {
  const fx = fixtures.find((f) => f.file === 'caddy-patch.json');
  const result = await rules.triagePR(stubHttp({}), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.equal(byId(result).R8.result, 'not_run');
  assert.equal(result.verdict, 'review');
});

test('missing cluster version makes R4 not_run for a chart', async () => {
  const fx = fixtures.find((f) => f.file === 'longhorn-kubeversion.json');
  const facts = Object.assign({}, withConfigSha(fx.facts), { cluster: null });
  const result = await rules.triagePR(stubHttp(fx.http), facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R4.result, 'not_run');
  assert.notEqual(result.verdict, 'low-risk');
});

// ------------------------------------------------------------ single rules

function caddyWith(mutate) {
  const fx = JSON.parse(JSON.stringify(fixtures.find((f) => f.file === 'caddy-patch.json')));
  mutate(fx);
  return fx;
}

test('R1: Renovate table disagreeing with the diff goes to review', async () => {
  const fx = caddyWith((f) => { f.facts.pr.body = f.facts.pr.body.replace('| patch |', '| minor |'); });
  const result = await rules.triagePR(stubHttp(fx.http), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.equal(byId(result).R1.result, 'flag');
  assert.equal(result.verdict, 'review');
});

test('R6: a release-note keyword goes to review', async () => {
  const fx = caddyWith((f) => {
    f.facts.pr.body = f.facts.pr.body.replace('---\n\n### Configuration', '---\n\n### Release Notes\n\nThis release has a BREAKING CHANGE.\n\n---\n\n### Configuration');
  });
  const result = await rules.triagePR(stubHttp(fx.http), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.equal(byId(result).R6.result, 'flag');
  assert.equal(result.verdict, 'review');
});

test('R8: an image without linux/amd64 is blocked', async () => {
  const fx = caddyWith((f) => {
    const key = Object.keys(f.http)[0];
    f.http[key].body = JSON.stringify({ manifests: [{ platform: { os: 'linux', architecture: 'arm64' } }] });
  });
  const result = await rules.triagePR(stubHttp(fx.http), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.equal(byId(result).R8.result, 'fail');
  assert.equal(result.verdict, 'blocked');
});

test('R8: a single-platform manifest is checked through its config blob', async () => {
  const fx = caddyWith((f) => {
    const key = Object.keys(f.http)[0];
    f.http[key].body = { schemaVersion: 2, config: { digest: 'sha256:cfg' }, layers: [] };
    f.http['https://registry-1.docker.io/v2/library/caddy/blobs/sha256:cfg'] = { statusCode: 200, headers: {}, body: { os: 'linux', architecture: 'amd64' } };
  });
  const result = await rules.triagePR(stubHttp(fx.http), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.equal(byId(result).R8.result, 'pass');
  assert.equal(result.verdict, 'low-risk');
});

test('R2: a second file makes the change wider than one line', async () => {
  const fx = caddyWith((f) => {
    f.facts.files.items.push({ filename: 'apps/tools/example/other.yaml', additions: 3, deletions: 0, patch: '@@ -1,1 +1,4 @@\n a: 1\n+b: 2\n+c: 3\n+d: 4' });
  });
  const result = await rules.triagePR(stubHttp(fx.http), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.equal(byId(result).R2.result, 'flag');
  assert.equal(result.verdict, 'review');
});

function chartPR(chart, from, to, file, branch) {
  return {
    repo: 'owner/fluxcd',
    now: '2026-11-14T00:00:00Z',
    config_sha: 'test-config-sha',
    pr: {
      number: 1, html_url: 'https://github.com/owner/fluxcd/pull/1', etag: 'W/"e"', head_sha: 'a'.repeat(40),
      head_ref: branch || `renovate/${chart}-x`, user_login: 'renovate[bot]', title: 't',
      body: `| Package | Type | Update | Change |\n|---|---|---|---|\n| [${chart}](https://example.invalid) | HelmChart | ${rules.classifyUpdate(from, to)} | \`${from}\` → \`${to}\` |\n`,
      created_at: '2026-11-13T00:00:00Z', mergeable: true, mergeable_state: 'clean', draft: false,
    },
    files: {
      url: 'https://api.github.com/repos/owner/fluxcd/pulls/1/files', etag: 'W/"f"',
      items: [{ filename: file, additions: 1, deletions: 1, patch: `@@ -1,4 +1,4 @@\n   chart:\n     spec:\n       chart: ${chart}\n-      version: ${from}\n+      version: ${to}` }],
    },
    dashboard: { url: 'https://api.github.com/repos/owner/fluxcd/issues/2', etag: 'W/"d"', body: '## Open\n' },
    cluster: { url: 'https://kubernetes.default.svc/version', gitVersion: 'v1.34.12+k3s1', etag_or_sha: 'c' },
    patterns: [],
  };
}

function indexFor(chart, version, kubeVersion) {
  return {
    statusCode: 200,
    headers: { etag: '"i"' },
    body: `apiVersion: v1\nentries:\n  ${chart}:\n  - name: ${chart}\n${kubeVersion ? `    kubeVersion: '${kubeVersion}'\n` : ''}    version: ${version}\n`,
  };
}

test('R5: Traefik 24 breaks the cap and is blocked', async () => {
  const facts = chartPR('traefik', '23.2.0', '24.0.0', 'infrastructure/controllers/traefik.yaml');
  const http = stubHttp({ 'https://helm.traefik.io/traefik/index.yaml': indexFor('traefik', '24.0.0') });
  const result = await rules.triagePR(http, facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R5.result, 'fail');
  assert.equal(result.verdict, 'blocked');
});

test('R5: Longhorn skipping a minor is blocked', async () => {
  const facts = chartPR('longhorn', '1.11.3', '1.13.0', 'infrastructure/controllers/longhorn.yaml');
  const http = stubHttp({ 'https://charts.longhorn.io/index.yaml': indexFor('longhorn', '1.13.0', '>=1.25.0-0') });
  const result = await rules.triagePR(http, facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R5.result, 'fail');
  assert.equal(result.verdict, 'blocked');
});

test('R5: rook-ceph reappearing is blocked', async () => {
  const facts = chartPR('rook-ceph', '1.21.0', '1.21.1', 'infrastructure/controllers/rook.yaml');
  const result = await rules.triagePR(stubHttp({}), facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R5.result, 'fail');
  assert.equal(result.verdict, 'blocked');
});

test('R5: a Portainer member outside the group branch is blocked', async () => {
  const facts = chartPR('portainer', '245.3.1', '245.3.2', 'apps/infrastructure/portainer/app/helmrelease-portainer.yaml', 'renovate/portainer-245.x');
  const http = stubHttp({ 'https://portainer.github.io/k8s/index.yaml': indexFor('portainer', '245.3.2') });
  const result = await rules.triagePR(http, facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R5.result, 'fail');
  const ok = chartPR('portainer', '245.3.1', '245.3.2', 'apps/infrastructure/portainer/app/helmrelease-portainer.yaml', 'renovate/portainer');
  const okResult = await rules.triagePR(http, ok, CONFIG, rules.newCaches());
  assert.equal(byId(okResult).R5.result, 'pass');
  assert.equal(okResult.verdict, 'low-risk', JSON.stringify(okResult.reasons));
});

test('an ungated chart patch under infrastructure/ with no override is review, not low-risk', async () => {
  const facts = chartPR('external-secrets', '2.14.0', '2.14.1', 'infrastructure/controllers/external-secrets.yaml');
  const http = stubHttp({ 'https://charts.external-secrets.io/index.yaml': indexFor('external-secrets', '2.14.1') });
  const result = await rules.triagePR(http, facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R2.result, 'flag');
  assert.equal(byId(result).R2.evidence.compared.path_class_override, undefined);
  assert.equal(result.verdict, 'review');
});

// ------------------------------------------------------------ path_class_overrides

const TAILSCALE_INDEX = 'https://pkgs.tailscale.com/helmcharts/index.yaml';

test('override: a Tailscale operator patch under infrastructure/ is low-risk, and says why', async () => {
  const facts = chartPR('tailscale-operator', '1.104.4', '1.104.7', 'infrastructure/tailscale/helmrelease.yaml');
  const result = await rules.triagePR(stubHttp({ [TAILSCALE_INDEX]: indexFor('tailscale-operator', '1.104.7') }), facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R2.result, 'pass');
  assert.deepEqual(byId(result).R2.evidence.compared.path_class_override, { package: 'tailscale-operator', datasource: 'helm', path_class: 'infrastructure', update_types: ['patch', 'minor'] });
  assert.equal(result.verdict, 'low-risk', JSON.stringify(result.reasons));
  const minor = chartPR('tailscale-operator', '1.104.7', '1.106.0', 'infrastructure/tailscale/helmrelease.yaml');
  const minorResult = await rules.triagePR(stubHttp({ [TAILSCALE_INDEX]: indexFor('tailscale-operator', '1.106.0') }), minor, CONFIG, rules.newCaches());
  assert.equal(minorResult.verdict, 'low-risk', JSON.stringify(minorResult.reasons));
});

test('override: the same Tailscale bump with a wide edit is review (the override lifts only the path reason)', async () => {
  const facts = chartPR('tailscale-operator', '1.104.4', '1.104.7', 'infrastructure/tailscale/helmrelease.yaml');
  facts.files.items[0].additions = 3;
  facts.files.items[0].patch += '\n+      values:\n+        operatorConfig: {}';
  const result = await rules.triagePR(stubHttp({ [TAILSCALE_INDEX]: indexFor('tailscale-operator', '1.104.7') }), facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R2.result, 'flag');
  assert.equal(byId(result).R2.evidence.compared.path_class_override, undefined);
  assert.equal(result.verdict, 'review');
});

test('override: other checks still apply to an overridden Tailscale bump (R6 keyword, R4 fail)', async () => {
  const facts = chartPR('tailscale-operator', '1.104.4', '1.104.7', 'infrastructure/tailscale/helmrelease.yaml');
  facts.pr.body += '\n### Release Notes\n\nThe CRD gains a field.\n\n---\n';
  const http = stubHttp({ [TAILSCALE_INDEX]: indexFor('tailscale-operator', '1.104.7') });
  const r6 = await rules.triagePR(http, facts, CONFIG, rules.newCaches());
  assert.equal(byId(r6).R2.result, 'pass');
  assert.equal(r6.verdict, 'review');
  const r4 = chartPR('tailscale-operator', '1.104.4', '1.104.7', 'infrastructure/tailscale/helmrelease.yaml');
  const blocked = await rules.triagePR(stubHttp({ [TAILSCALE_INDEX]: indexFor('tailscale-operator', '1.104.7', '>=99') }), r4, CONFIG, rules.newCaches());
  assert.equal(blocked.verdict, 'blocked');
});

test('override: a Tailscale operator major is gated (R3) and goes to deep-review', async () => {
  const facts = chartPR('tailscale-operator', '1.104.7', '2.0.0', 'infrastructure/tailscale/helmrelease.yaml');
  const result = await rules.triagePR(stubHttp({ [TAILSCALE_INDEX]: indexFor('tailscale-operator', '2.0.0') }), facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R3.result, 'flag');
  assert.equal(byId(result).R2.result, 'flag', 'majors are not in the override');
  assert.equal(result.verdict, 'deep-review');
});

// ------------------------------------------------------------ floors and dependants

test('floor: an n8n major is still deep-review through R3', async () => {
  const fx = fixtures.find((f) => f.file === 'n8n-patch.json');
  const facts = JSON.parse(JSON.stringify(fx.facts));
  facts.pr.body = facts.pr.body.replace('| patch | `2.47.7` → `2.47.8` |', '| major | `2.47.7` → `3.0.0` |');
  facts.files.items[0].patch = facts.files.items[0].patch.replace('n8n:2.47.8', 'n8n:3.0.0');
  const http = stubHttp({ 'https://registry-1.docker.io/v2/n8nio/n8n/manifests/3.0.0': fx.http[Object.keys(fx.http)[0]] });
  const result = await rules.triagePR(http, withConfigSha(facts), CONFIG, rules.newCaches());
  assert.equal(byId(result).R3.result, 'flag');
  assert.equal(result.verdict, 'deep-review');
});

test('floor: a deep-review dependant floor lifts a clean patch, and never improves a blocked one', async () => {
  const cfg = JSON.parse(JSON.stringify(CONFIG));
  cfg.dependants.caddy[0].floor = 'deep-review';
  const fx = fixtures.find((f) => f.file === 'caddy-patch.json');
  const result = await rules.triagePR(stubHttp(fx.http), withConfigSha(fx.facts), cfg, rules.newCaches());
  assert.equal(result.verdict, 'deep-review');
  assert.ok(result.reasons.includes('floor deep-review: dependant media-serving of caddy'));
  const arm = caddyWith((f) => {
    const key = Object.keys(f.http)[0];
    f.http[key].body = JSON.stringify({ manifests: [{ platform: { os: 'linux', architecture: 'arm64' } }] });
  });
  const blocked = await rules.triagePR(stubHttp(arm.http), withConfigSha(arm.facts), cfg, rules.newCaches());
  assert.equal(blocked.verdict, 'blocked');
});

test('dependants: a package with none carries an empty list', async () => {
  const fx = fixtures.find((f) => f.file === 'postgres-major.json');
  const result = await rules.triagePR(stubHttp(fx.http || {}), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.deepEqual(result.dependants, []);
  assert.ok(!result.reasons.some((r) => r.startsWith('dependant ')));
});

// ------------------------------------------------------------ non-Renovate PRs

test('non-Renovate: R9 not run leaves a human verdict unfinalised', async () => {
  const fx = fixtures.find((f) => f.file === 'non-renovate-clean.json');
  const facts = Object.assign({}, withConfigSha(fx.facts), { patterns: [] });
  const result = await rules.triagePR(stubHttp({}), facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R9.result, 'not_run');
  assert.equal(result.verdict, 'human');
  assert.equal(result.finalise, false);
});

test('non-Renovate: no network call is made', async () => {
  const fx = fixtures.find((f) => f.file === 'non-renovate-clean.json');
  let calls = 0;
  await rules.triagePR(async () => { calls++; return { statusCode: 500 }; }, withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.equal(calls, 0);
});

// ------------------------------------------------------------ carried verdicts

function previousOf(result, id) {
  return { id, verdict: result.verdict, results: result.checks.map((c) => ({ id: c.id, result: c.result })) };
}

test('carry: the same verdict and per-check results give a carried row with no checks', async () => {
  const fx = fixtures.find((f) => f.file === 'caddy-patch.json');
  const result = await rules.triagePR(stubHttp(fx.http), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  assert.deepEqual(rules.carryForward(result, previousOf(result, 41)), { carried_from: 41, checks: null });
});

test('carry: one check changed gives a full row', async () => {
  const fx = fixtures.find((f) => f.file === 'caddy-patch.json');
  const result = await rules.triagePR(stubHttp(fx.http), withConfigSha(fx.facts), CONFIG, rules.newCaches());
  const prev = previousOf(result, 41);
  prev.results.find((c) => c.id === 'R7').result = 'flag';
  assert.deepEqual(rules.carryForward(result, prev), { carried_from: null, checks: result.checks });
  const otherVerdict = Object.assign(previousOf(result, 41), { verdict: 'review' });
  assert.equal(rules.carryForward(result, otherVerdict).carried_from, null);
  const fewer = previousOf(result, 41);
  fewer.results.pop();
  assert.equal(rules.carryForward(result, fewer).carried_from, null);
  assert.equal(rules.carryForward(result, null).carried_from, null);
  assert.equal(rules.carryForward(result, { id: 41, verdict: 'low-risk', results: null }).carried_from, null);
});

test('a chart major is gated (R3) and goes to deep-review', async () => {
  const facts = chartPR('reflector', '9.1.0', '10.0.77', 'infrastructure/controllers/emberstack.yaml');
  const http = stubHttp({ 'https://emberstack.github.io/helm-charts/index.yaml': indexFor('reflector', '10.0.77') });
  const result = await rules.triagePR(http, facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R3.result, 'flag');
  assert.equal(result.verdict, 'deep-review');
});

test('a change under clusters/ goes to deep-review', async () => {
  const facts = chartPR('reloader', '2.2.19', '2.2.20', 'clusters/home/flux-system/gotk-components.yaml');
  const result = await rules.triagePR(stubHttp({}), facts, CONFIG, rules.newCaches());
  assert.equal(result.verdict, 'deep-review');
});

test('R9: a deny-list hit on a non-Renovate PR is blocked and never echoes the pattern', async () => {
  const secretish = 'Example-Retailer-Name';
  const facts = {
    repo: 'owner/fluxcd', now: '2026-11-14T00:00:00Z', config_sha: 's',
    pr: { number: 5, html_url: 'https://github.com/owner/fluxcd/pull/5', etag: 'W/"p"', head_sha: 'b'.repeat(40), head_ref: 'feat/x', user_login: 'someone', title: 'feat: x', body: 'adds a thing', created_at: '2026-11-13T00:00:00Z', mergeable: true, mergeable_state: 'clean', draft: false },
    files: { url: 'https://api.github.com/repos/owner/fluxcd/pulls/5/files', etag: 'W/"f"', items: [{ filename: 'docs/x.md', additions: 1, deletions: 0, patch: `@@ -0,0 +1 @@\n+bought it from example-retailer-name last week` }] },
    dashboard: null, cluster: null,
    patterns: [secretish.toLowerCase(), '/never-matches-\\d+/'],
  };
  const result = await rules.triagePR(stubHttp({}), facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R9.result, 'fail');
  assert.equal(result.verdict, 'blocked');
  assert.ok(!JSON.stringify(result).toLowerCase().includes(secretish.toLowerCase()), 'pattern echoed');
  const clean = JSON.parse(JSON.stringify(facts));
  clean.files.items[0].patch = '@@ -0,0 +1 @@\n+nothing to see';
  const cleanResult = await rules.triagePR(stubHttp({}), clean, CONFIG, rules.newCaches());
  assert.equal(byId(cleanResult).R9.result, 'pass');
  assert.notEqual(cleanResult.verdict, 'low-risk');
  const none = Object.assign({}, clean, { patterns: [] });
  assert.equal(byId(await rules.triagePR(stubHttp({}), none, CONFIG, rules.newCaches())).R9.result, 'not_run');
});

// ------------------------------------------------------------ parsers

test('satisfies: Helm kubeVersion constraints', () => {
  const cases = [
    ['v1.34.12+k3s1', '>=1.34.0-0', true],
    ['v1.30.6+k3s1', '>=1.34.0-0', false],
    ['v1.34.12+k3s1', '>=1.25.0-0', true],
    ['v1.34.12+k3s1', '>= 1.21.0 < 1.33.0', false],
    ['v1.32.1', '>= 1.21.0 < 1.33.0', true],
    ['v1.34.12', '>=1.21.0, <1.35.0', true],
    ['v1.34.12', '^1.20', true],
    ['v1.34.12', '~1.33', false],
    ['v1.34.12', '1.34.x', true],
    ['v1.34.12', '<1.30 || >=1.34', true],
    ['v1.34.12', '>=99', false],
    ['v1.34.12', 'not a constraint', null],
  ];
  for (const [v, c, want] of cases) assert.equal(rules.satisfies(v, c), want, `${v} vs ${c}`);
});

test('classifyUpdate', () => {
  assert.equal(rules.classifyUpdate('2.11.7-alpine', '2.11.9-alpine'), 'patch');
  assert.equal(rules.classifyUpdate('17.11-alpine', '18.6-alpine'), 'major');
  assert.equal(rules.classifyUpdate('1.12.2', '1.13.0'), 'minor');
  assert.equal(rules.classifyUpdate('v2.2.19', 'v2.2.20'), 'patch');
  assert.equal(rules.classifyUpdate('1.0', '1.0', null, 'sha256:x'), 'pin');
  assert.equal(rules.classifyUpdate('1.0', '1.0', 'sha256:x', 'sha256:y'), 'digest');
  assert.equal(rules.classifyUpdate('1.2.0', '1.1.0'), 'downgrade');
});

test('parseImageRef', () => {
  assert.deepEqual(rules.parseImageRef('caddy:2.11.9-alpine'), { registry: 'docker.io', repository: 'library/caddy', tag: '2.11.9-alpine', digest: null, depName: 'caddy' });
  assert.equal(rules.parseImageRef('n8nio/n8n:2.47.7').depName, 'n8nio/n8n');
  const g = rules.parseImageRef('ghcr.io/owner/app:v1.0.0@sha256:abc');
  assert.equal(g.registry, 'ghcr.io');
  assert.equal(g.repository, 'owner/app');
  assert.equal(g.digest, 'sha256:abc');
  assert.equal(rules.parseImageRef('localhost:5000/x').registry, 'localhost:5000');
});

test('parseDashboard reads the three sections', () => {
  const d = rules.parseDashboard('## Pending Approval\n - [ ] <!-- approve-branch=renovate/a -->x\n## Open\n - [ ] <!-- rebase-branch=renovate/b -->y\n## PR Closed (Blocked)\n - [ ] <!-- recreate-branch=renovate/c -->z\n## Detected Dependencies\n');
  assert.deepEqual([d.pending, d.open, d.closed], [['renovate/a'], ['renovate/b'], ['renovate/c']]);
  // The held updates (dashboard.test.js) leave out open PRs.
  assert.deepEqual(d.items.map((i) => [i.key, i.section]), [['renovate/a', 'pending'], ['renovate/c', 'closed']]);
});

test('findChartEntry handles both index indentation styles and JSON', () => {
  const flat = 'apiVersion: v1\nentries:\n  a:\n  - version: 1.0.0\n    kubeVersion: ">=1.20"\n  b:\n  - version: 2.0.0\n';
  assert.deepEqual(rules.findChartEntry(flat, 'a', '1.0.0'), { found: true, kubeVersion: '>=1.20' });
  assert.deepEqual(rules.findChartEntry(flat, 'b', '2.0.0'), { found: true, kubeVersion: null });
  assert.deepEqual(rules.findChartEntry(flat, 'a', '9.9.9'), { found: false, kubeVersion: null });
  assert.equal(rules.findChartEntry('<html>', 'a', '1'), null);
  const json = JSON.stringify({ entries: { a: [{ version: 'v1.2.3', kubeVersion: '>=1.30' }] } });
  assert.deepEqual(rules.findChartEntry(json, 'a', '1.2.3'), { found: true, kubeVersion: '>=1.30' });
});

test('parseRenovateTable reads docker and helm tables', () => {
  const rows = rules.parseRenovateTable(fixtures.find((f) => f.file === 'postgres-major.json').facts.pr.body);
  assert.deepEqual(rows.map((r) => [r.package, r.update, r.from, r.to]), [['postgres', 'major', '17.11-alpine', '18.6-alpine']]);
  const helm = rules.parseRenovateTable(fixtures.find((f) => f.file === 'longhorn-kubeversion.json').facts.pr.body);
  assert.equal(helm[0].type, 'HelmChart');
});

test('sha256Hex matches node:crypto', () => {
  const crypto = require('node:crypto');
  const inputs = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'kubeVersion: ">=1.34.0-0" é ✓', CONFIG_TEXT];
  for (const s of inputs) {
    assert.equal(rules.sha256Hex(s), crypto.createHash('sha256').update(s, 'utf8').digest('hex'), JSON.stringify(s.slice(0, 20)));
  }
});

test('an index with no ETag still gives R4 evidence (content hash)', async () => {
  const facts = chartPR('reloader', '2.2.19', '2.2.20', 'apps/example/reloader.yaml');
  const idx = indexFor('reloader', '2.2.20', '>=1.20.0-0');
  idx.headers = {};
  const result = await rules.triagePR(stubHttp({ 'https://stakater.github.io/stakater-charts/index.yaml': idx }), facts, CONFIG, rules.newCaches());
  assert.equal(byId(result).R4.result, 'pass');
  assert.match(byId(result).R4.evidence.etag_or_sha, /^sha256:[0-9a-f]{64}$/);
});

// ------------------------------------------------------------ PR selection

test('selectPRs: oldest first, skip seen SHAs, cap clears the ETag', () => {
  const pr = (n, sha, created, draft) => ({ number: n, head: { sha }, created_at: created, draft: !!draft });
  const lists = [{
    repo: 'owner/fluxcd',
    previous_etag: '"old"',
    response: { statusCode: 200, headers: { etag: '"new"' }, body: [pr(3, 'c', '2026-11-03'), pr(1, 'a', '2026-11-01'), pr(2, 'b', '2026-11-02'), pr(4, 'd', '2026-11-04', true)] },
  }];
  const cfg = Object.assign({}, CONFIG, { per_run_cap: 10 });
  const all = rules.selectPRs(lists, ['owner/fluxcd#2@b'], cfg);
  assert.deepEqual(all.selected.map((s) => s.number), [1, 3]);
  assert.equal(all.etags['owner/fluxcd'], '"new"');
  const capped = rules.selectPRs(lists, [], Object.assign({}, cfg, { per_run_cap: 1 }));
  assert.deepEqual(capped.selected.map((s) => s.number), [1]);
  assert.equal(capped.etags['owner/fluxcd'], null);
  const notModified = rules.selectPRs([{ repo: 'owner/fluxcd', previous_etag: '"old"', response: { statusCode: 304, headers: {}, body: '' } }], [], cfg);
  assert.deepEqual(notModified.selected, []);
  assert.equal(notModified.etags['owner/fluxcd'], '"old"');
  assert.throws(() => rules.selectPRs([{ repo: 'owner/fluxcd', response: { statusCode: 403, body: {} } }], [], cfg));
});

// ------------------------------------------------------------ config

test('config: write_mode is labels and validated', () => {
  assert.equal(CONFIG.write_mode, 'labels');
  assert.ok(rules.WRITE_MODES.includes(CONFIG.write_mode));
  assert.equal(rules.loadConfig(OFF_TEXT).write_mode, 'off');
  assert.equal(rules.loadConfig(LABELS_TEXT).write_mode, 'labels');
  assert.deepEqual(CONFIG.repos, ['dazzathewiz/fluxcd']);
  assert.equal(CONFIG.per_run_cap, 10);
  assert.throws(() => rules.loadConfig(withWriteMode(CONFIG_TEXT, 'all')), /write_mode/);
  assert.throws(() => rules.loadConfig(setWriteModeLine(CONFIG_TEXT, 'write_mode: off\n  bad: indent')));
});

test('config: the one-line repos list (read by SQL) matches the parsed config', () => {
  assert.deepEqual(rules.reposFromConfigLine(CONFIG_TEXT), CONFIG.repos);
  assert.doesNotThrow(() => rules.assertReposMatch(CONFIG, ['dazzathewiz/fluxcd']));
  assert.throws(() => rules.assertReposMatch(CONFIG, []), /repos from SQL/);
  assert.deepEqual(rules.reposFromConfigLine('a: 1\nrepos:\n  - x/y\n'), []);
});

test('config: folded >- scalars read as one line, and # inside them is text', () => {
  const cfg = rules.parseConfigYaml('a:\n  - id: x\n    check: >-\n      one # two\n      three\n\n      four\n    where: w\nb: 1\n');
  assert.deepEqual(cfg, { a: [{ id: 'x', check: 'one # two three\nfour', where: 'w' }], b: 1 });
  assert.match(CONFIG.dependants['inventree/inventree'][0].check, /^REST API changes in the release notes \(API version bumps, removed or renamed fields\) on: part, .* icons$/);
  assert.throws(() => rules.parseConfigYaml('a: >-\nb: 1\n'), /empty folded scalar/);
  assert.throws(() => rules.parseConfigYaml('a: |\n  x\n'), /unsupported YAML syntax/);
});

test('config: the new keys load as written', () => {
  assert.deepEqual(CONFIG.review_floor_packages, ['n8nio/n8n']);
  assert.deepEqual(CONFIG.path_class_overrides, [{ package: 'tailscale-operator', datasource: 'helm', path_class: 'infrastructure', update_types: ['patch', 'minor'] }]);
  assert.deepEqual(Object.keys(CONFIG.dependants), ['inventree/inventree', 'caddy']);
  assert.deepEqual(CONFIG.dependants['inventree/inventree'].map((d) => [d.id, d.where, d.floor]), [['intake-script', 'off-repo operator workspace', 'review']]);
  assert.deepEqual(CONFIG.dependants.caddy.map((d) => [d.id, d.where, d.floor]), [['media-serving', 'inventory app', null]]);
});

test('config: unknown keys and bad packages fail loudly', () => {
  const bad = (from, to, re) => assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace(from, to)), re, `${from} -> ${to}`);
  bad('per_run_cap: 10', 'per_run_cap: 10\nper_run_cpa: 5', /unknown key\(s\) per_run_cpa/);
  bad('    path_class: infrastructure', '    path_class: infrastructure\n    lifts: everything', /path_class_overrides\[0\] has unknown key\(s\) lifts/);
  bad('    path_class: infrastructure', '    path_class: clusters', /path_class must be one of infrastructure, other/);
  bad('  - package: tailscale-operator\n    datasource: helm', '  - package: tailscale-operater\n    datasource: helm', /names chart tailscale-operater, which has no helm_index entry/);
  bad('update_types: [patch, minor]', 'update_types: [patch, major]', /majors stay gated/);
  bad('review_floor_packages: [n8nio/n8n]', 'review_floor_packages: ["N8N IO"]', /invalid package "N8N IO"/);
  bad('      floor: review', '      floor: low-risk', /floor must be one of deep-review, review/);
  bad('      floor: review', '      floor: review\n      severity: high', /intake-script|unknown key\(s\) severity/);
  bad('    - id: media-serving', '    - id: intake-script', /repeats id intake-script/);
  bad('      where: inventory app\n', '', /needs where/);
});

test('config drift: packages named by floors, overrides and dependants are in the repo', () => {
  const text = [].concat(walkYaml(path.join(REPO_ROOT, 'apps'), []), walkYaml(path.join(REPO_ROOT, 'infrastructure'), []))
    .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const named = CONFIG.review_floor_packages.concat(CONFIG.path_class_overrides.map((o) => o.package), Object.keys(CONFIG.dependants));
  for (const p of named) {
    const image = new RegExp(`image:\\s*["']?(docker\\.io/)?(library/)?${p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}:`);
    const chart = new RegExp(`^\\s+chart:\\s*${p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\s*$`, 'm');
    assert.ok(image.test(text) || chart.test(text), `${p} is not an image or chart in apps/ or infrastructure/`);
  }
});

function renovateRules() {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'renovate.json'), 'utf8')).packageRules;
}

const DATASOURCE_OF_MANAGER = { flux: null };

test('config drift: gated list mirrors renovate.json dependencyDashboardApproval rules', () => {
  const fromRenovate = [];
  for (const r of renovateRules()) {
    if (!r.dependencyDashboardApproval) continue;
    const pkgs = r.matchPackageNames || [null];
    const ds = r.matchDatasources ? r.matchDatasources[0] : (r.matchManagers ? DATASOURCE_OF_MANAGER[r.matchManagers[0]] : null);
    for (const p of pkgs) fromRenovate.push(JSON.stringify([p, ds || null, (r.matchUpdateTypes || []).slice().sort()]));
  }
  const fromConfig = CONFIG.gated.map((g) => JSON.stringify([g.package, g.datasource, g.update_types.slice().sort()]));
  assert.deepEqual(fromConfig.slice().sort(), fromRenovate.slice().sort());
});

test('config drift: caps mirror renovate.json allowedVersions', () => {
  const fromRenovate = [];
  for (const r of renovateRules()) {
    if (!r.allowedVersions) continue;
    const m = r.allowedVersions.match(/^<(\S+)$/);
    assert.ok(m, `unsupported allowedVersions ${r.allowedVersions}`);
    for (const p of r.matchPackageNames) fromRenovate.push(`${p} <${m[1]}`);
  }
  assert.deepEqual(CONFIG.caps.map((c) => `${c.package} <${c.below}`).sort(), fromRenovate.sort());
});

// Groups and one-minor packages are compared by compareRules (rules drift,
// below). The branch is config's own: Renovate's default for the group.
test('config drift: each group comes from Renovate\'s default branch for it', () => {
  assert.ok(CONFIG.groups.length > 0);
  for (const g of CONFIG.groups) assert.equal(g.branch, `renovate/${g.name}`);
});

function walkYaml(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!['experiments', 'node_modules', '.git'].includes(e.name)) walkYaml(p, out);
    } else if (/\.ya?ml$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

test('config drift: helm_index matches the repo HelmReleases and HelmRepositories', () => {
  const files = [].concat(
    walkYaml(path.join(REPO_ROOT, 'apps'), []),
    walkYaml(path.join(REPO_ROOT, 'infrastructure'), []),
    walkYaml(path.join(REPO_ROOT, 'clusters/home/helm-repositories'), []),
  );
  const repoUrls = {};
  const releases = [];
  for (const f of files) {
    for (const doc of fs.readFileSync(f, 'utf8').split(/^---\s*$/m)) {
      const kind = (doc.match(/^kind:[ \t]*(\S+)/m) || [])[1];
      if (kind === 'HelmRepository') {
        const name = (doc.match(/^metadata:[ \t]*\n(?:[ \t]+.*\n)*?[ \t]+name:[ \t]*(\S+)/m) || [])[1];
        const url = (doc.match(/^[ \t]+url:[ \t]*(\S+)/m) || [])[1];
        if (name && url) repoUrls[name] = url;
      }
      if (kind === 'HelmRelease') {
        const chart = (doc.match(/^[ \t]+chart:[ \t]*(\S+)[ \t]*$/m) || [])[1];
        const source = (doc.match(/sourceRef:[ \t]*\n(?:[ \t]+.*\n)*?[ \t]+name:[ \t]*(\S+)/m) || [])[1];
        if (chart) releases.push({ chart, source, file: path.relative(REPO_ROOT, f) });
      }
    }
  }
  assert.ok(releases.length > 5, 'found HelmReleases');
  const expected = {};
  for (const r of releases) {
    assert.ok(repoUrls[r.source], `${r.file}: no HelmRepository ${r.source}`);
    expected[r.chart] = repoUrls[r.source];
  }
  assert.deepEqual(CONFIG.helm_index, expected);
});

// ------------------------------------------------ rules drift (renovate.json vs config.yaml)

const RENOVATE_TEXT = fs.readFileSync(path.join(REPO_ROOT, 'renovate.json'), 'utf8');
const renovateDoc = () => JSON.parse(RENOVATE_TEXT);
const drift = (doc, config) => rules.compareRules(rules.deriveRenovateRules(doc), config || CONFIG);
const withRules = (fn) => { const d = renovateDoc(); fn(d.packageRules, d); return d; };

test('rules drift: the repo\'s renovate.json and config.yaml agree, and every drift_ignore entry is used', () => {
  const r = drift(RENOVATE_TEXT);
  assert.deepEqual(r.items, []);
  assert.equal(r.drift, false);
  assert.deepEqual(r.unused_ignores, []);
  for (const ig of CONFIG.drift_ignore) assert.ok(ig.reason.length > 0 && ig.reason.length <= 80, `short reason: ${ig.reason}`);
});

test('rules drift: an added gated rule is missing-in-config', () => {
  const d = withRules((rs) => rs.push({ matchDatasources: ['docker'], matchPackageNames: ['grafana/grafana'], matchUpdateTypes: ['major'], dependencyDashboardApproval: true }));
  const r = drift(d);
  assert.equal(r.drift, true);
  assert.deepEqual(r.items, [{ section: 'gated', kind: 'missing-in-config', key: 'grafana/grafana@docker:major' }]);
});

test('rules drift: a cap removed from renovate.json is missing-in-renovate', () => {
  const d = withRules((rs) => rs.splice(rs.findIndex((x) => x.allowedVersions === '<24.0.0'), 1));
  assert.deepEqual(drift(d).items, [
    { section: 'caps', kind: 'missing-in-renovate', key: 'traefik<24.0.0' },
    { section: 'dashboard_caps', kind: 'missing-in-renovate', key: 'traefik<24.0.0' },
  ]);
});

test('rules drift: every allowedVersions cap needs a dashboard_caps entry, and every entry a cap', () => {
  const without = Object.assign({}, CONFIG, { dashboard_caps: CONFIG.dashboard_caps.filter((c) => c.package !== 'fluxcd/flux2') });
  assert.deepEqual(drift(RENOVATE_TEXT, without).items, [{ section: 'dashboard_caps', kind: 'missing-in-config', key: 'fluxcd/flux2<2.10.0' }]);
  const extra = Object.assign({}, CONFIG, { dashboard_caps: CONFIG.dashboard_caps.concat([{ package: 'caddy', below: '3.0.0', clear: 'manual' }]) });
  assert.deepEqual(drift(RENOVATE_TEXT, extra).items, [{ section: 'dashboard_caps', kind: 'missing-in-renovate', key: 'caddy<3.0.0' }]);
  // A cap whose limit moved is drift both ways.
  const moved = withRules((rs) => { rs.find((x) => x.allowedVersions === '<24.0.0').allowedVersions = '<25.0.0'; });
  assert.deepEqual(drift(moved).items.filter((i) => i.section === 'dashboard_caps').map((i) => [i.kind, i.key]),
    [['missing-in-config', 'traefik<25.0.0'], ['missing-in-renovate', 'traefik<24.0.0']]);
  assert.equal(rules.rulesDriftLine({ state: 'done', items: [{ section: 'dashboard_caps', kind: 'missing-in-config', key: 'traefik<25.0.0' }] }), 'Rules drift: 1 item(s) — `dashboard_caps traefik<25.0.0`');
});

test('rules drift: an allowedVersions the caps can\'t express is unmappable, never dropped', () => {
  for (const v of ['^2.0.0', '/^v?2\\./', '<=2.0.0', '>=1.0.0 <2.0.0']) {
    const d = withRules((rs) => { rs.find((x) => x.allowedVersions === '<24.0.0').allowedVersions = v; });
    const r = drift(d);
    assert.equal(r.drift, true, v);
    assert.deepEqual(r.items.map((i) => [i.section, i.kind, i.key]), [
      ['caps', 'missing-in-renovate', 'traefik<24.0.0'],
      ['dashboard_caps', 'missing-in-renovate', 'traefik<24.0.0'],
      ['packageRules', 'unmappable', 'allowedVersions@traefik'],
    ], v);
  }
  // A cap on a rule with no package, or limited to some update types, is unmappable too.
  const noPkg = withRules((rs) => rs.push({ matchDatasources: ['helm'], allowedVersions: '<2.0.0' }));
  assert.ok(drift(noPkg).items.some((i) => i.kind === 'unmappable' && i.key === 'allowedVersions@helm'));
});

test('rules drift: unknown options and matchers the mapping can\'t express are unmappable', () => {
  const cases = [
    [{ matchPackageNames: ['postgres'], rangeStrategy: 'pin' }, 'rangeStrategy@postgres'],
    [{ matchPackageNames: ['/^postgres/'], dependencyDashboardApproval: true }, 'matchPackageNames@/^postgres/'],
    [{ matchPackageNames: ['grafana/*'], dependencyDashboardApproval: true }, 'matchPackageNames@grafana/*'],
    [{ matchDepNames: ['x'], dependencyDashboardApproval: true }, 'matchDepNames@*'],
    [{ matchPackageNames: ['caddy'], matchUpdateTypes: ['lockFileMaintenance'], dependencyDashboardApproval: true }, 'matchUpdateTypes@caddy'],
    [{ matchPackageNames: ['caddy'], dependencyDashboardApproval: false }, 'dependencyDashboardApproval@caddy'],
    [{ matchPackageNames: ['caddy'], matchUpdateTypes: ['minor'], separateMultipleMinor: true }, 'separateMultipleMinor@caddy'],
    [{ matchPackageNames: ['caddy'], groupName: 'All Caddy' }, 'groupName@caddy'],
  ];
  for (const [rule, key] of cases) {
    const r = drift(withRules((rs) => rs.push(rule)));
    assert.ok(r.items.some((i) => i.kind === 'unmappable' && i.key === key), `${key}: ${JSON.stringify(r.items)}`);
  }
  // A new top-level option is unmappable until drift_ignore names it.
  const top = withRules((rs, d) => { d.ignoreDeps = ['x']; });
  assert.deepEqual(drift(top).items, [{ section: 'top-level', kind: 'unmappable', key: 'ignoreDeps' }]);
  // A non-object renovate.json, or packageRules that isn't a list, can't be compared at all.
  assert.throws(() => rules.deriveRenovateRules('[]'));
  assert.throws(() => rules.deriveRenovateRules('{"packageRules": {}}'));
  assert.throws(() => rules.deriveRenovateRules('{'));
});

test('rules drift: what each option maps to', () => {
  const d = rules.deriveRenovateRules({
    packageRules: [
      { matchManagers: ['flux'], matchPackageNames: ['b', 'a'], matchUpdateTypes: ['major', 'minor'], dependencyDashboardApproval: true },
      { matchDatasources: ['helm', 'docker'], dependencyDashboardApproval: true },
      { matchPackageNames: ['a', 'b'], separateMultipleMinor: true, allowedVersions: '< v3' },
      { matchPackageNames: ['a'], groupName: 'ab' },
      { matchPackageNames: ['b'], groupName: 'ab' },
    ],
  });
  // matchManagers alone gives no datasource; one entry per package and datasource.
  assert.deepEqual(d.gated.map((g) => [g.package, g.datasource, g.update_types]), [
    ['b', null, ['minor', 'major']], ['a', null, ['minor', 'major']], [null, 'helm', []], [null, 'docker', []],
  ]);
  assert.deepEqual(d.caps.map((c) => [c.package, c.below]), [['a', '3'], ['b', '3']]);
  assert.deepEqual(d.one_minor_per_pr.map((e) => e.package), ['a', 'b']);
  assert.deepEqual(d.unmappable, []);
  // Groups from two rules with the same groupName are one group.
  const config = rules.loadConfig(CONFIG_TEXT);
  config.groups = [{ name: 'ab', branch: 'renovate/ab', packages: ['b', 'a'] }];
  const r = rules.compareRules(d, config);
  assert.ok(!r.items.some((i) => i.section === 'groups'), JSON.stringify(r.items));
});

test('rules drift: drift_ignore matches by matcher set, not position or description, and a stale entry is reported', () => {
  // Moving the ignored rule and rewording its description changes nothing.
  const moved = withRules((rs) => {
    const i = rs.findIndex((x) => (x.matchFileNames || []).includes('.archive/**'));
    const [r] = rs.splice(i, 1);
    r.description = 'reworded';
    rs.unshift(r);
  });
  assert.deepEqual(drift(moved), { drift: false, items: [], unused_ignores: [] });
  // Changing its matchers makes it a different rule: its options show, and the entry is stale.
  const changed = withRules((rs) => { rs.find((x) => (x.matchFileNames || []).includes('.archive/**')).matchFileNames = ['.old/**']; });
  const r = drift(changed);
  assert.deepEqual(r.items.map((i) => i.key), ['enabled@.old/**', 'matchFileNames@.old/**']);
  assert.deepEqual(r.unused_ignores, ['rule matchFileNames=.archive/**']);
  // keys ignores only the options it lists.
  const extra = withRules((rs) => { rs.find((x) => (x.matchPackageNames || []).includes('n8nio/n8n') && x.schedule).automerge = true; });
  assert.deepEqual(drift(extra).items, [{ section: 'packageRules', kind: 'unmappable', key: 'automerge@n8nio/n8n' }]);
  // An option the rule no longer has makes the entry stale too.
  const gone = withRules((rs) => { delete rs.find((x) => (x.matchPackageNames || []).includes('n8nio/n8n') && x.schedule).schedule; });
  assert.deepEqual(drift(gone).unused_ignores, ['rule matchDatasources=docker matchPackageNames=n8nio/n8n (schedule)']);
  // Ignoring a mapped option on a rule drops only that option's entry: the
  // system-upgrade-controller rule still derives its gate, and its group is
  // hidden only by the ignore.
  const d = rules.deriveRenovateRules(RENOVATE_TEXT);
  assert.ok(d.gated.some((g) => g.package === 'rancher/system-upgrade-controller'));
  assert.ok(d.groups.some((g) => g.name === 'system-upgrade-controller'));
  const noIgnore = Object.assign({}, CONFIG, { drift_ignore: CONFIG.drift_ignore.filter((ig) => !ig.keys.includes('groupName')) });
  assert.deepEqual(rules.compareRules(d, noIgnore).items.map((i) => [i.section, i.kind, i.key]),
    [['groups', 'missing-in-config', 'system-upgrade-controller{rancher/system-upgrade-controller}']]);
});

test('rules drift: order does not matter, in either file', () => {
  const shuffled = withRules((rs, d) => {
    rs.reverse();
    for (const r of rs) {
      for (const k of Object.keys(r)) if (Array.isArray(r[k])) r[k].reverse();
      const keys = Object.keys(r).reverse();
      const copy = {};
      for (const k of keys) copy[k] = r[k];
      for (const k of Object.keys(r)) delete r[k];
      Object.assign(r, copy);
    }
    const top = Object.keys(d).reverse();
    const c = {};
    for (const k of top) c[k] = d[k];
    for (const k of Object.keys(d)) delete d[k];
    Object.assign(d, c);
  });
  assert.deepEqual(drift(shuffled), drift(RENOVATE_TEXT));
  const config = rules.loadConfig(CONFIG_TEXT);
  for (const k of ['gated', 'caps', 'dashboard_caps', 'one_minor_per_pr', 'groups', 'drift_ignore']) config[k] = config[k].slice().reverse();
  config.gated = config.gated.map((g) => Object.assign({}, g, { update_types: g.update_types.slice().reverse() }));
  config.groups = config.groups.map((g) => Object.assign({}, g, { packages: g.packages.slice().reverse() }));
  assert.deepEqual(drift(RENOVATE_TEXT, config), { drift: false, items: [], unused_ignores: [] });
  // The item list itself is sorted, so the comment's first three are stable.
  const two = withRules((rs) => {
    rs.push({ matchPackageNames: ['zz'], dependencyDashboardApproval: true });
    rs.push({ matchPackageNames: ['aa'], dependencyDashboardApproval: true });
  });
  assert.deepEqual(drift(two).items.map((i) => i.key), ['aa@*:*', 'zz@*:*']);
});

test('rules drift: drift_ignore entries must say what they match and why', () => {
  const bad = [
    ['drift_ignore:\n  - reason: "x"\n', /exactly one of rule or top_level/],
    ['drift_ignore:\n  - rule: "matchPackageNames=a"\n    top_level: extends\n    reason: "x"\n', /exactly one of rule or top_level/],
    ['drift_ignore:\n  - rule: "matchPackageNames=a"\n', /one-line reason/],
    ['drift_ignore:\n  - top_level: extends\n    keys: [a]\n    reason: "x"\n', /keys go with rule only/],
    ['drift_ignore:\n  - rule: "matchPackageNames=a"\n    keys: ["a-b"]\n    reason: "x"\n', /option names/],
    ['drift_ignore:\n  - rule: "matchPackageNames=a"\n    why: "x"\n', /unknown key/],
  ];
  const base = CONFIG_TEXT.replace(/\ndrift_ignore:\n(?:  .*\n)+/, '\n');
  assert.ok(!/drift_ignore/.test(base.replace(/^#.*$/gm, '')));
  assert.deepEqual(rules.loadConfig(base).drift_ignore, []);
  for (const [block, re] of bad) assert.throws(() => rules.loadConfig(`${base}\n${block}`), re);
});

test('rules drift: the comment line is a fixed template, three items at most', () => {
  assert.equal(rules.rulesDriftLine(null), null);
  assert.equal(rules.rulesDriftLine({ state: 'done', items: [] }), 'Rules drift: none');
  const items = [
    { section: 'gated', kind: 'missing-in-config', key: 'aa@docker:major' },
    { section: 'caps', kind: 'missing-in-renovate', key: 'traefik<24.0.0' },
    { section: 'packageRules', kind: 'unmappable', key: 'enabled@**/gotk-components.yaml' },
    { section: 'groups', kind: 'missing-in-config', key: 'x{a,b}' },
  ];
  assert.equal(rules.rulesDriftLine({ state: 'done', items: items.slice(0, 1) }), 'Rules drift: 1 item(s) — `gated aa@docker:major`');
  assert.equal(rules.rulesDriftLine({ state: 'done', items }),
    'Rules drift: 4 item(s) — `gated aa@docker:major`, `caps traefik<24.0.0`, `packageRules enabled@**/gotk-components.yaml`…');
  // Anything that doesn't fit the key pattern is never shown.
  assert.equal(rules.rulesDriftLine({ state: 'done', items: [{ section: 'packageRules', kind: 'unmappable', key: 'x` <img src=y>@*' }] }), 'Rules drift: 1 item(s) — other item');
  assert.equal(rules.rulesDriftLine({ state: 'not_run', reason: 'config-invalid' }), 'Rules drift: not checked — config.yaml does not load at this commit');
  assert.equal(rules.rulesDriftLine({ state: 'not_run', reason: 'whatever' }), 'Rules drift: not checked — renovate.json or config.yaml could not be read at this commit');
});

test('rules drift at a PR head: only for a PR that changes either file, read at its head commit', async () => {
  const REPO = 'dazzathewiz/fluxcd';
  const SHA = 'a'.repeat(40);
  const raw = (p) => `https://raw.githubusercontent.com/${REPO}/${SHA}/${p}`;
  const added = JSON.stringify(withRules((rs) => rs.push({ matchPackageNames: ['grafana/grafana'], dependencyDashboardApproval: true })));
  const urls = [];
  const stub = stubHttp({
    [raw('renovate.json')]: { statusCode: 200, headers: {}, body: added },
    [raw('apps/tools/n8n/triage/config.yaml')]: { statusCode: 200, headers: {}, body: CONFIG_TEXT },
  });
  const http = (o) => { urls.push(o.url); return stub(o); };
  assert.equal(await rules.rulesDriftForPr(http, REPO, SHA, [{ filename: 'apps/x.yaml' }], rules.newCaches()), null);
  assert.deepEqual(urls, [], 'any other PR reads nothing');
  const r = await rules.rulesDriftForPr(http, REPO, SHA, [{ filename: 'renovate.json' }], rules.newCaches());
  assert.deepEqual(r, { state: 'done', drift: true, items: [{ section: 'gated', kind: 'missing-in-config', key: 'grafana/grafana@*:*' }] });
  assert.deepEqual(urls, [raw('renovate.json'), raw('apps/tools/n8n/triage/config.yaml')]);
  // A rename into either path counts; a file that can't be read is not_run.
  const missing = stubHttp({});
  assert.deepEqual(await rules.rulesDriftForPr(missing, REPO, SHA, [{ filename: 'x', previous_filename: 'apps/tools/n8n/triage/config.yaml' }], rules.newCaches()), { state: 'not_run', reason: 'fetch-failed' });
  const badCfg = stubHttp({ [raw('renovate.json')]: { statusCode: 200, headers: {}, body: RENOVATE_TEXT }, [raw('apps/tools/n8n/triage/config.yaml')]: { statusCode: 200, headers: {}, body: 'write_mode: "nope"\n' } });
  assert.deepEqual(await rules.rulesDriftForPr(badCfg, REPO, SHA, [{ filename: 'renovate.json' }], rules.newCaches()), { state: 'not_run', reason: 'config-invalid' });
  const badJson = stubHttp({ [raw('renovate.json')]: { statusCode: 200, headers: {}, body: '{' }, [raw('apps/tools/n8n/triage/config.yaml')]: { statusCode: 200, headers: {}, body: CONFIG_TEXT } });
  assert.deepEqual(await rules.rulesDriftForPr(badJson, REPO, SHA, [{ filename: 'renovate.json' }], rules.newCaches()), { state: 'not_run', reason: 'renovate-invalid' });
  // Only those two paths, at a full commit SHA.
  assert.equal(rules.rulesFileUrl(REPO, SHA, '../renovate.json'), null);
  assert.equal(rules.rulesFileUrl(REPO, 'main', 'renovate.json'), null);
});

test('rules drift live: one alert per drifting blob, none on a 304, one recovery, none on a failed read', () => {
  const now = '2026-11-28T00:00:00.000Z';
  const b64 = (t) => Buffer.from(t, 'utf8').toString('base64').replace(/(.{60})/g, '$1\n');
  const read = (sha, text, etag) => ({ statusCode: 200, headers: { etag }, body: { sha, encoding: 'base64', content: b64(text) } });
  const drifting = JSON.stringify(withRules((rs) => rs.push({ matchPackageNames: ['grafana/grafana'], dependencyDashboardApproval: true })));
  const S1 = '1'.repeat(40);
  const S2 = '2'.repeat(40);
  const S3 = '3'.repeat(40);
  // First check, clean: no alert (nothing to recover from).
  let p = rules.planRulesDrift(null, read(S1, RENOVATE_TEXT, '"e1"'), CONFIG, 'c1', now);
  assert.deepEqual(p.run, { sha: S1, drift: false, items: 0, keys: [], fresh: true });
  assert.equal(p.alert, null);
  assert.equal(p.detail.etag, '"e1"');
  // A new blob that drifts: one alert.
  p = rules.planRulesDrift(p.detail, read(S2, drifting, '"e2"'), CONFIG, 'c1', now);
  assert.deepEqual(p.alert, { source: 'rules-drift', drift: true, items: 1, keys: ['gated grafana/grafana@*:*'], sha: '2222222', checked: now });
  // Not recorded (Home Assistant didn't answer 2xx): the next run sends it again, from the 304.
  const unsent = rules.planRulesDrift(p.detail, { statusCode: 304, headers: {} }, CONFIG, 'c1', now);
  assert.equal(unsent.run.fresh, false);
  assert.deepEqual(unsent.alert, p.alert);
  // Recorded: same blob, no second alert.
  const sent = Object.assign({}, p.detail, { alerted: p.alerted_next });
  assert.equal(rules.planRulesDrift(sent, { statusCode: 304, headers: {} }, CONFIG, 'c1', now).alert, null);
  assert.equal(rules.planRulesDrift(sent, read(S2, drifting, '"e2"'), CONFIG, 'c1', now).alert, null);
  // A failed read: drift null, no ETag kept, no alert, and alerted survives.
  const failed = rules.planRulesDrift(sent, { statusCode: 502, headers: {}, body: {} }, CONFIG, 'c1', now);
  assert.deepEqual([failed.run.drift, failed.detail.etag, failed.alert, failed.detail.alerted], [null, null, null, sent.alerted]);
  assert.equal(rules.planRulesDrift(sent, null, CONFIG, 'c1', now).run.drift, null);
  // A blob that doesn't parse: null, never an alert.
  assert.deepEqual([rules.planRulesDrift(sent, read(S3, '{', '"e3"'), CONFIG, 'c1', now).run.drift, rules.planRulesDrift(sent, read(S3, '{', '"e3"'), CONFIG, 'c1', now).alert], [null, null]);
  // A 304 against a different loaded config can't be trusted: it counts as a failed read.
  assert.equal(rules.planRulesDrift(sent, { statusCode: 304, headers: {} }, CONFIG, 'c2', now).run.drift, null);
  // A later blob that is clean: one recovery, then quiet.
  const rec = rules.planRulesDrift(failed.detail, read(S3, RENOVATE_TEXT, '"e3"'), CONFIG, 'c1', now);
  assert.deepEqual(rec.alert, { source: 'rules-drift', drift: false, items: 0, keys: [], sha: '3333333', checked: now });
  const after = Object.assign({}, rec.detail, { alerted: rec.alerted_next });
  assert.equal(rules.planRulesDrift(after, { statusCode: 304, headers: {} }, CONFIG, 'c1', now).alert, null);
  // Keys stop at five.
  const many = JSON.stringify(withRules((rs) => { for (let i = 0; i < 7; i++) rs.push({ matchPackageNames: [`p${i}`], dependencyDashboardApproval: true }); }));
  const m = rules.planRulesDrift(null, read(S1, many, '"e"'), CONFIG, 'c1', now);
  assert.deepEqual([m.alert.items, m.alert.keys.length], [7, 5]);
});

// ------------------------------------------------- pr-triage/automerge-eligible

const AM_OWNER = 'repo-owner';
const AM_APP = 'dtw-pr-triage[bot]';
const AM_RS = 'r111111111111.c111111111111';
const AM_SHA = 'a'.repeat(40);
// When n8n first recorded the head SHA, and later times.
const T0 = '2026-11-20T00:00:00Z';
const after = (min) => new Date(Date.parse(T0) + min * 60000).toISOString();
const hunk = (name, oldLine, newLine) => `@@ -20,7 +20,7 @@ spec:\n     spec:\n       containers:\n       - name: ${name}\n-${oldLine}\n+${newLine}\n         env:\n`;
// grafana-style: a container image tag under apps/.
const GRAFANA = { filename: 'apps/monitoring/grafana/app/deployment.yaml', patch: hunk('grafana', '        image: grafana/grafana:13.3.1', '        image: grafana/grafana:13.3.2') };
// tautulli-style: a digest-only image under apps/.
const TAUTULLI = { filename: 'apps/media/tautulli/deployment.yaml', patch: hunk('tautulli', `        image: linuxserver/tautulli@sha256:${'5'.repeat(64)}`, `        image: linuxserver/tautulli@sha256:${'f'.repeat(64)}`) };
const chartHunk = (chart, from, to) => `@@ -9,7 +9,7 @@ spec:\n   chart:\n     spec:\n       chart: ${chart}\n-      version: ${from}\n+      version: ${to}\n       sourceRef:\n`;
// A chart patch under apps/, and the tailscale-operator chart under infrastructure/.
const APPS_CHART = { filename: 'apps/infrastructure/portainer/app/helmrelease.yaml', patch: chartHunk('portainer', '2.33.1', '2.33.2') };
const TAILSCALE = { filename: 'infrastructure/tailscale/helmrelease.yaml', status: 'modified', patch: chartHunk('tailscale-operator', '1.90.1', '1.90.2') };

function amPr(files, o) {
  const opts = o || {};
  const facts = rules.automergeFacts({ user: { login: opts.author || 'renovate[bot]' }, body: '', changed_files: opts.changed_files === undefined ? files.length : opts.changed_files }, files, CONFIG);
  return {
    pr: Object.assign(facts, { head_sha: AM_SHA, labels: opts.labels || ['triage:low-risk'], since: null, head_recorded_at: T0, now: after(60) }),
    triage: Object.assign({
      verdict: 'low-risk', ruleset: AM_RS, current_ruleset: AM_RS,
      published_verdict: 'low-risk', published_label: 'triage:low-risk', changes: facts.changes,
    }, opts.triage || {}),
  };
}
const labeled = (name, actor, at, id) => ({ id: id || 1, event: 'labeled', label: { name }, actor: { login: actor }, created_at: at });
const am = (files, o, events) => {
  const x = amPr(files, o);
  return rules.automergeStatus(x.pr, x.triage, events || [labeled('triage:low-risk', AM_APP, after(1))], CONFIG, AM_OWNER);
};
const reason = (r) => r && `${r.state}:${r.reason}`;

test('automerge class path: a low-risk container image update under apps/ is eligible', () => {
  const g = am([GRAFANA]);
  assert.deepEqual([g.state, g.path, g.description], ['success', 'class', rules.AUTOMERGE_DESCRIPTIONS.class]);
  assert.equal(reason(am([TAUTULLI])), 'success:class', 'a digest-only update');
  assert.deepEqual(rules.automergeFacts({ user: { login: 'renovate[bot]' }, body: '', changed_files: 1 }, [TAUTULLI], CONFIG).changes,
    [{ kind: 'image', update: 'digest', package: 'linuxserver/tautulli', datasource: 'docker', versionOnly: true }]);
});

test('automerge class path: each condition fails on its own', () => {
  assert.equal(reason(am([APPS_CHART])), 'failure:kind', 'a low-risk chart patch under apps/');
  assert.equal(reason(am([TAILSCALE])), 'failure:package-change', 'tailscale-operator in infrastructure/ with no Renovate table: the package path\'s reason');
  assert.equal(reason(am([GRAFANA], { triage: { verdict: 'review' } })), 'failure:verdict');
  assert.equal(reason(am([GRAFANA], { triage: { ruleset: 'rold.cold' } })), 'failure:ruleset');
  assert.equal(reason(am([GRAFANA], { triage: { published_verdict: null, published_label: null } })), 'failure:not-published', 'not yet published on this SHA');
  assert.equal(reason(am([GRAFANA], { labels: [] })), 'failure:not-published', 'label gone');
  // A person applies triage:low-risk: an override, so not the App's verdict.
  assert.equal(reason(am([GRAFANA], {}, [labeled('triage:low-risk', 'a-person', after(1))])), 'failure:override');
  assert.equal(reason(am([GRAFANA], { author: 'a-person' })), 'failure:author');
  assert.equal(reason(am([GRAFANA], { changed_files: 2 })), 'failure:files-incomplete');
  const major = { filename: GRAFANA.filename, patch: hunk('grafana', '        image: grafana/grafana:13.3.1', '        image: grafana/grafana:14.0.0') };
  assert.equal(reason(am([major])), 'failure:update');
  assert.equal(reason(am([GRAFANA], { labels: ['triage:low-risk', 'no-automerge'] })), 'failure:no-automerge');
  assert.equal(rules.automergeStatus(amPr([GRAFANA]).pr, null, [], CONFIG, AM_OWNER), null, 'untriaged: post nothing');
});

test('automerge approval path: an owner merge label after the head SHA was recorded', () => {
  const review = { triage: { verdict: 'review', published_verdict: 'review', published_label: 'triage:review' } };
  const ok = am([APPS_CHART], Object.assign({ labels: ['triage:review', 'merge'] }, review), [labeled('merge', AM_OWNER, after(5))]);
  assert.deepEqual([ok.state, ok.path, ok.description], ['success', 'approval', rules.AUTOMERGE_DESCRIPTIONS.approval]);
  const watched = am([GRAFANA], Object.assign({ labels: ['triage:review', 'merge-watched'] }, review), [labeled('merge-watched', AM_OWNER, after(5))]);
  assert.equal(reason(watched), 'success:approval');
  // Before the head SHA was recorded: the approval was for an earlier commit.
  assert.equal(reason(am([APPS_CHART], Object.assign({ labels: ['merge'] }, review), [labeled('merge', AM_OWNER, after(-5))])), 'failure:approval-early');
  // A force push after the approval moves the floor.
  const pushed = [labeled('merge', AM_OWNER, after(5)), { id: 2, event: 'head_ref_force_pushed', actor: { login: 'renovate[bot]' }, created_at: after(10) }];
  assert.equal(reason(am([APPS_CHART], Object.assign({ labels: ['merge'] }, review), pushed)), 'failure:approval-early');
  // A non-owner, the bot account included.
  assert.equal(reason(am([APPS_CHART], Object.assign({ labels: ['merge'] }, review), [labeled('merge', 'a-bot-account', after(5))])), 'failure:approval-actor');
  // The last labeled event decides: an owner label later re-applied by someone else is not an approval.
  assert.equal(reason(am([APPS_CHART], Object.assign({ labels: ['merge'] }, review), [labeled('merge', AM_OWNER, after(5), 1), labeled('merge', 'a-person', after(6), 2)])), 'failure:approval-actor');
  assert.equal(reason(am([TAILSCALE], Object.assign({ labels: ['merge'] }, review), [labeled('merge', AM_OWNER, after(5))])), 'failure:approval-paths', 'an infrastructure/ file');
  assert.equal(reason(am([APPS_CHART], { labels: ['merge'], triage: { verdict: 'blocked' } }, [labeled('merge', AM_OWNER, after(5))])), 'failure:blocked');
  assert.equal(reason(am([APPS_CHART], Object.assign({ labels: ['merge', 'no-automerge'] }, review), [labeled('merge', AM_OWNER, after(5))])), 'failure:no-automerge');
  // No owner known: no approval.
  const x = amPr([APPS_CHART], Object.assign({ labels: ['merge'] }, review));
  assert.equal(reason(rules.automergeStatus(x.pr, x.triage, [labeled('merge', AM_OWNER, after(5))], CONFIG, null)), 'failure:approval-actor');
  // Not yet recorded (first triage this run): the floor is now.
  const y = amPr([APPS_CHART], Object.assign({ labels: ['merge'] }, review));
  y.pr.head_recorded_at = null;
  assert.equal(reason(rules.automergeStatus(y.pr, y.triage, [labeled('merge', AM_OWNER, after(5))], CONFIG, AM_OWNER)), 'failure:approval-early');
});

// The package path: tailscale-operator's chart, the one automerge_packages entry.
const tsBody = (update, from, to) => `| Package | Type | Update | Change |\n|---|---|---|---|\n| [tailscale-operator](https://example.invalid/tailscale) | HelmChart | ${update} | \`${from}\` → \`${to}\` |\n`;
const TS_PATH = 'infrastructure/tailscale/helmrelease.yaml';
const tsFile = (from, to, extra) => Object.assign({ filename: TS_PATH, status: 'modified', patch: chartHunk('tailscale-operator', from, to) }, extra || {});
const R11_DEEP = { mode: 'on', state: 'done', level: 'deep-review', findings: [], reasons: [], results: [] };
function pkgStatus(files, o) {
  const opts = o || {};
  const body = opts.body === undefined ? tsBody('minor', '1.104.7', '1.106.3') : opts.body;
  const facts = rules.automergeFacts({ user: { login: opts.author || 'renovate[bot]' }, body, changed_files: files.length }, files, CONFIG);
  const pr = Object.assign(facts, { head_sha: AM_SHA, labels: opts.labels || ['triage:deep-review'], draft: !!opts.draft, since: null, head_recorded_at: T0, now: after(60) });
  const triage = Object.assign({
    verdict: 'deep-review', ruleset: AM_RS, current_ruleset: AM_RS, published_verdict: 'deep-review', published_label: 'triage:deep-review',
    changes: facts.changes, r11: R11_DEEP,
  }, opts.triage || {});
  return rules.automergeStatus(pr, triage, opts.events || [], CONFIG, AM_OWNER);
}
const MINOR = [tsFile('1.104.7', '1.106.3')];

test('automerge package path: a tailscale-operator minor or patch with R11 finished is eligible, whatever R11 found', () => {
  const ok = pkgStatus(MINOR);
  assert.deepEqual([ok.state, ok.path, ok.description], ['success', 'package', 'eligible: allowed package update']);
  assert.equal(reason(pkgStatus([tsFile('1.106.3', '1.106.4')], { body: tsBody('patch', '1.106.3', '1.106.4') })), 'success:package', 'patch');
  assert.equal(reason(pkgStatus(MINOR, { triage: { r11: Object.assign({}, R11_DEEP, { level: 'clean' }), verdict: 'low-risk' } })), 'success:package', 'R11 clean');
  assert.equal(reason(pkgStatus(MINOR, { triage: { r11: { mode: 'on', state: 'not_run', level: null, reasons: ['pull-failed'] } } })), 'success:package', 'render failed counts as finished');
  assert.equal(reason(pkgStatus(MINOR, { triage: { verdict: 'review' } })), 'success:package', 'review');
});

test('automerge package path: no status until R11 has finished for the head SHA', () => {
  assert.equal(pkgStatus(MINOR, { triage: { r11: { mode: 'on', state: 'pending', level: null } } }), null, 'R11 pending');
  assert.equal(pkgStatus(MINOR, { triage: { r11: { mode: 'on', state: 'none', level: null } } }), null, 'no R11 result at all');
  assert.equal(pkgStatus(MINOR, { triage: { r11: null } }), null, 'R11 not read');
});

test('automerge package path: each failing shape is failure', () => {
  assert.equal(reason(pkgStatus([tsFile('1.106.3', '2.0.0')], { body: tsBody('major', '1.106.3', '2.0.0') })), 'failure:package-update', 'major');
  // The table says minor but the entry allows it: a major in the diff still fails.
  assert.equal(reason(pkgStatus([tsFile('1.106.3', '2.0.0')], { body: tsBody('minor', '1.106.3', '2.0.0') })), 'failure:package-change', 'diff and table disagree');
  const extra = { filename: 'infrastructure/tailscale/kustomization.yaml', status: 'modified', patch: '@@ -1,3 +1,3 @@\n resources:\n-  - a.yaml\n+  - b.yaml\n' };
  assert.equal(reason(pkgStatus(MINOR.concat(extra))), 'failure:package-files', 'an extra file');
  assert.equal(reason(pkgStatus([tsFile('1.104.7', '1.106.3', { status: 'renamed', previous_filename: 'infrastructure/old/helmrelease.yaml' })])), 'failure:package-files', 'a rename from elsewhere');
  const wide = { filename: TS_PATH, status: 'modified', patch: '@@ -9,8 +9,8 @@ spec:\n   chart:\n     spec:\n       chart: tailscale-operator\n-      version: 1.104.7\n+      version: 1.106.3\n       sourceRef:\n@@ -40,3 +40,3 @@\n-      logging: info\n+      logging: debug\n' };
  assert.equal(reason(pkgStatus([wide])), 'failure:package-change', 'a second changed line');
  // A different chart in the same directory: not a package-path PR at all.
  const other = { filename: 'infrastructure/tailscale/other.yaml', status: 'modified', patch: chartHunk('other-chart', '1.0.0', '1.1.0') };
  const o = pkgStatus([other], { body: tsBody('minor', '1.0.0', '1.1.0').replace('[tailscale-operator]', '[other-chart]') });
  assert.equal(o.state, 'failure');
  assert.notEqual(o.path, 'package');
  assert.equal(reason(pkgStatus(MINOR, { labels: ['triage:deep-review', 'no-automerge'] })), 'failure:no-automerge');
  assert.equal(reason(pkgStatus(MINOR, { author: 'a-person' })), 'failure:author', 'not Renovate');
  assert.equal(reason(pkgStatus(MINOR, { triage: { verdict: 'blocked' } })), 'failure:blocked');
  assert.equal(reason(pkgStatus(MINOR, { draft: true })), 'failure:draft');
  assert.equal(reason(pkgStatus(MINOR, { triage: { ruleset: 'rold.cold' } })), 'failure:ruleset');
  // An owner's merge label doesn't open infrastructure/ through the approval path.
  assert.equal(reason(pkgStatus([tsFile('1.106.3', '2.0.0')], { body: tsBody('major', '1.106.3', '2.0.0'), labels: ['merge'], events: [labeled('merge', AM_OWNER, after(5))] })), 'failure:approval-paths');
});

test('automerge package path: planPublish passes the head SHA\'s R11 summary and the draft flag', () => {
  const facts = rules.automergeFacts({ user: { login: 'renovate[bot]' }, body: tsBody('minor', '1.104.7', '1.106.3'), changed_files: 1 }, MINOR, CONFIG);
  const prState = { repo: 'owner/fluxcd', number: 318, head_sha: AM_SHA, state: 'open', draft: false, labels: ['triage:deep-review'], repo_labels: ['triage:deep-review'], since: null, comments: { stored_id: null, stored: null, list: [{ statusCode: 200, headers: {}, body: [] }] } };
  const verdict = { verdict: 'deep-review', reasons: ['R11 rendered chart: deep-review'], ruleset: AM_RS };
  const publication = { verdict: 'deep-review', label: 'triage:deep-review', ruleset: AM_RS, status_state: 'failure' };
  const ctx = (r11) => ({
    config: CONFIG, healthy: true, patterns: ['zz-no-match-zz'], app_id: '1', installation_id: '2', r11,
    automerge: { facts, owner: AM_OWNER, current_ruleset: AM_RS, head_recorded_at: T0, now: after(60) },
  });
  const events = [{ statusCode: 200, headers: {}, body: [] }];
  const done = rules.planPublish(prState, verdict, publication, events, rules.appLoginOf(CONFIG), ctx(R11_DEEP));
  assert.deepEqual(done.automerge, { state: 'success', context: CONFIG.automerge_context, description: 'eligible: allowed package update' });
  const pending = rules.planPublish(prState, verdict, publication, events, rules.appLoginOf(CONFIG), ctx({ mode: 'on', state: 'pending', level: null, findings: [], reasons: [], results: [] }));
  assert.equal(pending.automerge, null);
  assert.ok(!pending.actions.some((a) => a.type === 'set_automerge_status'));
});

test('config: automerge_packages loads as written and rejects bad entries', () => {
  assert.deepEqual(CONFIG.automerge_packages, [{ package: 'tailscale-operator', datasource: 'helm', update_types: ['minor', 'patch'], files: [TS_PATH] }]);
  const block = 'update_types: [minor, patch]\n    files: [infrastructure/tailscale/helmrelease.yaml]';
  assert.equal(CONFIG_TEXT.split(block).length, 2, 'the block is in config.yaml once');
  const bad = (to) => assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace(block, to)), /config: automerge_packages\[0\]/, to);
  bad('update_types: [minor, major]\n    files: [infrastructure/tailscale/helmrelease.yaml]');
  bad('update_types: [pin]\n    files: [infrastructure/tailscale/helmrelease.yaml]');
  bad('update_types: []\n    files: [infrastructure/tailscale/helmrelease.yaml]');
  bad('update_types: [minor, patch]\n    files: []');
  bad('update_types: [minor, patch]\n    files: [/infrastructure/tailscale/helmrelease.yaml]');
  bad('update_types: [minor, patch]\n    files: [infrastructure/../clusters/home/tailscale.yaml]');
  bad('update_types: [minor, patch]\n    files: [infrastructure/tailscale/]');
  bad('update_types: [minor, patch]\n    files: [infrastructure/tailscale/helmrelease.yaml]\n    paths: [apps/]');
  assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace('  - package: tailscale-operator\n    datasource: helm\n    update_types: [minor, patch]\n    files:', '  - package: no-such-chart\n    datasource: helm\n    update_types: [minor, patch]\n    files:')), /helm_index/);
});

test('config drift: every automerge_packages file exists and holds that HelmRelease chart', () => {
  for (const e of CONFIG.automerge_packages) {
    for (const f of e.files) {
      const text = fs.readFileSync(path.join(HERE, '..', '..', '..', '..', f), 'utf8');
      assert.ok(rules.manifestDocs(text).some((d) => d.kind === 'HelmRelease' && d.chart === e.package), `${f} holds HelmRelease chart ${e.package}`);
    }
  }
});

test('automerge descriptions are fixed, short and name nothing', () => {
  for (const d of Object.values(rules.AUTOMERGE_DESCRIPTIONS)) {
    assert.ok(d.length <= 140, d);
    assert.match(d, /^(?:eligible|not eligible): [A-Za-z0-9 ,/-]+$/, d);
  }
});

test('config: automerge keys are validated, and no-automerge is never an App label', () => {
  assert.equal(CONFIG.automerge_context, 'pr-triage/automerge-eligible');
  assert.deepEqual(CONFIG.automerge_paths, ['apps/']);
  assert.deepEqual(CONFIG.approval_excluded_paths, ['infrastructure/', 'clusters/', 'cluster-config/', 'global/', 'orchestration/']);
  assert.ok(!rules.managedLabels(CONFIG).includes(CONFIG.no_automerge_label));
  const bad = (from, to) => assert.throws(() => rules.loadConfig(CONFIG_TEXT.replace(from, to)), /config:/);
  bad('automerge_context: "pr-triage/automerge-eligible"', 'automerge_context: "pr-triage/verdict"');
  bad('automerge_context: "pr-triage/automerge-eligible"', 'automerge_context: "Bad Context"');
  bad('automerge_paths: [apps/]', 'automerge_paths: [apps]');
  bad('automerge_paths: [apps/]', 'automerge_paths: []');
  bad('no_automerge_label: "no-automerge"', 'no_automerge_label: "merge"');
  bad('no_automerge_label: "no-automerge"', 'no_automerge_label: "triage:low-risk"');
});

// ------------------------------------------------------------ the revert path

{
  const RCONFIG = rules.loadConfig(fs.readFileSync(path.join(__dirname, 'config.yaml'), 'utf8'));
  const MERGER = 'dtw-pr-merger[bot]';
  const MSHA = '3'.repeat(40);
  const FILES = [
    { filename: 'apps/tools/drill/deploy.yaml', status: 'added', patch: '@@ -0,0 +1,3 @@\n+kind: Deployment\n+metadata:\n+  name: drill' },
    { filename: 'apps/tools/kustomization.yaml', status: 'modified', patch: '@@ -10,4 +10,5 @@\n - n8n\n - inventory\n-- old\n+- new\n+- drill/deploy.yaml\n \\ No newline at end of file' },
    { filename: 'apps/tools/drill/b.yaml', previous_filename: 'apps/tools/drill/a.yaml', status: 'renamed' },
  ];
  const INVERSE = [
    { filename: 'apps/tools/drill/deploy.yaml', status: 'removed', patch: '@@ -1,3 +0,0 @@\n-kind: Deployment\n-metadata:\n-  name: drill' },
    { filename: 'apps/tools/kustomization.yaml', status: 'modified', patch: '@@ -10,5 +10,4 @@\n - n8n\n - inventory\n-- new\n-- drill/deploy.yaml\n+- old\n \\ No newline at end of file' },
    { filename: 'apps/tools/drill/a.yaml', previous_filename: 'apps/tools/drill/b.yaml', status: 'renamed' },
  ];
  const input = (over) => Object.assign({
    pr: { author: MERGER, body: `Reverts it.\n\nrollback: revert\n${rules.revertMarker(293, MSHA)}`, labels: [], files: INVERSE, files_complete: true },
    merged: { number: 293, merge_commit_sha: MSHA, merged_by: MERGER, body: 'drill', files: FILES, files_complete: true },
    merges: [],
    watches: [{ pr: 293, merge_sha: MSHA, status: 'failed', resolved_at: null, action: 'revert' }],
  }, over || {});
  const reason = (i) => rules.revertPathCheck(i, RCONFIG).reason || null;
  const withPr = (p) => input({ pr: Object.assign({}, input().pr, p) });

  test('revert path: an exact inverse of a failed merger merge is success', () => {
    assert.deepEqual(rules.revertPathCheck(input(), RCONFIG), { ok: true, marker: { pr: 293, merge_sha: MSHA } });
    const st = rules.revertStatus(input(), RCONFIG);
    assert.deepEqual([st.state, st.path, st.description], ['success', 'revert', 'eligible: exact revert of a failed merger merge']);
    // The merges row alone is enough, with merged_by anyone (P9c recorded it).
    assert.equal(reason(input({ merges: [{ pr: 293, merge_sha: MSHA, path: 'test' }], merged: Object.assign({}, input().merged, { merged_by: 'x' }) })), null);
  });

  test('revert path: one extra file or one changed line is not an inverse', () => {
    assert.equal(reason(withPr({ files: INVERSE.concat([{ filename: 'apps/tools/x.yaml', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }]) })), 'revert-diff');
    const changed = INVERSE.map((f) => (f.status === 'removed' ? Object.assign({}, f, { patch: f.patch.replace('name: drill', 'name: other') }) : f));
    assert.equal(reason(withPr({ files: changed })), 'revert-diff');
    // Moved hunk, swapped status, missing patch, a rename the wrong way round.
    assert.equal(reason(withPr({ files: [Object.assign({}, INVERSE[0], { patch: INVERSE[0].patch.replace('@@ -1,3', '@@ -2,3') }), INVERSE[1], INVERSE[2]] })), 'revert-diff');
    assert.equal(reason(withPr({ files: [Object.assign({}, INVERSE[0], { status: 'modified' }), INVERSE[1], INVERSE[2]] })), 'revert-diff');
    assert.equal(reason(withPr({ files: [Object.assign({}, INVERSE[0], { patch: undefined }), INVERSE[1], INVERSE[2]] })), 'revert-diff');
    assert.equal(reason(withPr({ files: [INVERSE[0], INVERSE[1], FILES[2]] })), 'revert-diff');
    // The same lines merely re-ordered inside a change run.
    const reordered = Object.assign({}, INVERSE[1], { patch: INVERSE[1].patch.replace('-- new\n-- drill/deploy.yaml', '-- drill/deploy.yaml\n-- new') });
    assert.equal(reason(withPr({ files: [INVERSE[0], reordered, INVERSE[2]] })), 'revert-diff');
    assert.equal(reason(withPr({ files_complete: false })), 'files-incomplete');
  });

  test('revert path: the wrong author, no marker, two markers, or no-automerge', () => {
    assert.equal(reason(withPr({ author: 'someone' })), 'revert-author');
    assert.equal(reason(withPr({ author: 'dtw-pr-triage[bot]' })), 'revert-author');
    assert.equal(reason(withPr({ body: 'rollback: revert' })), 'revert-marker');
    assert.equal(reason(withPr({ body: `${rules.revertMarker(293, MSHA)}\n${rules.revertMarker(294, MSHA)}` })), 'revert-marker');
    assert.equal(reason(withPr({ labels: ['no-automerge'] })), 'no-automerge');
    assert.equal(rules.isRevertPr({ user: { login: MERGER }, body: rules.revertMarker(1, MSHA) }, RCONFIG), true);
    assert.equal(rules.isRevertPr({ user: { login: 'someone' }, body: rules.revertMarker(1, MSHA) }, RCONFIG), false);
  });

  test('revert path: a forged marker naming a human-merged PR, or a revert of a revert, fails', () => {
    const human = input({ merged: Object.assign({}, input().merged, { merged_by: 'repo-owner' }) });
    assert.equal(reason(human), 'revert-merge');
    // The marker names a different merge than the one read.
    assert.equal(reason(input({ merged: Object.assign({}, input().merged, { merge_commit_sha: '4'.repeat(40) }) })), 'revert-merge');
    assert.equal(reason(input({ merged: Object.assign({}, input().merged, { body: rules.revertMarker(290, '5'.repeat(40)) }) })), 'revert-of-revert');
    assert.equal(reason(input({ merges: [{ pr: 293, merge_sha: MSHA, path: 'revert' }] })), 'revert-of-revert');
    // Recorded as the merger's, but the PR itself could not be read.
    assert.equal(reason(input({ merges: [{ pr: 293, merge_sha: MSHA, path: 'test' }], merged: null })), 'files-incomplete');
  });

  test('revert path: only while the watch is failed or timed out, unresolved, with action revert', () => {
    const w = (x) => input({ watches: [Object.assign({ pr: 293, merge_sha: MSHA, status: 'failed', resolved_at: null, action: 'revert' }, x)] });
    assert.equal(reason(w({ status: 'timeout' })), null);
    for (const x of [{ status: 'ok' }, { status: 'pending' }, { resolved_at: '2026-12-01T00:00:00Z' }, { action: 'fix-forward' }, { action: 'investigate' }, { action: null }]) {
      assert.equal(reason(w(x)), 'revert-watch', JSON.stringify(x));
    }
    assert.equal(reason(input({ watches: [] })), 'revert-watch');
  });

  test('revert path: revert PRs skip R1-R11 and get only the status from planPublish', () => {
    const list = { statusCode: 200, headers: {}, body: [
      { number: 9, draft: false, head: { sha: 'e'.repeat(40) }, created_at: '2026-12-01T00:00:00Z', user: { login: MERGER }, body: rules.revertMarker(293, MSHA) },
      { number: 8, draft: false, head: { sha: 'f'.repeat(40) }, created_at: '2026-12-01T00:00:00Z', user: { login: 'renovate[bot]' }, body: rules.revertMarker(293, MSHA) },
    ] };
    assert.deepEqual(rules.selectPRs([{ repo: 'o/r', response: list }], [], RCONFIG).selected.map((s) => s.number), [8]);
    const labels = Object.assign({}, RCONFIG, { write_mode: 'labels' });
    const ctx = { config: labels, healthy: true, patterns: ['/nothing-here/'], app_id: '1', installation_id: '2', revert: input() };
    const prState = { repo: 'o/r', number: 9, head_sha: 'e'.repeat(40), state: 'open', labels: [], comments: {} };
    const plan = rules.planPublish(prState, null, null, [], rules.appLoginOf(labels), ctx);
    assert.equal(plan.action, 'publish');
    assert.deepEqual(plan.actions, [{ type: 'set_automerge_status', sha: 'e'.repeat(40), state: 'success', context: 'pr-triage/automerge-eligible', description: 'eligible: exact revert of a failed merger merge' }]);
    assert.equal(plan.verdict, null);
    assert.equal(plan.revert, 'revert');
    const again = rules.planPublish(prState, null, { automerge_state: 'success', automerge_description: plan.automerge.description }, [], rules.appLoginOf(labels), ctx);
    assert.equal(again.outcome, 'up-to-date');
    const bad = rules.planPublish(prState, null, null, [], rules.appLoginOf(labels), Object.assign({}, ctx, { revert: withPr({ files: INVERSE.slice(1) }) }));
    assert.equal(bad.actions[0].state, 'failure');
    assert.equal(bad.actions[0].description, rules.AUTOMERGE_DESCRIPTIONS['revert-diff']);
    assert.equal(rules.planPublish(prState, null, null, [], rules.appLoginOf(labels), Object.assign({}, ctx, { healthy: false })).reason, 'unhealthy');
    // Descriptions are fixed and short.
    for (const k of Object.keys(rules.AUTOMERGE_DESCRIPTIONS)) assert.ok(rules.AUTOMERGE_DESCRIPTIONS[k].length <= 140, k);
  });
}
