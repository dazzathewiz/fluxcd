'use strict';
// PR triage rules R1-R11. Pure functions: no n8n APIs, no require().
// Network access is injected as `http(opts) -> {statusCode, headers, body}`.
// The triage-poll workflow's Triage Code node carries a verbatim copy of
// this file (check with sync-code-nodes.js). Edit here, then run
// `node sync-code-nodes.js --write`.

const RESULTS = ['pass', 'flag', 'fail', 'not_run'];
const VERDICTS = ['blocked', 'deep-review', 'review', 'low-risk', 'human'];
// off: plans are recorded, nothing is written. labels: the GitHub App writes them.
const WRITE_MODES = ['off', 'labels'];
const CHECK_IDS = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R11'];
const CONFIG_SOURCE = 'git:apps/tools/n8n/triage/config.yaml';

// ---------------------------------------------------------------- config

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseScalar(raw, lineNo) {
  const s = raw.trim();
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error(`config line ${lineNo}: unterminated string`);
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error(`config line ${lineNo}: unterminated string`);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) throw new Error(`config line ${lineNo}: unterminated list`);
    const inner = s.slice(1, -1).trim();
    if (inner === '') return [];
    return inner.split(',').map((part) => parseScalar(part, lineNo));
  }
  if (s.startsWith('{') || s.startsWith('>') || s.startsWith('|') || s.startsWith('&') || s.startsWith('*')) {
    throw new Error(`config line ${lineNo}: unsupported YAML syntax "${s}"`);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  return s;
}

const SEQ_ITEM = /^-(\s|$)/;
const MAP_ITEM = /^("[^"]*"|'[^']*'|[^\s"'#\[\]{},:][^:]*?):(\s+(.*))?$/;

const FOLDED = /:\s+>-$/;

// Parses the block-style YAML subset that config.yaml uses: maps, sequences,
// flow sequences of scalars, quoted and plain scalars, `>-` folded scalars,
// comments.
function parseConfigYaml(text) {
  const lines = [];
  const raw = String(text).split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const s = stripComment(raw[i]).replace(/\s+$/, '');
    if (s.trim() === '' || s.trim() === '---') continue;
    const lead = s.match(/^\s*/)[0];
    if (lead.includes('\t')) throw new Error(`config line ${i + 1}: tab indentation`);
    const line = { indent: lead.length, text: s.trim(), n: i + 1 };
    if (FOLDED.test(line.text)) {
      // The block is every following line indented deeper (or blank), read raw:
      // a # inside it is text, not a comment. Lines fold to spaces, blank lines
      // to newlines, and the final newline is stripped.
      const body = [];
      let j = i + 1;
      while (j < raw.length && (raw[j].trim() === '' || raw[j].match(/^\s*/)[0].length > lead.length)) {
        if (raw[j].match(/^\s*/)[0].includes('\t')) throw new Error(`config line ${j + 1}: tab indentation`);
        body.push(raw[j].trim());
        j++;
      }
      line.block = body.join('\n').trim().split(/\n{2,}/).map((p) => p.split('\n').join(' ')).join('\n');
      if (line.block === '') throw new Error(`config line ${i + 1}: empty folded scalar`);
      i = j - 1;
    }
    lines.push(line);
  }
  let pos = 0;

  function parseBlock() {
    if (pos >= lines.length) return null;
    return SEQ_ITEM.test(lines[pos].text) ? parseSeq(lines[pos].indent) : parseMap(lines[pos].indent);
  }

  function parseMap(indent) {
    const out = {};
    while (pos < lines.length && lines[pos].indent === indent && !SEQ_ITEM.test(lines[pos].text)) {
      const line = lines[pos];
      const m = line.text.match(MAP_ITEM);
      if (!m) throw new Error(`config line ${line.n}: expected "key: value"`);
      const key = parseScalar(m[1], line.n);
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error(`config line ${line.n}: duplicate key "${key}"`);
      const rest = m[3] === undefined ? '' : m[3];
      pos++;
      if (line.block !== undefined) {
        out[key] = line.block;
      } else if (rest !== '') {
        out[key] = parseScalar(rest, line.n);
      } else if (pos < lines.length && lines[pos].indent > indent) {
        out[key] = parseBlock();
      } else if (pos < lines.length && lines[pos].indent === indent && SEQ_ITEM.test(lines[pos].text)) {
        out[key] = parseSeq(indent);
      } else {
        out[key] = null;
      }
    }
    if (pos < lines.length && lines[pos].indent > indent) {
      throw new Error(`config line ${lines[pos].n}: unexpected indentation`);
    }
    return out;
  }

  function parseSeq(indent) {
    const out = [];
    while (pos < lines.length && lines[pos].indent === indent && SEQ_ITEM.test(lines[pos].text)) {
      const line = lines[pos];
      const rest = line.text.slice(1).trim();
      if (rest === '') {
        pos++;
        out.push(parseBlock());
      } else if (MAP_ITEM.test(rest) && !/^["'\[]/.test(rest)) {
        lines[pos] = Object.assign({}, line, { indent: indent + 2, text: rest });
        out.push(parseMap(indent + 2));
      } else {
        pos++;
        out.push(parseScalar(rest, line.n));
      }
    }
    return out;
  }

  const result = parseBlock();
  if (pos < lines.length) throw new Error(`config line ${lines[pos].n}: unexpected content`);
  return result || {};
}

function asList(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

const CONFIG_KEYS = [
  'write_mode', 'repos', 'per_run_cap', 'renovate_logins', 'cluster_version_url', 'negative_control_kube_version',
  'gated', 'caps', 'one_minor_per_pr', 'groups', 'removed', 'deep_review_packages', 'review_floor_packages',
  'path_class_overrides', 'dependants', 'release_note_keywords', 'low_risk_update_types', 'helm_index',
  'verdict_labels', 'outcome_labels', 'status_context', 'app_slug',
  'watch_write_mode', 'watch_timeout_min', 'watch_stale_min', 'watch_kustomizations', 'fix_forward_packages',
  'r11_mode', 'drift_ignore',
  'automerge_context', 'automerge_paths', 'approval_excluded_paths', 'no_automerge_label', 'automerge_packages',
  'merge_mode', 'merger_app_slug', 'drill_branch_prefix', 'drill_paths',
  'model_mode', 'model_merge_min_confidence', 'model_allowed', 'model_max_attempts', 'model_lease_min', 'model_claim_max',
  'model_diff_max', 'model_body_max', 'nonrenovate_verdict',
  'dashboard_mode', 'dashboard_issue_title', 'dashboard_min_age_days', 'dashboard_first_patch_grace_days', 'dashboard_caps', 'dashboard_links',
];
const UPDATE_TYPES = ['digest', 'pin', 'patch', 'minor', 'major'];
// clusters/ and gotk-components always go to deep-review, and apps/ needs no override.
const OVERRIDABLE_PATH_CLASSES = ['infrastructure', 'other'];
// A floor caps how good a verdict can be; low-risk would be no floor at all.
const FLOORS = ['deep-review', 'review'];
const PACKAGE_NAME = /^[a-z0-9][a-z0-9._/-]*$/;

function checkKeys(where, obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`config: ${where} must be a map`);
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new Error(`config: ${where} has unknown key(s) ${unknown.join(', ')}`);
}

function checkPackage(where, name) {
  if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) throw new Error(`config: ${where} names an invalid package "${name}"`);
}

function loadPathClassOverrides(list, helmIndex) {
  return asList(list).map((o, i) => {
    const where = `path_class_overrides[${i}]`;
    checkKeys(where, o, ['package', 'datasource', 'path_class', 'update_types']);
    checkPackage(where, o.package);
    if (o.datasource !== 'helm' && o.datasource !== 'docker') throw new Error(`config: ${where} datasource must be helm or docker`);
    // A chart the triage can't find in helm_index is a typo or a removed chart.
    if (o.datasource === 'helm' && !Object.prototype.hasOwnProperty.call(helmIndex, o.package)) {
      throw new Error(`config: ${where} names chart ${o.package}, which has no helm_index entry`);
    }
    if (!OVERRIDABLE_PATH_CLASSES.includes(o.path_class)) {
      throw new Error(`config: ${where} path_class must be one of ${OVERRIDABLE_PATH_CLASSES.join(', ')}`);
    }
    const types = asList(o.update_types);
    if (types.length === 0 || !types.every((t) => UPDATE_TYPES.includes(t) && t !== 'major')) {
      throw new Error(`config: ${where} update_types must list ${UPDATE_TYPES.filter((t) => t !== 'major').join(', ')} (majors stay gated)`);
    }
    return { package: o.package, datasource: o.datasource, path_class: o.path_class, update_types: types };
  });
}

function loadDependants(map) {
  if (map === undefined || map === null) return {};
  if (typeof map !== 'object' || Array.isArray(map)) throw new Error('config: dependants must be a map of package to list');
  const out = {};
  const ids = new Set();
  for (const [pkg, entries] of Object.entries(map)) {
    checkPackage(`dependants.${pkg}`, pkg);
    if (!Array.isArray(entries) || entries.length === 0) throw new Error(`config: dependants.${pkg} must be a non-empty list`);
    out[pkg] = entries.map((d, i) => {
      const where = `dependants.${pkg}[${i}]`;
      checkKeys(where, d, ['id', 'where', 'check', 'floor']);
      for (const k of ['id', 'where', 'check']) {
        if (typeof d[k] !== 'string' || d[k].trim() === '') throw new Error(`config: ${where} needs ${k}`);
      }
      if (ids.has(d.id)) throw new Error(`config: ${where} repeats id ${d.id}`);
      ids.add(d.id);
      if (d.floor !== undefined && !FLOORS.includes(d.floor)) throw new Error(`config: ${where} floor must be one of ${FLOORS.join(', ')}`);
      return { id: d.id, where: d.where, check: d.check, floor: d.floor || null };
    });
  }
  return out;
}

// Rule 1: the only labels the App ever adds or removes. The names are fixed here
// as well as in config.yaml, so a config edit can't point a write at another label.
const OUTCOME_LABELS = ['merge', 'merge-watched'];
const STATUS_CONTEXT = /^[a-z0-9][a-z0-9._/-]{0,99}$/;
// A GitHub App slug: lowercase letters, digits and inner hyphens.
const APP_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,32}[a-z0-9])?$/;

function loadLabels(cfg) {
  const v = cfg.verdict_labels;
  checkKeys('verdict_labels', v, VERDICTS);
  for (const verdict of VERDICTS) {
    if (v[verdict] !== `triage:${verdict}`) throw new Error(`config: verdict_labels.${verdict} must be triage:${verdict}`);
  }
  const outcome = asList(cfg.outcome_labels);
  if (outcome.join(',') !== OUTCOME_LABELS.join(',')) throw new Error(`config: outcome_labels must be [${OUTCOME_LABELS.join(', ')}]`);
  if (typeof cfg.status_context !== 'string' || !STATUS_CONTEXT.test(cfg.status_context)) {
    throw new Error('config: status_context must be a commit status context such as pr-triage/verdict');
  }
  if (typeof cfg.app_slug !== 'string' || !APP_SLUG.test(cfg.app_slug)) throw new Error('config: app_slug must be the GitHub App\'s slug');
  return { verdict_labels: Object.assign({}, v), outcome_labels: outcome, status_context: cfg.status_context, app_slug: cfg.app_slug };
}

function loadConfig(text) {
  const cfg = parseConfigYaml(text);
  checkKeys('the top level', cfg, CONFIG_KEYS);
  if (!WRITE_MODES.includes(cfg.write_mode)) {
    throw new Error(`config: write_mode must be one of ${WRITE_MODES.join(', ')}`);
  }
  const repos = asList(cfg.repos);
  if (repos.length === 0 || !repos.every((r) => /^[\w.-]+\/[\w.-]+$/.test(r))) {
    throw new Error('config: repos must list owner/name entries');
  }
  if (!Number.isInteger(cfg.per_run_cap) || cfg.per_run_cap < 1) {
    throw new Error('config: per_run_cap must be a positive integer');
  }
  const helmIndex = cfg.helm_index || {};
  const r11Mode = cfg.r11_mode === undefined ? 'shadow' : cfg.r11_mode;
  if (!R11_MODES.includes(r11Mode)) throw new Error(`config: r11_mode must be one of ${R11_MODES.join(', ')}`);
  const reviewFloor = asList(cfg.review_floor_packages);
  reviewFloor.forEach((p, i) => checkPackage(`review_floor_packages[${i}]`, p));
  return Object.assign({
    write_mode: cfg.write_mode,
    repos,
    per_run_cap: cfg.per_run_cap,
    renovate_logins: asList(cfg.renovate_logins),
    cluster_version_url: cfg.cluster_version_url,
    negative_control_kube_version: cfg.negative_control_kube_version,
    gated: asList(cfg.gated).map((r) => ({
      package: r.package || null,
      datasource: r.datasource || null,
      update_types: asList(r.update_types),
    })),
    caps: asList(cfg.caps).map((c) => ({ package: c.package, below: String(c.below) })),
    one_minor_per_pr: asList(cfg.one_minor_per_pr),
    groups: asList(cfg.groups).map((g) => ({ name: g.name, branch: g.branch, packages: asList(g.packages) })),
    removed: asList(cfg.removed),
    deep_review_packages: asList(cfg.deep_review_packages),
    review_floor_packages: reviewFloor,
    path_class_overrides: loadPathClassOverrides(cfg.path_class_overrides, helmIndex),
    dependants: loadDependants(cfg.dependants),
    release_note_keywords: asList(cfg.release_note_keywords),
    low_risk_update_types: asList(cfg.low_risk_update_types),
    helm_index: helmIndex,
    r11_mode: r11Mode,
    drift_ignore: loadDriftIgnore(cfg.drift_ignore),
    nonrenovate_verdict: loadNonRenovateVerdict(cfg),
  }, loadLabels(cfg), loadWatchConfig(cfg), loadAutomerge(cfg, helmIndex), loadMerger(cfg), loadModel(cfg), loadDashboard(cfg));
}

// The verdict a PR by anyone outside renovate_logins gets (when R9 doesn't
// block it). human, today's behaviour, means "needs a person".
function loadNonRenovateVerdict(cfg) {
  const v = cfg.nonrenovate_verdict === undefined ? 'human' : cfg.nonrenovate_verdict;
  if (!VERDICTS.includes(v)) throw new Error(`config: nonrenovate_verdict must be one of ${VERDICTS.join(', ')}`);
  return v;
}

// The triage-merge CronJob (merge.js). off: no merges; test: only the bot's
// drill PRs; on: eligible PRs. A missing merge_mode is off.
const MERGE_MODES = ['off', 'test', 'on'];
function loadMerger(cfg) {
  const mode = cfg.merge_mode === undefined ? 'off' : cfg.merge_mode;
  if (!MERGE_MODES.includes(mode)) throw new Error(`config: merge_mode must be one of ${MERGE_MODES.join(', ')}`);
  const slug = cfg.merger_app_slug;
  if (typeof slug !== 'string' || !APP_SLUG.test(slug) || slug === cfg.app_slug) {
    throw new Error('config: merger_app_slug must be the merger App\'s slug, not app_slug');
  }
  const prefix = cfg.drill_branch_prefix;
  if (typeof prefix !== 'string' || !/^[a-z0-9][a-z0-9._-]*\/$/.test(prefix)) throw new Error('config: drill_branch_prefix must be a branch prefix ending in /');
  const drillPaths = asList(cfg.drill_paths);
  drillPaths.forEach((p, i) => {
    if (typeof p !== 'string' || !/^(?:[a-z0-9][a-z0-9._-]*\/)+$/.test(p)) throw new Error(`config: drill_paths[${i}] must be a repo directory ending in /`);
  });
  if (drillPaths.length === 0) throw new Error('config: drill_paths must list at least one path');
  return { merge_mode: mode, merger_app_slug: slug, drill_branch_prefix: prefix, drill_paths: drillPaths };
}

// The pr-triage/automerge-eligible status. Paths are repo directory prefixes.
// no_automerge_label is a person's label: the App never adds or removes it.
const AUTOMERGE_LABEL = /^[a-z0-9][a-z0-9:._-]{0,49}$/;
function loadAutomerge(cfg, helmIndex) {
  const ctx = cfg.automerge_context;
  if (typeof ctx !== 'string' || !STATUS_CONTEXT.test(ctx) || ctx === cfg.status_context) {
    throw new Error('config: automerge_context must be a commit status context other than status_context');
  }
  const paths = (key) => {
    const list = asList(cfg[key]);
    list.forEach((p, i) => {
      if (typeof p !== 'string' || !/^(?:[a-z0-9][a-z0-9._-]*\/)+$/.test(p)) throw new Error(`config: ${key}[${i}] must be a repo directory ending in /`);
    });
    return list;
  };
  const automergePaths = paths('automerge_paths');
  if (automergePaths.length === 0) throw new Error('config: automerge_paths must list at least one path');
  const excluded = paths('approval_excluded_paths');
  const label = cfg.no_automerge_label;
  const managed = VERDICTS.map((v) => `triage:${v}`).concat(OUTCOME_LABELS);
  if (typeof label !== 'string' || !AUTOMERGE_LABEL.test(label) || managed.includes(label)) {
    throw new Error('config: no_automerge_label must be a label name the App does not manage');
  }
  return {
    automerge_context: ctx, automerge_paths: automergePaths, approval_excluded_paths: excluded, no_automerge_label: label,
    automerge_packages: loadAutomergePackages(cfg.automerge_packages, helmIndex || {}),
  };
}

// The package path's allow-list. Each entry names one package, its datasource,
// the update types allowed (never major) and the exact files a PR may change.
const PACKAGE_UPDATE_TYPES = ['digest', 'patch', 'minor'];
const REPO_FILE = /^(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*\.ya?ml$/;
function loadAutomergePackages(list, helmIndex) {
  const seen = new Set();
  return asList(list).map((e, i) => {
    const where = `automerge_packages[${i}]`;
    checkKeys(where, e, ['package', 'datasource', 'update_types', 'files']);
    checkPackage(where, e.package);
    if (e.datasource !== 'helm' && e.datasource !== 'docker') throw new Error(`config: ${where} datasource must be helm or docker`);
    if (e.datasource === 'helm' && !Object.prototype.hasOwnProperty.call(helmIndex, e.package)) {
      throw new Error(`config: ${where} names chart ${e.package}, which has no helm_index entry`);
    }
    const key = `${e.datasource}:${e.package}`;
    if (seen.has(key)) throw new Error(`config: ${where} repeats ${key}`);
    seen.add(key);
    const types = asList(e.update_types);
    if (types.length === 0 || !types.every((t) => PACKAGE_UPDATE_TYPES.includes(t))) {
      throw new Error(`config: ${where} update_types must list ${PACKAGE_UPDATE_TYPES.join(', ')} only (majors stay manual)`);
    }
    const files = asList(e.files);
    if (files.length === 0) throw new Error(`config: ${where} files must list at least one file`);
    files.forEach((f, j) => {
      if (typeof f !== 'string' || !REPO_FILE.test(f) || f.split('/').some((s) => s === '.' || s === '..')) {
        throw new Error(`config: ${where} files[${j}] must be a repo-relative YAML file path`);
      }
    });
    return { package: e.package, datasource: e.datasource, update_types: types, files };
  });
}

// R10's keys. watch_kustomizations maps a path prefix to the Flux
// Kustomization that applies it; target_namespace mirrors its targetNamespace.
const DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const WATCH_PATH = /^(?:[a-z0-9][a-z0-9._-]*\/)+$/;

function loadWatchConfig(cfg) {
  if (!WRITE_MODES.includes(cfg.watch_write_mode)) throw new Error(`config: watch_write_mode must be one of ${WRITE_MODES.join(', ')}`);
  for (const k of ['watch_timeout_min', 'watch_stale_min']) {
    if (!Number.isInteger(cfg[k]) || cfg[k] < 5 || cfg[k] > 1440) throw new Error(`config: ${k} must be a whole number of minutes, 5 to 1440`);
  }
  const seen = new Set();
  const kustomizations = asList(cfg.watch_kustomizations).map((k, i) => {
    const where = `watch_kustomizations[${i}]`;
    checkKeys(where, k, ['path', 'name', 'target_namespace']);
    if (typeof k.path !== 'string' || !WATCH_PATH.test(k.path)) throw new Error(`config: ${where} path must be a repo directory ending in /`);
    if (typeof k.name !== 'string' || !DNS_LABEL.test(k.name)) throw new Error(`config: ${where} name must be a Kustomization name`);
    if (k.target_namespace !== undefined && !(typeof k.target_namespace === 'string' && DNS_LABEL.test(k.target_namespace))) {
      throw new Error(`config: ${where} target_namespace must be a namespace name`);
    }
    if (seen.has(k.path)) throw new Error(`config: ${where} repeats path ${k.path}`);
    seen.add(k.path);
    return { path: k.path, name: k.name, target_namespace: k.target_namespace || null };
  });
  if (kustomizations.length === 0) throw new Error('config: watch_kustomizations must list at least one path');
  const ff = asList(cfg.fix_forward_packages);
  ff.forEach((p, i) => checkPackage(`fix_forward_packages[${i}]`, p));
  return {
    watch_write_mode: cfg.watch_write_mode,
    watch_timeout_min: cfg.watch_timeout_min,
    watch_stale_min: cfg.watch_stale_min,
    watch_kustomizations: kustomizations,
    fix_forward_packages: ff,
  };
}

// The heartbeat's SQL reads watch_stale_min with this same pattern.
function watchStaleFromConfigLine(text) {
  const m = ('\n' + String(text)).match(/\nwatch_stale_min:\s*(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

// The poll workflow's Start run SQL lists repos with this same pattern
// (regexp_match(body, '\nrepos:\s*\[([^\]\n]*)\]')), before any JS runs.
function reposFromConfigLine(text) {
  const m = ('\n' + String(text)).match(/\nrepos:\s*\[([^\]\n]*)\]/);
  if (!m) return [];
  return m[1].split(',').map((r) => r.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

// Fails the run if the SQL's repo list and the parsed config disagree.
function assertReposMatch(config, sqlRepos) {
  const a = config.repos.slice().sort().join(',');
  const b = (sqlRepos || []).slice().sort().join(',');
  if (a !== b) throw new Error(`repos from SQL (${b}) differ from config.yaml (${a}); keep repos on one line`);
}

// ---------------------------------------------------------------- versions

const VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

function parseVersion(raw) {
  if (raw === undefined || raw === null) return null;
  const m = String(raw).trim().match(VERSION_RE);
  if (!m) return null;
  return {
    raw: String(raw).trim(),
    nums: [m[1], m[2], m[3], m[4]].map((x) => (x === undefined ? 0 : parseInt(x, 10))),
    given: [m[1], m[2], m[3]].filter((x) => x !== undefined).length,
    pre: m[5] || '',
    build: m[6] || '',
  };
}

function comparePre(a, b) {
  if (a === b) return 0;
  if (a === '') return 1; // a release sorts after any prerelease
  if (b === '') return -1;
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) {
      const d = parseInt(pa[i], 10) - parseInt(pb[i], 10);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (pa[i] !== pb[i]) {
      return pa[i] < pb[i] ? -1 : 1;
    }
  }
  return 0;
}

// Compares numeric parts, then prerelease. Build metadata is ignored.
function compareVersions(a, b) {
  const va = typeof a === 'string' ? parseVersion(a) : a;
  const vb = typeof b === 'string' ? parseVersion(b) : b;
  if (!va || !vb) return null;
  for (let i = 0; i < 4; i++) {
    if (va.nums[i] !== vb.nums[i]) return va.nums[i] < vb.nums[i] ? -1 : 1;
  }
  return comparePre(va.pre, vb.pre);
}

// Helm/Masterminds semver constraint subset: ||, comma or space AND,
// = != > < >= <= ~ ^, x-ranges, hyphen ranges.
function expandComparator(token) {
  const m = token.match(/^(>=|<=|!=|>|<|=|~>|~|\^)?(.*)$/);
  const op = m[1] || '=';
  const ver = m[2].replace(/^v/, '');
  if (ver === '' || ver === '*' || ver === 'x' || ver === 'X') return [{ op: '*' }];
  const parts = ver.split(/[-+]/)[0].split('.');
  if (parts.length > 3 || !parts.every((p) => /^(\d+|x|X|\*)$/.test(p))) throw new Error(`bad version in constraint: ${token}`);
  const pre = ver.includes('-') ? ver.slice(ver.indexOf('-') + 1).split('+')[0] : '';
  const wild = parts.findIndex((p) => p === 'x' || p === 'X' || p === '*');
  const nums = parts.map((p) => (/^\d+$/.test(p) ? parseInt(p, 10) : null));
  const given = wild === -1 ? parts.length : wild;
  const base = [nums[0] || 0, given > 1 ? nums[1] || 0 : 0, given > 2 ? nums[2] || 0 : 0];
  const v = (n) => ({ nums: [n[0], n[1], n[2], 0], pre: '' });
  const exact = { nums: [base[0], base[1], base[2], 0], pre };
  const upper = (level) => {
    if (level === 0) return v([base[0] + 1, 0, 0]);
    return v([base[0], base[1] + 1, 0]);
  };
  if (op === '^') {
    let hi;
    if (base[0] > 0 || given === 1) hi = v([base[0] + 1, 0, 0]);
    else if (base[1] > 0 || given === 2) hi = v([0, base[1] + 1, 0]);
    else hi = v([0, 0, base[2] + 1]);
    return [{ op: '>=', v: exact }, { op: '<', v: Object.assign(hi, { pre: '0' }) }];
  }
  if (op === '~' || op === '~>') {
    const hi = given <= 1 ? upper(0) : upper(1);
    return [{ op: '>=', v: exact }, { op: '<', v: Object.assign(hi, { pre: '0' }) }];
  }
  if (given < 3 && (op === '=' || op === '!=')) {
    const lo = exact;
    const hi = Object.assign(given === 1 ? upper(0) : upper(1), { pre: '0' });
    if (op === '=') return [{ op: '>=', v: lo }, { op: '<', v: hi }];
    return [{ op: 'or-outside', lo, hi }];
  }
  if (given < 3 && op === '>') return [{ op: '>=', v: Object.assign(given === 1 ? upper(0) : upper(1), { pre: '0' }) }];
  if (given < 3 && op === '<=') return [{ op: '<', v: Object.assign(given === 1 ? upper(0) : upper(1), { pre: '0' }) }];
  return [{ op, v: exact }];
}

function testComparator(version, c) {
  if (c.op === '*') return true;
  if (c.op === 'or-outside') return compareVersions(version, c.lo) < 0 || compareVersions(version, c.hi) >= 0;
  const d = compareVersions(version, c.v);
  switch (c.op) {
    case '=': return d === 0;
    case '!=': return d !== 0;
    case '>': return d > 0;
    case '<': return d < 0;
    case '>=': return d >= 0;
    case '<=': return d <= 0;
    default: return false;
  }
}

// Returns true/false, or null when the constraint can't be parsed.
function satisfies(versionRaw, constraintRaw) {
  const version = parseVersion(String(versionRaw).replace(/^v/, ''));
  if (!version || constraintRaw === undefined || constraintRaw === null) return null;
  // Prereleases of the cluster version are compared as releases, as Helm does
  // for kubeVersion when the constraint carries a "-0".
  const ver = { nums: version.nums, pre: version.pre };
  const groups = String(constraintRaw).split('||');
  let anyParsed = false;
  for (const group of groups) {
    let g = group.trim();
    if (g === '') continue;
    g = g.replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2');
    g = g.replace(/(>=|<=|!=|~>|>|<|=|~|\^)\s+/g, '$1');
    const tokens = g.split(/[\s,]+/).filter(Boolean);
    let comparators;
    try {
      comparators = [].concat(...tokens.map(expandComparator));
    } catch (e) {
      return null;
    }
    if (comparators.some((c) => c.v && compareVersions(ver, c.v) === null)) return null;
    anyParsed = true;
    if (comparators.every((c) => testComparator(ver, c))) return true;
  }
  return anyParsed ? false : null;
}

// digest | pin | patch | minor | major | downgrade | unknown
function classifyUpdate(oldTag, newTag, oldDigest, newDigest) {
  if (oldTag === newTag) {
    if (!oldDigest && newDigest) return 'pin';
    if (oldDigest && newDigest && oldDigest !== newDigest) return 'digest';
    return 'unknown';
  }
  const a = parseVersion(oldTag);
  const b = parseVersion(newTag);
  if (!a || !b) return 'unknown';
  const d = compareVersions(a, b);
  if (d === null) return 'unknown';
  if (d > 0) return 'downgrade';
  if (a.nums[0] !== b.nums[0]) return 'major';
  if (a.nums[1] !== b.nums[1]) return 'minor';
  return 'patch';
}

// ---------------------------------------------------------------- PR parsing

function linkText(cell) {
  const m = cell.match(/\[([^\]]+)\]\(([^)]+)\)/);
  return m ? m[1].trim() : cell.replace(/[`*]/g, '').trim();
}

// Renovate's "| Package | Type | Update | Change |" table. Columns vary.
function parseRenovateTable(body) {
  const lines = String(body || '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^\|\s*Package\s*\|/i.test(l.trim()));
  if (start === -1) return [];
  const headers = lines[start].trim().replace(/^\||\|$/g, '').split('|').map((h) => h.trim().toLowerCase());
  const rows = [];
  for (let i = start + 2; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('|')) break;
    const cells = line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const row = {};
    headers.forEach((h, idx) => { row[h] = cells[idx] || ''; });
    const change = (row.change || '').match(/`([^`]+)`\s*(?:→|->|&#8594;)\s*`([^`]+)`/);
    const source = (row.package || '').match(/\[source\]\(([^)]+)\)/);
    rows.push({
      package: linkText(row.package || ''),
      type: (row.type || '').trim(),
      update: (row.update || '').replace(/[`*]/g, '').trim().toLowerCase(),
      from: change ? change[1] : null,
      to: change ? change[2] : null,
      source_url: source ? source[1] : null,
    });
  }
  return rows;
}

function extractReleaseNotes(body) {
  const text = String(body || '');
  const i = text.search(/^###\s+Release Notes\s*$/m);
  if (i === -1) return null;
  const rest = text.slice(i);
  const end = rest.search(/\n---\s*\n|^###\s+Configuration/m);
  return end === -1 ? rest : rest.slice(0, end);
}

function parseImageRef(raw) {
  if (!raw) return null;
  let ref = String(raw).trim().replace(/^["']|["']$/g, '');
  if (!ref || /\s/.test(ref)) return null;
  let digest = null;
  const at = ref.indexOf('@');
  if (at !== -1) {
    digest = ref.slice(at + 1);
    ref = ref.slice(0, at);
  }
  let tag = null;
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  if (colon > slash) {
    tag = ref.slice(colon + 1);
    ref = ref.slice(0, colon);
  }
  const parts = ref.split('/');
  let registry = 'docker.io';
  if (parts.length > 1 && (parts[0].includes('.') || parts[0].includes(':') || parts[0] === 'localhost')) {
    registry = parts.shift();
  }
  if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') registry = 'docker.io';
  let repository = parts.join('/');
  if (!repository) return null;
  if (registry === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`;
  const depName = registry === 'docker.io'
    ? repository.replace(/^library\//, '')
    : `${registry}/${repository}`;
  return { registry, repository, tag, digest, depName };
}

function imageKey(img) {
  return `${img.registry}/${img.repository}${img.tag ? `:${img.tag}` : ''}${img.digest ? `@${img.digest}` : ''}`;
}

const VERSION_TOKEN = /(sha256:[0-9a-f]{64}|v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.+-]*)?)/g;

function maskVersions(line) {
  return line.replace(VERSION_TOKEN, '<v>');
}

// Pairs removed/added lines in each hunk and classifies each pair.
function parsePatch(patch) {
  const pairs = [];
  const lines = String(patch || '').split('\n');
  let context = [];
  let removed = [];
  let added = [];
  const flush = () => {
    const n = Math.max(removed.length, added.length);
    for (let i = 0; i < n; i++) {
      pairs.push({ old: removed[i] === undefined ? null : removed[i], new: added[i] === undefined ? null : added[i], context: context.slice(-6) });
    }
    removed = [];
    added = [];
  };
  for (const line of lines) {
    if (line.startsWith('@@')) {
      flush();
      context = [];
      continue;
    }
    if (line.startsWith('-')) {
      if (added.length) flush();
      removed.push(line.slice(1));
    } else if (line.startsWith('+')) {
      added.push(line.slice(1));
    } else {
      flush();
      context.push(line.startsWith(' ') ? line.slice(1) : line);
    }
  }
  flush();
  return pairs;
}

function keyValue(line) {
  const m = String(line || '').match(/^\s*(?:-\s+)?([\w.-]+):\s*(.*?)\s*$/);
  return m ? { key: m[1], value: m[2].replace(/^["']|["']$/g, '') } : null;
}

function firstVersionToken(s) {
  const m = String(s || '').match(/v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.+-]*)?/);
  return m ? m[0] : null;
}

// Turns the PR's files into a list of version changes.
function extractChanges(files, table) {
  const changes = [];
  const helmRows = (table || []).filter((r) => /helm/i.test(r.type));
  for (const f of files || []) {
    if (typeof f.patch !== 'string') {
      changes.push({ file: f.filename, kind: 'unparsed', versionOnly: false, reason: 'no patch in API response' });
      continue;
    }
    for (const pair of parsePatch(f.patch)) {
      const versionOnly = pair.old !== null && pair.new !== null && maskVersions(pair.old) === maskVersions(pair.new) && pair.old !== pair.new;
      const kvOld = keyValue(pair.old);
      const kvNew = keyValue(pair.new);
      const change = { file: f.filename, versionOnly, old_line: pair.old, new_line: pair.new };
      const key = kvNew ? kvNew.key : kvOld ? kvOld.key : null;
      const ctx = pair.context.join('\n');
      if (key === 'image' && kvNew) {
        const a = kvOld ? parseImageRef(kvOld.value) : null;
        const b = parseImageRef(kvNew.value);
        Object.assign(change, {
          kind: 'image',
          package: b ? b.depName : null,
          image: b,
          from: a ? a.tag : null,
          to: b ? b.tag : null,
          update: a && b ? classifyUpdate(a.tag, b.tag, a.digest, b.digest) : 'unknown',
          datasource: 'docker',
        });
      } else if ((key === 'newTag' || key === 'tag') && kvNew) {
        const nameLine = pair.context.slice().reverse().map(keyValue).find((kv) => kv && /^(newName|name|repository)$/.test(kv.key));
        const img = nameLine ? parseImageRef(`${nameLine.value}:${kvNew.value}`) : null;
        Object.assign(change, {
          kind: 'image',
          package: img ? img.depName : null,
          image: img,
          from: kvOld ? kvOld.value : null,
          to: kvNew.value,
          update: kvOld ? classifyUpdate(kvOld.value, kvNew.value) : 'unknown',
          datasource: 'docker',
        });
      } else if (key === 'version' && kvNew) {
        const renovateHint = ctx.match(/#\s*renovate:\s*datasource=(\S+)\s+depName=(\S+)/);
        const chartLine = pair.context.slice().reverse().map(keyValue).find((kv) => kv && kv.key === 'chart');
        const from = kvOld ? kvOld.value : null;
        const to = kvNew.value;
        if (renovateHint) {
          Object.assign(change, { kind: 'release', package: renovateHint[2], datasource: renovateHint[1] });
        } else if (chartLine || helmRows.length === 1) {
          Object.assign(change, { kind: 'chart', package: chartLine ? chartLine.value : helmRows[0].package, datasource: 'helm' });
        } else {
          Object.assign(change, { kind: 'other', package: null, datasource: null });
        }
        Object.assign(change, { from, to, update: from ? classifyUpdate(from, to) : 'unknown' });
      } else if (key === 'apiVersion' && kvNew && kvOld && kvOld.value !== kvNew.value) {
        // An API migration (e.g. notification.toolkit.fluxcd.io/v1beta3 -> v1), not a
        // package version: the group and version sit after the last '/'.
        const group = kvNew.value.includes('/') ? kvNew.value.slice(0, kvNew.value.lastIndexOf('/')) : 'core';
        Object.assign(change, {
          kind: 'api',
          package: group,
          group,
          from: kvOld.value,
          to: kvNew.value,
          update: 'api',
          datasource: 'kubernetes-api',
        });
      } else {
        const from = firstVersionToken(pair.old);
        const to = firstVersionToken(pair.new);
        Object.assign(change, {
          kind: 'other',
          package: null,
          datasource: null,
          from,
          to,
          update: from && to ? classifyUpdate(from, to) : 'unknown',
        });
      }
      changes.push(change);
    }
  }
  return changes;
}

function pathClass(filename) {
  const f = String(filename || '');
  if (/(^|\/)gotk-components\.ya?ml$/.test(f)) return 'gotk';
  if (f.startsWith('clusters/')) return 'clusters';
  if (f.startsWith('infrastructure/')) return 'infrastructure';
  if (f.startsWith('apps/')) return 'apps';
  return 'other';
}

// pending, open and closed list branches by heading (R3). items are the held
// updates (approve, unschedule and recreate checkboxes) with their versions,
// and detected is the Detected Dependencies list, for the Dashboard watch.
function parseDashboard(body) {
  const lines = String(body || '').split(/\r?\n/);
  const out = { pending: [], open: [], closed: [], items: [], detected: parseDetected(lines) };
  let section = null;
  for (const line of lines) {
    const h = line.match(/^##\s+(.*)$/);
    if (h) {
      const title = h[1].toLowerCase();
      section = title.includes('pending approval') ? 'pending'
        : title.startsWith('open') ? 'open'
          : title.includes('closed') ? 'closed' : null;
      continue;
    }
    const m = line.match(/<!--\s*(?:approve|rebase|recreate|unlimit)-branch=([^\s>]+)\s*-->/);
    if (m && section) out[section].push(m[1]);
    const held = line.match(/<!--\s*(approve-branch|unschedule-branch|recreate-branch)=([^\s>]+)\s*-->\s*(.*)$/);
    if (held) out.items.push(dashboardItem(held[1], held[2], held[3], out.detected));
  }
  return out;
}

// Finds one chart version's entry in a Helm repository index.
// Returns {found, kubeVersion} or null when the text isn't an index.
function findChartEntry(indexText, chart, version) {
  const text = String(indexText || '');
  const want = String(version).replace(/^v/, '');
  if (text.trim().startsWith('{')) {
    let doc;
    try { doc = JSON.parse(text); } catch (e) { return null; }
    const list = doc && doc.entries && doc.entries[chart];
    if (!Array.isArray(list)) return doc && doc.entries ? { found: false, kubeVersion: null } : null;
    const e = list.find((x) => String(x.version).replace(/^v/, '') === want);
    return e ? { found: true, kubeVersion: e.kubeVersion || null } : { found: false, kubeVersion: null };
  }
  const lines = text.split(/\r?\n/);
  const entriesAt = lines.findIndex((l) => /^entries:\s*$/.test(l));
  if (entriesAt === -1) return null;
  let chartIndent = -1;
  let i = entriesAt + 1;
  for (; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) return { found: false, kubeVersion: null };
    const m = lines[i].match(/^(\s+)(["']?)([^"':\s]+)\2:\s*$/);
    if (m && m[3] === chart) {
      chartIndent = m[1].length;
      break;
    }
  }
  if (chartIndent === -1) return { found: false, kubeVersion: null };
  let item = null;
  let itemIndent = -1;
  const finish = () => {
    if (item && String(item.version || '').replace(/^v/, '') === want) return true;
    return false;
  };
  for (i += 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const indent = line.match(/^\s*/)[0].length;
    const dash = line.match(/^(\s*)-\s+(.*)$/);
    if (dash && (itemIndent === -1 ? indent >= chartIndent : indent === itemIndent)) {
      if (finish()) break;
      itemIndent = indent;
      item = {};
      const kv = keyValue(dash[2]);
      if (kv) item[kv.key] = kv.value;
      continue;
    }
    if (indent <= chartIndent && !dash) break;
    if (item && indent === itemIndent + 2) {
      const kv = keyValue(line);
      if (kv && (kv.key === 'version' || kv.key === 'kubeVersion')) item[kv.key] = kv.value;
    }
  }
  if (finish()) return { found: true, kubeVersion: item.kubeVersion || null };
  return { found: false, kubeVersion: null };
}

function parseAuthChallenge(header) {
  const h = Array.isArray(header) ? header[0] : header;
  const m = String(h || '').match(/^Bearer\s+(.*)$/i);
  if (!m) return null;
  const out = {};
  const re = /(\w+)="([^"]*)"/g;
  let p;
  while ((p = re.exec(m[1])) !== null) out[p[1]] = p[2];
  return out.realm ? out : null;
}

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

// true/false for an index; null for a single-platform manifest.
function amd64InIndex(manifest) {
  if (!manifest || !Array.isArray(manifest.manifests)) return null;
  return manifest.manifests.some((m) => m.platform && m.platform.os === 'linux' && m.platform.architecture === 'amd64');
}

function header(headers, name) {
  if (!headers) return null;
  const want = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === want) return Array.isArray(headers[k]) ? headers[k][0] : headers[k];
  }
  return null;
}

function bodyText(body) {
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  if (body.type === 'Buffer' && Array.isArray(body.data)) {
    let s = '';
    for (let i = 0; i < body.data.length; i += 8192) s += String.fromCharCode.apply(null, body.data.slice(i, i + 8192));
    try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
  }
  return JSON.stringify(body);
}

function bodyJson(body) {
  if (body && typeof body === 'object' && body.type !== 'Buffer') return body;
  try { return JSON.parse(bodyText(body)); } catch (e) { return null; }
}

// SHA-256 of a string's UTF-8 bytes, in pure JS (Code nodes can't load crypto).
// Evidence for sources that send no ETag.
function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function fracBits(x) {
  return Math.floor((x - Math.floor(x)) * 0x100000000) | 0;
}

const SHA256_K = [];
const SHA256_H = [];
for (let n = 2; SHA256_K.length < 64; n++) {
  let prime = true;
  for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false;
  if (!prime) continue;
  if (SHA256_H.length < 8) SHA256_H.push(fracBits(Math.sqrt(n)));
  SHA256_K.push(fracBits(Math.cbrt(n)));
}

function sha256Hex(message) {
  const bin = unescape(encodeURIComponent(String(message)));
  const len = bin.length;
  const words = [];
  for (let i = 0; i < len; i++) words[i >> 2] |= (bin.charCodeAt(i) & 0xff) << (24 - (i % 4) * 8);
  words[len >> 2] |= 0x80 << (24 - (len % 4) * 8);
  const total = (((len + 8) >> 6) + 1) * 16;
  for (let i = 0; i < total; i++) words[i] = words[i] | 0;
  words[total - 1] = (len * 8) | 0;
  words[total - 2] = Math.floor((len * 8) / 0x100000000) | 0;
  const H = SHA256_H.slice();
  const W = new Array(64);
  for (let j = 0; j < total; j += 16) {
    for (let t = 0; t < 64; t++) {
      if (t < 16) {
        W[t] = words[j + t];
      } else {
        const s0 = rotr(W[t - 15], 7) ^ rotr(W[t - 15], 18) ^ (W[t - 15] >>> 3);
        const s1 = rotr(W[t - 2], 17) ^ rotr(W[t - 2], 19) ^ (W[t - 2] >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let t = 0; t < 64; t++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[t] + W[t]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  return H.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

// ---------------------------------------------------------------- fetchers (http injected)

async function fetchClusterVersion(http, url) {
  try {
    const r = await http({ method: 'GET', url, headers: { Accept: 'application/json' } });
    const j = bodyJson(r.body);
    if (r.statusCode !== 200 || !j || !j.gitVersion) return { url, error: `HTTP ${r.statusCode}` };
    return { url, gitVersion: j.gitVersion, etag_or_sha: j.gitCommit || `sha256:${sha256Hex(bodyText(r.body))}` };
  } catch (e) {
    return { url, error: String(e.message || e) };
  }
}

async function fetchChartIndex(http, url) {
  try {
    const r = await http({ method: 'GET', url, headers: { Accept: 'application/x-yaml, text/yaml, */*' } });
    if (r.statusCode !== 200) return { url, error: `HTTP ${r.statusCode}` };
    const text = bodyText(r.body);
    return { url, etag: header(r.headers, 'etag') || `sha256:${sha256Hex(text)}`, text };
  } catch (e) {
    return { url, error: String(e.message || e) };
  }
}

async function registryGet(http, img, path, accept, tokenCache) {
  const host = img.registry === 'docker.io' ? 'registry-1.docker.io' : img.registry;
  const url = `https://${host}/v2/${img.repository}/${path}`;
  const headers = { Accept: accept };
  const scopeKey = `${host}/${img.repository}`;
  if (tokenCache[scopeKey]) headers.Authorization = `Bearer ${tokenCache[scopeKey]}`;
  let r = await http({ method: 'GET', url, headers });
  if (r.statusCode === 401) {
    const ch = parseAuthChallenge(header(r.headers, 'www-authenticate'));
    if (!ch) return { url, r };
    const q = [];
    if (ch.service) q.push(`service=${encodeURIComponent(ch.service)}`);
    q.push(`scope=${encodeURIComponent(ch.scope || `repository:${img.repository}:pull`)}`);
    const t = await http({ method: 'GET', url: `${ch.realm}?${q.join('&')}`, headers: { Accept: 'application/json' } });
    const tj = bodyJson(t.body);
    const token = tj && (tj.token || tj.access_token);
    if (!token) return { url, r };
    tokenCache[scopeKey] = token;
    headers.Authorization = `Bearer ${token}`;
    r = await http({ method: 'GET', url, headers });
  }
  return { url, r };
}

async function fetchImage(http, img, tokenCache) {
  const ref = img.digest || img.tag;
  if (!ref) return { error: 'no tag or digest' };
  try {
    const { url, r } = await registryGet(http, img, `manifests/${ref}`, MANIFEST_ACCEPT, tokenCache);
    if (r.statusCode !== 200) return { url, error: `HTTP ${r.statusCode}` };
    const digest = header(r.headers, 'docker-content-digest');
    const manifest = bodyJson(r.body);
    if (!manifest) return { url, error: 'manifest is not JSON' };
    let amd64 = amd64InIndex(manifest);
    let platform = null;
    if (amd64 === null && manifest.config && manifest.config.digest) {
      const blob = await registryGet(http, img, `blobs/${manifest.config.digest}`, 'application/json', tokenCache);
      const cfg = blob.r.statusCode === 200 ? bodyJson(blob.r.body) : null;
      if (!cfg) return { url, digest, error: `config blob HTTP ${blob.r.statusCode}` };
      platform = `${cfg.os}/${cfg.architecture}`;
      amd64 = cfg.os === 'linux' && cfg.architecture === 'amd64';
    }
    if (amd64 === null) return { url, digest, error: 'unrecognised manifest' };
    return { url, digest: digest || `body-sha256:${sha256Hex(bodyText(r.body))}`, amd64, platform };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

// Gathers every non-GitHub fact the checks need for one PR.
async function gatherExternalFacts(http, changes, config, caches) {
  const charts = {};
  const images = {};
  for (const c of changes) {
    if (c.kind === 'chart' && c.package && c.to) {
      const key = `${c.package}@${c.to}`;
      const repoUrl = config.helm_index[c.package];
      if (!repoUrl) {
        charts[key] = { error: 'chart has no helm_index entry in config' };
        continue;
      }
      const indexUrl = `${String(repoUrl).replace(/\/+$/, '')}/index.yaml`;
      if (!caches.index[indexUrl]) caches.index[indexUrl] = await fetchChartIndex(http, indexUrl);
      const idx = caches.index[indexUrl];
      if (idx.error) {
        charts[key] = { url: indexUrl, error: idx.error };
        continue;
      }
      const entry = findChartEntry(idx.text, c.package, c.to);
      charts[key] = entry
        ? { url: indexUrl, etag: idx.etag, found: entry.found, kubeVersion: entry.kubeVersion }
        : { url: indexUrl, error: 'not a Helm index' };
    }
    if (c.kind === 'image' && c.image) {
      const key = imageKey(c.image);
      if (!caches.image[key]) caches.image[key] = await fetchImage(http, c.image, caches.tokens);
      images[key] = caches.image[key];
    }
  }
  return { charts, images };
}

// ---------------------------------------------------------------- checks

function check(id, result, evidence, extra) {
  return Object.assign({ id, result, evidence: evidence || {} }, extra || {});
}

// Missing evidence means not_run, never pass.
function finalize(c) {
  if (!RESULTS.includes(c.result)) c.result = 'not_run';
  const e = c.evidence || {};
  if (c.result !== 'not_run' && (!e.source_url || !e.etag_or_sha)) {
    c.evidence = Object.assign({}, e, { missing_evidence: true, original_result: c.result });
    c.result = 'not_run';
  }
  return c;
}

function filesEvidence(facts, compared) {
  return { source_url: facts.files && facts.files.url, etag_or_sha: facts.files && (facts.files.etag || facts.pr.head_sha), compared };
}

function prEvidence(facts, compared) {
  return { source_url: facts.pr.html_url, etag_or_sha: facts.pr.etag || null, compared };
}

function configEvidence(facts, compared) {
  return { source_url: CONFIG_SOURCE, etag_or_sha: facts.config_sha || null, compared };
}

function versionChanges(changes) {
  return changes.filter((c) => ['image', 'chart', 'release'].includes(c.kind));
}

function checkR1(facts, ctx) {
  if (!ctx.isRenovate) return check('R1', 'not_run', { compared: 'not applicable: not a Renovate PR' }, { required: false });
  const diffTypes = ctx.changes.filter((c) => c.kind !== 'unparsed' && c.old_line !== null && c.new_line !== null && c.update !== 'unknown').map((c) => c.update);
  const tableTypes = ctx.table.map((r) => r.update).filter(Boolean);
  const compared = {
    diff: ctx.changes.filter((c) => c.kind !== 'unparsed').map((c) => ({ file: c.file, package: c.package || null, from: c.from || null, to: c.to || null, update: c.update })),
    renovate_table: ctx.table.map((r) => ({ package: r.package, update: r.update, from: r.from, to: r.to })),
  };
  // Renovate labels an apiVersion move with a semver-style update type, so compare
  // its table's from/to values with the diff instead of the type.
  const parsed = ctx.changes.filter((c) => c.kind !== 'unparsed');
  if (facts.files && parsed.length > 0 && parsed.every((c) => c.kind === 'api')) {
    const matches = ctx.table.length > 0 && ctx.table.every((r) => parsed.some((c) => c.from === r.from && c.to === r.to));
    compared.classification = 'api-version';
    if (!matches) compared.mismatch = { diff: parsed.map((c) => `${c.from} -> ${c.to}`), table: ctx.table.map((r) => `${r.from} -> ${r.to}`) };
    return check('R1', matches ? 'pass' : 'flag', filesEvidence(facts, compared), { required: true, classification: 'api-version' });
  }
  if (!facts.files || ctx.changes.some((c) => c.kind === 'unparsed') || diffTypes.length === 0 || tableTypes.length === 0) {
    return check('R1', 'not_run', Object.assign(filesEvidence(facts, compared), { reason: 'could not classify from the diff or the PR table' }), { required: true });
  }
  const diffSet = Array.from(new Set(diffTypes)).sort();
  const tableSet = Array.from(new Set(tableTypes)).sort();
  const toValues = ctx.table.map((r) => r.to).filter(Boolean);
  const addedText = ctx.changes.map((c) => c.new_line || '').join('\n');
  const valuesInDiff = toValues.every((v) => addedText.includes(v));
  const agree = diffSet.join(',') === tableSet.join(',') && valuesInDiff;
  compared.classification = diffSet.length === 1 ? diffSet[0] : 'mixed';
  if (!agree) compared.mismatch = { diff: diffSet, table: tableSet, table_values_in_diff: valuesInDiff };
  return check('R1', agree ? 'pass' : 'flag', filesEvidence(facts, compared), { required: true, classification: compared.classification });
}

// path_class_overrides: the one version change's package, datasource and update
// type, in the overridden path class. It lifts only the path reason.
function pathOverrideFor(change, cls, config) {
  if (!change || !change.package) return null;
  return (config.path_class_overrides || []).find((o) => o.path_class === cls && ruleMatches(o, change.package, change.datasource, change.update)) || null;
}

function checkR2(facts, ctx, config) {
  if (!facts.files) return check('R2', 'not_run', { compared: 'files not read' }, { required: true });
  const files = facts.files.items || [];
  const classes = Array.from(new Set(files.map((f) => pathClass(f.filename))));
  const additions = files.reduce((n, f) => n + (f.additions || 0), 0);
  const deletions = files.reduce((n, f) => n + (f.deletions || 0), 0);
  const singleLine = files.length === 1 && additions === 1 && deletions === 1 && ctx.changes.length === 1 && ctx.changes[0].versionOnly;
  const compared = {
    files: files.map((f) => ({ path: f.filename, class: pathClass(f.filename), additions: f.additions, deletions: f.deletions })),
    single_version_line: singleLine,
    path_classes: classes,
  };
  const override = singleLine && classes.length === 1 && classes[0] !== 'apps' ? pathOverrideFor(ctx.changes[0], classes[0], config) : null;
  if (override) compared.path_class_override = override;
  const ok = singleLine && classes.length === 1 && (classes[0] === 'apps' || !!override);
  return check('R2', ok ? 'pass' : 'flag', filesEvidence(facts, compared), { required: true, path_classes: classes, single_version_line: singleLine, path_class_override: !!override });
}

function ruleMatches(rule, pkg, datasource, update) {
  if (rule.package && rule.package !== pkg) return false;
  if (rule.datasource && rule.datasource !== datasource) return false;
  if (rule.update_types.length && !rule.update_types.includes(update)) return false;
  return true;
}

function packagesOf(ctx) {
  const out = [];
  for (const c of versionChanges(ctx.changes)) {
    if (c.package) out.push({ package: c.package, datasource: c.datasource, update: c.update, from: c.from, to: c.to });
  }
  for (const r of ctx.table) {
    if (!out.some((p) => p.package === r.package)) {
      out.push({ package: r.package, datasource: /helm/i.test(r.type) ? 'helm' : null, update: r.update, from: r.from, to: r.to });
    }
  }
  return out;
}

function checkR3(facts, ctx, config) {
  const pkgs = packagesOf(ctx);
  const gated = [];
  for (const p of pkgs) {
    const rule = config.gated.find((r) => ruleMatches(r, p.package, p.datasource, p.update));
    if (rule) gated.push({ package: p.package, update: p.update, rule });
  }
  const dash = facts.dashboard ? parseDashboard(facts.dashboard.body) : null;
  const branch = facts.pr.head_ref;
  const dashboardState = !dash ? 'not read'
    : dash.open.includes(branch) ? 'open'
      : dash.pending.includes(branch) ? 'pending approval'
        : dash.closed.includes(branch) ? 'closed' : 'not listed';
  const compared = {
    packages: pkgs.map((p) => `${p.package} (${p.datasource || 'unknown'}, ${p.update})`),
    gated: gated.map((g) => ({ package: g.package, update: g.update, rule: g.rule })),
    dashboard: { url: facts.dashboard ? facts.dashboard.url : null, etag: facts.dashboard ? facts.dashboard.etag : null, branch_state: dashboardState },
  };
  if (pkgs.length === 0) return check('R3', 'not_run', configEvidence(facts, compared), { required: ctx.isRenovate });
  return check('R3', gated.length ? 'flag' : 'pass', configEvidence(facts, compared), { required: ctx.isRenovate });
}

function evaluateKubeVersion(entry, cluster) {
  if (!cluster || !cluster.gitVersion) return { result: 'not_run', reason: 'cluster version not read' };
  if (!entry.kubeVersion) return { result: 'pass', reason: 'chart declares no kubeVersion' };
  const ok = satisfies(cluster.gitVersion, entry.kubeVersion);
  if (ok === null) return { result: 'not_run', reason: `unparsable constraint ${entry.kubeVersion}` };
  return { result: ok ? 'pass' : 'fail' };
}

function checkR4(facts, ctx) {
  const charts = ctx.changes.filter((c) => c.kind === 'chart' && c.to);
  if (charts.length === 0) return check('R4', 'not_run', { compared: 'not applicable: no chart version in the diff' }, { required: false });
  const per = [];
  for (const c of charts) {
    const key = `${c.package}@${c.to}`;
    const fact = (facts.charts || {})[key];
    if (!fact || fact.error) {
      per.push({ chart: key, result: 'not_run', reason: fact ? fact.error : 'index not read', source_url: fact && fact.url });
      continue;
    }
    if (!fact.found) {
      per.push({ chart: key, result: 'not_run', reason: 'version not in index', source_url: fact.url, etag: fact.etag });
      continue;
    }
    const r = evaluateKubeVersion(fact, facts.cluster);
    per.push({ chart: key, result: r.result, reason: r.reason, kubeVersion: fact.kubeVersion, cluster: facts.cluster && facts.cluster.gitVersion, source_url: fact.url, etag: fact.etag });
  }
  const order = ['fail', 'not_run', 'flag', 'pass'];
  const worst = per.slice().sort((a, b) => order.indexOf(a.result) - order.indexOf(b.result))[0];
  const evidence = {
    source_url: worst.source_url || null,
    etag_or_sha: worst.etag || null,
    compared: { charts: per, cluster_source: facts.cluster ? facts.cluster.url : null },
  };
  if (worst.result !== 'not_run' && !(facts.cluster && facts.cluster.gitVersion)) return check('R4', 'not_run', evidence, { required: true });
  return check('R4', worst.result, evidence, { required: true });
}

function checkR5(facts, ctx, config) {
  const pkgs = packagesOf(ctx);
  const violations = [];
  for (const p of pkgs) {
    for (const cap of config.caps) {
      if (cap.package === p.package && p.to && compareVersions(p.to.replace(/^v/, ''), cap.below.replace(/^v/, '')) >= 0) {
        violations.push({ package: p.package, rule: `below ${cap.below}`, to: p.to });
      }
    }
    if (config.one_minor_per_pr.includes(p.package) && p.from && p.to) {
      const a = parseVersion(p.from);
      const b = parseVersion(p.to);
      if (a && b && (a.nums[0] !== b.nums[0] || b.nums[1] - a.nums[1] > 1)) {
        violations.push({ package: p.package, rule: 'one minor per PR', from: p.from, to: p.to });
      }
    }
    for (const g of config.groups) {
      if (g.packages.includes(p.package) && facts.pr.head_ref !== g.branch) {
        violations.push({ package: p.package, rule: `group ${g.name} must come from ${g.branch}`, branch: facts.pr.head_ref });
      }
    }
  }
  const names = pkgs.map((p) => p.package).concat((facts.files ? facts.files.items : []).map((f) => f.filename));
  for (const removed of config.removed) {
    if (names.some((n) => String(n).toLowerCase().includes(String(removed).toLowerCase()))) {
      violations.push({ package: removed, rule: 'removed from this cluster; any reappearance is flagged' });
    }
  }
  const compared = { packages: pkgs.map((p) => p.package), violations };
  if (pkgs.length === 0 && violations.length === 0 && ctx.isRenovate) return check('R5', 'not_run', configEvidence(facts, compared), { required: true });
  return check('R5', violations.length ? 'fail' : 'pass', configEvidence(facts, compared), { required: true });
}

function checkR6(facts, ctx, config) {
  if (!ctx.isRenovate) return check('R6', 'not_run', { compared: 'not applicable: not a Renovate PR' }, { required: false });
  const notes = extractReleaseNotes(facts.pr.body);
  if (notes === null) {
    return check('R6', 'pass', prEvidence(facts, { release_notes: 'none in the PR body', hits: [] }), { required: true });
  }
  const lower = notes.toLowerCase();
  const hits = config.release_note_keywords.filter((k) => lower.includes(String(k).toLowerCase()));
  return check('R6', hits.length ? 'flag' : 'pass', prEvidence(facts, { release_notes_chars: notes.length, hits }), { required: true });
}

function checkR7(facts) {
  const pr = facts.pr;
  if (pr.mergeable === undefined && pr.mergeable_state === undefined) {
    return check('R7', 'not_run', prEvidence(facts, 'PR detail not read'), { required: false, informational: true });
  }
  const ageDays = facts.now && pr.created_at ? Math.floor((Date.parse(facts.now) - Date.parse(pr.created_at)) / 86400000) : null;
  const compared = { mergeable: pr.mergeable, mergeable_state: pr.mergeable_state, draft: !!pr.draft, age_days: ageDays };
  const ok = pr.mergeable !== false && !pr.draft && pr.mergeable_state !== 'dirty';
  return check('R7', ok ? 'pass' : 'flag', prEvidence(facts, compared), { required: false, informational: true });
}

function checkR8(facts, ctx) {
  const imgs = ctx.changes.filter((c) => c.kind === 'image' && c.image);
  if (imgs.length === 0) return check('R8', 'not_run', { compared: 'not applicable: no image in the diff' }, { required: false });
  const per = imgs.map((c) => {
    const key = imageKey(c.image);
    const fact = (facts.images || {})[key];
    if (!fact || fact.error) return { image: key, result: 'not_run', reason: fact ? fact.error : 'registry not read', source_url: fact && fact.url };
    return { image: key, result: fact.amd64 ? 'pass' : 'fail', platform: fact.platform || null, source_url: fact.url, digest: fact.digest };
  });
  const order = ['fail', 'not_run', 'pass'];
  const worst = per.slice().sort((a, b) => order.indexOf(a.result) - order.indexOf(b.result))[0];
  return check('R8', worst.result, { source_url: worst.source_url || null, etag_or_sha: worst.digest || null, compared: { images: per } }, { required: true });
}

function compilePatterns(patterns) {
  const out = [];
  let invalid = 0;
  for (const raw of patterns || []) {
    const p = String(raw).trim();
    if (!p || p.startsWith('#')) continue;
    const m = p.match(/^\/(.+)\/([gimsuy]*)$/);
    if (m) {
      try {
        out.push(new RegExp(m[1], m[2].includes('i') ? m[2] : `${m[2]}i`));
      } catch (e) {
        invalid++;
      }
    } else {
      out.push(p.toLowerCase());
    }
  }
  return { list: out, invalid };
}

function countMatches(text, compiled) {
  const lower = text.toLowerCase();
  let n = 0;
  for (const p of compiled) {
    if (typeof p === 'string' ? lower.includes(p) : p.test(text)) n++;
  }
  return n;
}

function checkR9(facts, ctx) {
  if (ctx.isRenovate) return check('R9', 'not_run', { compared: 'not applicable: Renovate PR' }, { required: false });
  const compiled = compilePatterns(facts.patterns);
  if (!facts.files) return check('R9', 'not_run', { compared: 'files not read' }, { required: true });
  if (compiled.list.length === 0) return check('R9', 'not_run', filesEvidence(facts, { reason: 'no deny-list patterns loaded' }), { required: true });
  const hitFiles = [];
  let total = 0;
  for (const f of facts.files.items || []) {
    const added = String(f.patch || '').split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n');
    const n = countMatches(`${f.filename}\n${added}`, compiled.list);
    if (n) {
      hitFiles.push(f.filename);
      total += n;
    }
  }
  total += countMatches(`${facts.pr.title || ''}\n${facts.pr.body || ''}`, compiled.list);
  const unpatched = (facts.files.items || []).filter((f) => typeof f.patch !== 'string').map((f) => f.filename);
  // Deny-list values are never echoed: only counts and file paths.
  const compared = { patterns: compiled.list.length, invalid_patterns: compiled.invalid, matched_patterns: total, files_with_matches: hitFiles, files_without_patch: unpatched };
  if (total > 0) return check('R9', 'fail', filesEvidence(facts, compared), { required: true });
  if (unpatched.length) return check('R9', 'not_run', filesEvidence(facts, compared), { required: true });
  return check('R9', 'pass', filesEvidence(facts, compared), { required: true });
}

// ---------------------------------------------------------------- verdict

function isDeepReviewPackage(pkg, config) {
  return config.deep_review_packages.includes(pkg);
}

function touchesCrds(facts, ctx) {
  const files = facts.files ? facts.files.items : [];
  if (files.some((f) => /crd/i.test(f.filename))) return true;
  return ctx.changes.some((c) => /kind:\s*CustomResourceDefinition|crds?\.ya?ml/i.test(`${c.old_line || ''}\n${c.new_line || ''}`))
    || files.some((f) => /^[+-].*kind:\s*CustomResourceDefinition/m.test(String(f.patch || '')));
}

// The dependants config lists for the PR's packages, in package order.
function dependantsOf(ctx, config) {
  const out = [];
  for (const pkg of Array.from(new Set(packagesOf(ctx).map((p) => p.package)))) {
    for (const d of (config.dependants || {})[pkg] || []) out.push(Object.assign({ package: pkg }, d));
  }
  return out;
}

// Floors from review_floor_packages and dependant floors: [{floor, reason}].
function floorsOf(ctx, config, dependants) {
  const pkgs = Array.from(new Set(packagesOf(ctx).map((p) => p.package)));
  const out = pkgs.filter((p) => (config.review_floor_packages || []).includes(p))
    .map((p) => ({ floor: 'review', reason: `floor review: ${p} is never low-risk` }));
  for (const d of dependants) {
    if (d.floor) out.push({ floor: d.floor, reason: `floor ${d.floor}: dependant ${d.id} of ${d.package}` });
  }
  return out;
}

// First matching rule wins: blocked, deep-review, review, low-risk. A floor
// joins the reasons at its own level, so it can only make a verdict worse.
function verdictFor(checks, facts, ctx, config, floors) {
  const by = {};
  for (const c of checks) by[c.id] = c;
  const floorReasons = (level) => (floors || []).filter((f) => f.floor === level).map((f) => f.reason);
  const reasons = [];
  for (const id of ['R4', 'R5', 'R8', 'R9']) {
    if (by[id].result === 'fail') reasons.push(`${id} fail`);
  }
  if (reasons.length) return { verdict: 'blocked', reasons };

  if (by.R3.result === 'flag') reasons.push('R3 gated package (Dependency Dashboard approval)');
  const pkgs = Array.from(new Set(packagesOf(ctx).map((p) => p.package)));
  const special = pkgs.filter((p) => isDeepReviewPackage(p, config));
  if (special.length) reasons.push(`deep-review package: ${special.join(', ')}`);
  reasons.push(...floorReasons('deep-review'));
  if (touchesCrds(facts, ctx)) reasons.push('touches CRDs');
  const apiMoves = ctx.changes.filter((c) => c.kind === 'api');
  if (apiMoves.length) {
    reasons.push(`API version change: ${apiMoves.map((c) => `${c.group} ${c.from.split('/').pop()} -> ${c.to.split('/').pop()}`).join(', ')}`);
  }
  const classes = (facts.files ? facts.files.items : []).map((f) => pathClass(f.filename));
  if (classes.includes('clusters') || classes.includes('gotk')) reasons.push('touches clusters/ or gotk-components');
  if (reasons.length) return { verdict: 'deep-review', reasons };

  if (by.R1.result === 'flag') reasons.push('R1 diff and Renovate table disagree');
  if (by.R2.result === 'flag') reasons.push(`R2 not a single version line in apps/ (${by.R2.path_classes.join(', ')})`);
  if (by.R6.result === 'flag') reasons.push(`R6 release-note keywords: ${(by.R6.evidence.compared.hits || []).join(', ')}`);
  const notRun = checks.filter((c) => c.required && c.result === 'not_run').map((c) => c.id);
  if (notRun.length) reasons.push(`required checks not run: ${notRun.join(', ')}`);
  reasons.push(...floorReasons('review'));
  if (reasons.length) return { verdict: 'review', reasons };

  const lowRiskType = by.R1.result === 'pass' && config.low_risk_update_types.includes(by.R1.classification);
  const kinds = versionChanges(ctx.changes);
  const imageOk = (c) => pathClass(c.file) === 'apps' || by.R2.path_class_override === true;
  const kindOk = kinds.length > 0 && kinds.every((c) => (c.kind === 'image' && imageOk(c)) || c.kind === 'chart');
  const required = (id) => !by[id].required || by[id].result === 'pass';
  const clear = by.R2.result === 'pass' && by.R3.result === 'pass' && by.R5.result === 'pass' && by.R6.result === 'pass' && required('R4') && required('R8');
  if (ctx.isRenovate && lowRiskType && kindOk && clear) return { verdict: 'low-risk', reasons: ['all low-risk conditions hold'] };
  return { verdict: 'review', reasons: ['low-risk conditions not all met'] };
}

function buildContext(facts, config) {
  const login = facts.pr.user_login;
  const isRenovate = config.renovate_logins.includes(login);
  const table = isRenovate ? parseRenovateTable(facts.pr.body) : [];
  const changes = extractChanges(facts.files ? facts.files.items : [], table);
  return { isRenovate, table, changes };
}

// A PR from anyone but Renovate is triaged by hand. Only R9 runs: a hit is
// blocked; otherwise the verdict is human, recorded finalised. If R9 couldn't
// run, the verdict is still human but left unfinalised, so a later ruleset
// checks it again.
function evaluateHuman(facts, ctx, config) {
  const verdict = (config && config.nonrenovate_verdict) || 'human';
  const skipped = (id) => check(id, 'not_run', { compared: 'not applicable: not a Renovate PR (triaged by hand)' }, { required: false });
  const checks = CHECK_IDS.map((id) => (id === 'R9' ? checkR9(facts, ctx) : skipped(id))).map(finalize);
  const r9 = checks.find((c) => c.id === 'R9');
  if (r9.result === 'fail') return { verdict: 'blocked', reasons: ['R9 fail'], checks, dependants: [], finalise: false };
  if (r9.result === 'pass') return { verdict, reasons: ['not a Renovate PR: triaged by hand'], checks, dependants: [], finalise: true };
  return { verdict, reasons: ['not a Renovate PR: triaged by hand', 'R9 not run: left unfinalised'], checks, dependants: [], finalise: false };
}

function evaluate(facts, config) {
  const ctx = buildContext(facts, config);
  if (!ctx.isRenovate) return evaluateHuman(facts, ctx, config);
  const checks = [
    checkR1(facts, ctx),
    checkR2(facts, ctx, config),
    checkR3(facts, ctx, config),
    checkR4(facts, ctx),
    checkR5(facts, ctx, config),
    checkR6(facts, ctx, config),
    checkR7(facts),
    checkR8(facts, ctx),
    checkR9(facts, ctx),
  ];
  // R11: this PR's render requests, and what has been rendered for them.
  const renderRequests = planRenderRequests(facts, ctx, config);
  const r11 = r11Summary(r11Results(facts.render_rows, renderRequests, facts.r11_cache), config.r11_mode);
  checks.push(checkR11(r11));
  checks.forEach(finalize);
  const dependants = dependantsOf(ctx, config);
  const v = applyR11(verdictFor(checks, facts, ctx, config, floorsOf(ctx, config, dependants)), r11);
  // Dependants go into the reasons, which every row stores (carried or not),
  // so the review sees what outside the repo to check.
  const reasons = v.reasons.concat(dependants.map((d) => `dependant ${d.id} (${d.where}): ${d.check}`));
  return {
    verdict: v.verdict,
    reasons,
    checks,
    dependants: dependants.map((d) => ({ id: d.id, where: d.where, check: d.check })),
    finalise: false,
    render_requests: renderRequests.filter((q) => q.queue),
    r11,
  };
}

// Fetches the non-GitHub facts one PR needs, then evaluates it.
async function triagePR(http, facts, config, caches) {
  const ctx = buildContext(facts, config);
  if (!ctx.isRenovate) return evaluate(facts, config);
  const external = await gatherExternalFacts(http, ctx.changes, config, caches);
  external.hr_files = await fetchHelmReleaseFiles(http, facts, ctx.changes, caches);
  return evaluate(Object.assign({}, facts, external), config);
}

// Compares a new result with the latest verdict row for the same head SHA:
// previous = {id, verdict, results: [{id, result}]}, where id is the full row
// (a carried row's own carried_from). Same verdict and the same result for every
// check: a carried row, which stores no checks and points at that full row.
// Anything else: a full row.
function carryForward(result, previous) {
  const full = { carried_from: null, checks: result.checks };
  if (!previous || !previous.id || previous.verdict !== result.verdict || !Array.isArray(previous.results)) return full;
  const before = {};
  for (const c of previous.results) before[c.id] = c.result;
  const now = result.checks.map((c) => [c.id, c.result]);
  if (Object.keys(before).length !== now.length) return full;
  if (!now.every(([id, r]) => before[id] === r)) return full;
  return { carried_from: previous.id, checks: null };
}

function newCaches() {
  return { index: {}, image: {}, tokens: {}, files: {} };
}

// A synthetic chart that no cluster satisfies. A run whose control does not
// come back `fail` is marked broken.
function negativeControl(cluster, config) {
  const constraint = (config && config.negative_control_kube_version) || '>=99';
  const r = evaluateKubeVersion({ kubeVersion: constraint }, cluster);
  return finalize(check('negative_control', r.result, {
    source_url: cluster ? cluster.url : null,
    etag_or_sha: cluster ? cluster.etag_or_sha : null,
    compared: { kubeVersion: constraint, cluster: cluster ? cluster.gitVersion || null : null, reason: r.reason || null },
  }));
}

// Picks PRs to triage: open, not draft, head_sha not yet seen, oldest first,
// capped per run. A capped or failed list keeps no ETag, so the next run refetches.
function selectPRs(lists, seen, config) {
  const seenSet = new Set(seen || []);
  const candidates = [];
  const etags = {};
  for (const l of lists) {
    const r = l.response || {};
    if (r.statusCode === 304) {
      etags[l.repo] = l.previous_etag || null;
      continue;
    }
    if (r.statusCode !== 200 || !Array.isArray(r.body)) {
      throw new Error(`listing PRs for ${l.repo} failed: HTTP ${r.statusCode}`);
    }
    etags[l.repo] = header(r.headers, 'etag');
    for (const pr of r.body) {
      if (pr.draft) continue;
      // The merger's revert PRs take the revert path, not R1-R11.
      if (isRevertPr(pr, config)) continue;
      const key = `${l.repo}#${pr.number}@${pr.head.sha}`;
      if (seenSet.has(key)) continue;
      candidates.push({ repo: l.repo, number: pr.number, head_sha: pr.head.sha, created_at: pr.created_at });
    }
  }
  candidates.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
  const selected = candidates.slice(0, config.per_run_cap);
  if (candidates.length > selected.length) {
    for (const c of candidates.slice(config.per_run_cap)) etags[c.repo] = null;
  }
  return { selected, etags, candidates: candidates.length };
}

// ------------------------------------------- R11: rendered-chart diff

// flux diff can't see what a chart renders. For each HelmRelease chart bump
// the poll queues a render request; the triage-render CronJob renders the old
// and new chart with the repo's values and stores both; the poll classifies
// them here. shadow: the result is shown, and the verdict ignores it. on: a
// result can only raise the verdict.
const R11_MODES = ['shadow', 'on'];
const R11_LEVELS = ['clean', 'review', 'deep-review'];
const RENDER_STATUSES = ['pending', 'done', 'failed', 'unsupported'];
const RENDER_SOURCE = 'postgres:triage.renders';
// The error codes the poll and the render job write, as `<code>` or
// `<code>: <detail>`. Only the code's text reaches a comment.
const RENDER_ERRORS = {
  'not-in-helm-index': 'chart has no helm_index entry',
  'oci-source': 'OCI chart source',
  'bad-request': 'request failed validation',
  'fetch-failed': 'HelmRelease file not read',
  'helmrelease-not-found': 'HelmRelease not found at the head commit',
  'cluster-unread': 'cluster version not read',
  'values-from': 'HelmRelease uses valuesFrom',
  'post-renderers': 'HelmRelease uses postRenderers',
  'pull-failed': 'chart pull failed',
  'show-failed': 'chart metadata not read',
  'template-failed': 'old chart failed to render',
  'new-template-failed': 'new chart failed to render',
  'too-large': 'render over 8 MiB',
  'db-failed': 'render not stored',
  'render-failed': 'render failed',
  'renders-not-read': 'renders not read',
};
// Dropped before comparing: they move on every chart bump.
const RENDER_NOISE_LABELS = ['helm.sh/chart', 'app.kubernetes.io/version', 'chart'];
const RENDER_POD_TEMPLATE = {
  Deployment: ['spec', 'template'],
  StatefulSet: ['spec', 'template'],
  DaemonSet: ['spec', 'template'],
  ReplicaSet: ['spec', 'template'],
  ReplicationController: ['spec', 'template'],
  Job: ['spec', 'template'],
  CronJob: ['spec', 'jobTemplate', 'spec', 'template'],
  Pod: ['spec'],
};
const APP_VERSION_TAG = '<app-version>';

function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

const stripV = (s) => String(s === undefined || s === null ? '' : s).replace(/^v/, '');

// An image whose tag is the chart's appVersion (with or without a leading v)
// gets a fixed tag, so a tag that moves exactly old appVersion -> new
// appVersion compares equal.
function appVersionImage(ref, appVersion) {
  if (typeof ref !== 'string' || !appVersion) return ref;
  const at = ref.indexOf('@');
  const name = at >= 0 ? ref.slice(0, at) : ref;
  const colon = name.lastIndexOf(':');
  if (colon <= name.lastIndexOf('/')) return ref;
  if (stripV(name.slice(colon + 1)) !== stripV(appVersion)) return ref;
  return `${name.slice(0, colon + 1)}${APP_VERSION_TAG}${at >= 0 ? ref.slice(at) : ''}`;
}

function renderKey(d) {
  const m = (d && d.metadata) || {};
  return `${d.apiVersion || ''}/${d.kind || ''}/${m.namespace || ''}/${m.name || ''}`;
}

// A copy of one rendered object without the noise. peer, when given, is the
// same object from the other render, {doc, appVersion}: a label or annotation
// whose value is this side's appVersion and, at the same key, the peer's
// appVersion (with or without a leading v) is dropped, whatever its key.
function normaliseRender(doc, appVersion, peer) {
  const out = JSON.parse(JSON.stringify(doc));
  const peerApp = peer ? peer.appVersion : null;
  const isApp = (v, app) => typeof v === 'string' && !!app && stripV(v) === stripV(app);
  const dropMoves = (map, peerMap) => {
    if (!peerMap || typeof peerMap !== 'object') return;
    for (const k of Object.keys(map)) if (isApp(map[k], appVersion) && isApp(peerMap[k], peerApp)) delete map[k];
  };
  const walk = (o, p) => {
    if (Array.isArray(o)) { o.forEach((x, i) => walk(x, Array.isArray(p) ? p[i] : undefined)); return; }
    if (!o || typeof o !== 'object') return;
    const q = p && typeof p === 'object' && !Array.isArray(p) ? p : {};
    const md = o.metadata;
    if (md && typeof md === 'object' && !Array.isArray(md)) {
      const pmd = q.metadata && typeof q.metadata === 'object' ? q.metadata : {};
      if (md.labels && typeof md.labels === 'object') {
        for (const l of RENDER_NOISE_LABELS) delete md.labels[l];
        dropMoves(md.labels, pmd.labels);
        if (!Object.keys(md.labels).length) delete md.labels;
      }
      if (md.annotations && typeof md.annotations === 'object') {
        for (const k of Object.keys(md.annotations)) if (k.startsWith('checksum/')) delete md.annotations[k];
        dropMoves(md.annotations, pmd.annotations);
        if (!Object.keys(md.annotations).length) delete md.annotations;
      }
    }
    for (const [k, v] of Object.entries(o)) {
      if (k === 'image' && typeof v === 'string') o[k] = appVersionImage(v, appVersion);
      else walk(v, q[k]);
    }
  };
  walk(out, peer ? peer.doc : undefined);
  return out;
}

function getPath(o, path) {
  let cur = o;
  for (const k of path) cur = cur && typeof cur === 'object' ? cur[k] : undefined;
  return cur;
}

function imagesIn(o, acc) {
  const out = acc || new Set();
  if (Array.isArray(o)) o.forEach((x) => imagesIn(x, out));
  else if (o && typeof o === 'object') {
    for (const [k, v] of Object.entries(o)) {
      if (k === 'image' && typeof v === 'string') out.add(v);
      else imagesIn(v, out);
    }
  }
  return out;
}

function withoutImages(o) {
  if (Array.isArray(o)) return o.map(withoutImages);
  if (!o || typeof o !== 'object') return o;
  const out = {};
  for (const [k, v] of Object.entries(o)) if (!(k === 'image' && typeof v === 'string')) out[k] = withoutImages(v);
  return out;
}

function withoutPath(o, path) {
  const out = JSON.parse(JSON.stringify(o));
  let cur = out;
  for (let i = 0; i < path.length - 1; i++) {
    cur = cur && typeof cur === 'object' ? cur[path[i]] : undefined;
  }
  if (cur && typeof cur === 'object') delete cur[path[path.length - 1]];
  return out;
}

function servicePorts(spec) {
  return (Array.isArray((spec || {}).ports) ? spec.ports : []).map((p) => ({
    port: p.port === undefined ? null : p.port,
    targetPort: p.targetPort === undefined ? null : p.targetPort,
    protocol: p.protocol || 'TCP',
    nodePort: p.nodePort === undefined ? null : p.nodePort,
  })).map(canon).sort();
}

const renderKind = (k) => (/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(String(k)) ? String(k) : 'object');

// classifyRender(oldDocs, newDocs, {oldAppVersion, newAppVersion}): the two
// renders as arrays of objects (null for a side that failed to render).
// Returns {level: clean | review | deep-review, findings: [text], docs}. A
// finding names kinds and counts only, never a rendered value: they reach a
// public comment.
function classifyRender(oldDocs, newDocs, opts) {
  const o = opts || {};
  const counts = {};
  const levels = {};
  const note = (level, text) => {
    counts[text] = (counts[text] || 0) + 1;
    levels[text] = level;
  };
  const finish = (docs) => {
    const texts = Object.keys(counts).sort((a, b) => R11_LEVELS.indexOf(levels[b]) - R11_LEVELS.indexOf(levels[a]) || (a < b ? -1 : a > b ? 1 : 0));
    const level = texts.reduce((l, t) => (R11_LEVELS.indexOf(levels[t]) > R11_LEVELS.indexOf(l) ? levels[t] : l), 'clean');
    return { level, findings: texts.map((t) => (counts[t] > 1 ? `${t} (${counts[t]})` : t)), docs };
  };
  const oldOk = Array.isArray(oldDocs);
  const newOk = Array.isArray(newDocs);
  if (!oldOk || !newOk) {
    note('review', !newOk && oldOk ? 'new chart failed to render' : oldOk || newOk ? 'old chart failed to render' : 'neither chart rendered');
    return finish({ old: oldOk ? oldDocs.length : null, new: newOk ? newDocs.length : null });
  }
  const raw = (docs) => {
    const m = new Map();
    for (const d of docs) if (d && typeof d === 'object' && !Array.isArray(d) && d.kind) m.set(renderKey(d), d);
    return m;
  };
  // Each object is normalised against the same object in the other render.
  const index = (mine, theirs, app, theirApp) => {
    const m = new Map();
    for (const [k, d] of mine) m.set(k, normaliseRender(d, app, theirs.has(k) ? { doc: theirs.get(k), appVersion: theirApp } : null));
    return m;
  };
  const rawA = raw(oldDocs);
  const rawB = raw(newDocs);
  const a = index(rawA, rawB, o.oldAppVersion, o.newAppVersion);
  const b = index(rawB, rawA, o.newAppVersion, o.oldAppVersion);
  const kinds = (m) => new Set(Array.from(m.values()).map((d) => d.kind));
  const kindsA = kinds(a);
  const kindsB = kinds(b);
  for (const [k, d] of b) {
    if (a.has(k)) continue;
    if (d.kind === 'CustomResourceDefinition') note('deep-review', 'CRD added');
    else if (!kindsA.has(d.kind)) note('review', `kind added: ${renderKind(d.kind)}`);
    else note('review', `${renderKind(d.kind)} added`);
  }
  for (const [k, d] of a) {
    if (b.has(k)) continue;
    if (d.kind === 'CustomResourceDefinition') note('deep-review', 'CRD removed');
    else if (!kindsB.has(d.kind)) note('review', `kind removed: ${renderKind(d.kind)}`);
    else note('review', `${renderKind(d.kind)} removed`);
  }
  for (const [k, nd] of b) {
    const od = a.get(k);
    if (!od || canon(od) === canon(nd)) continue;
    const kind = nd.kind;
    if (kind === 'CustomResourceDefinition') {
      note(canon(od.spec) !== canon(nd.spec) ? 'deep-review' : 'review', canon(od.spec) !== canon(nd.spec) ? 'CRD spec changed' : 'CRD metadata changed');
      continue;
    }
    if (kind === 'Service') {
      const os = od.spec || {};
      const ns = nd.spec || {};
      let hit = false;
      if ((os.type || 'ClusterIP') !== (ns.type || 'ClusterIP')) { note('deep-review', 'Service type changed'); hit = true; }
      if (canon(servicePorts(os)) !== canon(servicePorts(ns))) { note('deep-review', 'Service ports changed'); hit = true; }
      if (canon(os.selector || {}) !== canon(ns.selector || {})) { note('deep-review', 'Service selector changed'); hit = true; }
      if (!hit) note('review', 'Service changed');
      continue;
    }
    const tplPath = RENDER_POD_TEMPLATE[kind];
    if (tplPath) {
      const ot = getPath(od, tplPath);
      const nt = getPath(nd, tplPath);
      const before = imagesIn(ot);
      const added = Array.from(imagesIn(nt)).filter((im) => !before.has(im));
      for (let i = 0; i < added.length; i++) note('review', 'new image');
      if (canon(withoutImages(ot)) !== canon(withoutImages(nt))) note('review', `${renderKind(kind)} pod template changed`);
      if (canon(withoutPath(od, tplPath)) !== canon(withoutPath(nd, tplPath))) note('review', `${renderKind(kind)} changed`);
      continue;
    }
    note('review', `${renderKind(kind)} changed`);
  }
  return finish({ old: a.size, new: b.size });
}

const R11_FINDING = new RegExp('^(?:'
  + 'CRD (?:added|removed|spec changed|metadata changed)'
  + '|Service (?:type |ports |selector )?changed'
  + '|new image'
  + '|kind (?:added|removed): [A-Za-z][A-Za-z0-9]{0,63}'
  + '|[A-Za-z][A-Za-z0-9]{0,63} (?:added|removed|changed|pod template changed)'
  + '|(?:new|old) chart failed to render|neither chart rendered'
  + '|\\d+ releases? not rendered'
  + ')(?: \\(\\d+\\))?$');

function renderErrorCode(error) {
  const m = String(error || '').match(/^([a-z][a-z-]{0,40})(?::|$)/);
  return m && RENDER_ERRORS[m[1]] ? m[1] : 'render-failed';
}

// One request's R11 result. row is a triage.render_requests row as Start run
// returns it: {id, path, release, status, error, old: {digest, app_version} |
// null, new: ..., docs: {old, new} | null}. cached is the result the last plan
// stored for it under this ruleset; Start run leaves docs out when there is one.
function r11ForRequest(row, cached) {
  const r = row || {};
  const base = {
    id: Number.isInteger(r.id) ? r.id : null,
    path: r.path || null,
    release: r.release || null,
    status: RENDER_STATUSES.includes(r.status) ? r.status : null,
    old_digest: r.old && r.old.digest ? r.old.digest : null,
    new_digest: r.new && r.new.digest ? r.new.digest : null,
  };
  if (base.status === 'pending') return Object.assign(base, { state: 'pending' });
  if (cached && base.id !== null && cached.id === base.id && cached.status === base.status && R11_LEVELS.includes(cached.level)) {
    return Object.assign(base, { state: 'done', level: cached.level, findings: (cached.findings || []).slice() });
  }
  const code = renderErrorCode(r.error);
  const docs = r.docs || {};
  const classify = (oldDocs, newDocs) => {
    const c = classifyRender(oldDocs, newDocs, { oldAppVersion: r.old ? r.old.app_version : null, newAppVersion: r.new ? r.new.app_version : null });
    return Object.assign(base, { state: 'done', level: c.level, findings: c.findings });
  };
  if (base.status === 'done') {
    if (!Array.isArray(docs.old) || !Array.isArray(docs.new)) return Object.assign(base, { state: 'not_run', reason: 'renders-not-read' });
    return classify(docs.old, docs.new);
  }
  // The old chart rendered and the new one didn't: that is a finding, not a miss.
  if (base.status === 'failed' && code === 'new-template-failed' && r.old) {
    if (!Array.isArray(docs.old)) return Object.assign(base, { state: 'not_run', reason: 'renders-not-read' });
    return classify(docs.old, null);
  }
  return Object.assign(base, { state: 'not_run', reason: base.status ? code : 'render-failed' });
}

// The PR's R11 result from its per-request results.
function r11Summary(results, mode) {
  const list = results || [];
  const m = R11_MODES.includes(mode) ? mode : 'shadow';
  if (!list.length) return { mode: m, state: 'none', level: null, findings: [], reasons: [], results: [] };
  const done = list.filter((r) => r.state === 'done');
  const notRun = list.filter((r) => r.state === 'not_run');
  const reasons = Array.from(new Set(notRun.map((r) => r.reason || 'render-failed')));
  if (list.some((r) => r.state === 'pending')) return { mode: m, state: 'pending', level: null, findings: [], reasons, results: list };
  if (!done.length) return { mode: m, state: 'not_run', level: null, findings: [], reasons, results: list };
  const level = done.reduce((l, r) => (R11_LEVELS.indexOf(r.level) > R11_LEVELS.indexOf(l) ? r.level : l), 'clean');
  const findings = [];
  for (const r of done) for (const f of r.findings || []) if (!findings.includes(f)) findings.push(f);
  if (notRun.length) findings.push(`${notRun.length} ${notRun.length === 1 ? 'release' : 'releases'} not rendered`);
  return { mode: m, state: 'done', level, findings, reasons, results: list };
}

// The triage comment's R11 line. Fixed templates only.
function r11Line(summary) {
  if (!summary || summary.state === 'none') return null;
  const head = summary.mode === 'on' ? 'R11' : 'R11 (shadow, not used)';
  if (summary.state === 'pending') return `${head}: not run yet — render pending`;
  if (summary.state === 'not_run') {
    const why = Array.from(new Set((summary.reasons || []).map((c) => RENDER_ERRORS[c] || RENDER_ERRORS['render-failed'])));
    return `${head}: not run — ${why.join('; ') || RENDER_ERRORS['render-failed']}`;
  }
  const findings = (summary.findings || []).map((f) => (R11_FINDING.test(f) ? f : 'other finding'));
  return `${head}: ${summary.level} — ${findings.length ? findings.join('; ') : 'nothing beyond chart labels and the app version'}`;
}

// What a plan stores, so the next run can skip reading the renders again.
function r11Cache(summary, ruleset) {
  return {
    ruleset,
    mode: summary.mode,
    state: summary.state,
    level: summary.level,
    results: (summary.results || []).map((r) => ({
      id: r.id, path: r.path, release: r.release, status: r.status, state: r.state,
      level: r.level || null, findings: r.findings || [], reason: r.reason || null,
      old_digest: r.old_digest, new_digest: r.new_digest,
    })),
  };
}

function checkR11(summary) {
  const s = summary || r11Summary([], 'shadow');
  if (s.state === 'none') return check('R11', 'not_run', { compared: 'not applicable: no HelmRelease chart version in the diff' }, { required: false });
  const requests = s.results.map((r) => ({
    id: r.id, path: r.path, release: r.release, status: r.status, state: r.state,
    old_digest: r.old_digest, new_digest: r.new_digest, level: r.level || null, findings: r.findings || [], reason: r.reason || null,
  }));
  const compared = { mode: s.mode, state: s.state, level: s.level, findings: s.findings, requests };
  const extra = { required: false, shadow: s.mode === 'shadow', level: s.level };
  if (s.state !== 'done') {
    return check('R11', 'not_run', { compared, reason: s.state === 'pending' ? 'not run yet' : `not run: ${s.reasons.join(', ')}` }, extra);
  }
  const rendered = requests.filter((r) => r.state === 'done');
  const evidence = {
    source_url: `${RENDER_SOURCE}?request_id=${rendered.map((r) => r.id).join(',')}`,
    etag_or_sha: rendered.map((r) => `${r.id}:${r.old_digest || '-'}..${r.new_digest || '-'}`).join(','),
    compared,
  };
  return check('R11', s.level === 'clean' ? 'pass' : 'flag', evidence, extra);
}

// r11_mode on: a review or deep-review result raises the verdict, never
// lowers it. shadow, or no result: the verdict as it is.
function applyR11(v, summary) {
  if (!summary || summary.mode !== 'on' || summary.state !== 'done' || !R11_LEVELS.includes(summary.level) || summary.level === 'clean') return v;
  if (severity(v.verdict) >= severity(summary.level)) return v;
  const reasons = (v.reasons || []).filter((r) => r !== 'all low-risk conditions hold');
  return { verdict: summary.level, reasons: reasons.concat(`R11 rendered chart: ${summary.level}`) };
}

const RELEASE_NAME = /^[a-z0-9](?:[-a-z0-9.]{0,51}[a-z0-9])?$/;
const CHART_VERSION = /^v?[0-9][0-9A-Za-z.+_-]{0,63}$/;
const KUBE_VERSION = /^v?\d+\.\d+\.\d+[0-9A-Za-z.+_-]{0,32}$/;
const RENDER_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.ya?ml$/;

function rawFileUrl(repo, sha, path) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo)) || !SHA_RE.test(String(sha)) || !RENDER_PATH.test(String(path))) return null;
  if (/(^|\/)\.\.?(\/|$)/.test(String(path))) return null;
  return `https://raw.githubusercontent.com/${repo}/${sha}/${path}`;
}

// The render requests for one PR: one per HelmRelease chart version change,
// with release and namespace resolved the way Flux does. hr_files holds each
// HelmRelease file's text at the head commit (null when not read). An entry
// with queue false is not inserted: it has no release to key on, or a
// transient cause.
function planRenderRequests(facts, ctx, config) {
  const out = [];
  const seen = new Set();
  const charts = ctx.changes.filter((c) => c.kind === 'chart' && c.package && c.from && c.to);
  for (const c of charts) {
    const base = {
      repo: facts.repo, pr: facts.pr.number, head_sha: facts.pr.head_sha, path: c.file, chart: c.package,
      old_version: c.from, new_version: c.to, kube_version: (facts.cluster && facts.cluster.gitVersion) || null,
      release: null, namespace: null, helm_repo_url: null, status: null, error: null, queue: false,
    };
    const text = (facts.hr_files || {})[c.file];
    if (typeof text !== 'string') { out.push(Object.assign(base, { error: 'fetch-failed' })); continue; }
    const doc = manifestDocs(text).find((d) => d.kind === 'HelmRelease' && /^helm\.toolkit\.fluxcd\.io\//.test(String(d.apiVersion))
      && d.chart === c.package && d.version === c.to);
    if (!doc || !doc.name) { out.push(Object.assign(base, { error: 'helmrelease-not-found' })); continue; }
    if (!base.kube_version) { out.push(Object.assign(base, { error: 'cluster-unread' })); continue; }
    const ks = kustomizationFor(c.file, config);
    const namespace = doc.targetNamespace || (ks && ks.target_namespace) || doc.namespace || '';
    const release = doc.releaseName || (doc.targetNamespace ? `${doc.targetNamespace}-${doc.name}` : doc.name);
    const url = config.helm_index[c.package] || null;
    Object.assign(base, { release, namespace, helm_repo_url: url, status: 'pending', queue: true });
    if (!url) Object.assign(base, { status: 'unsupported', error: 'not-in-helm-index' });
    else if (/^oci:\/\//i.test(url) || doc.chartRef || doc.sourceKind === 'OCIRepository') Object.assign(base, { status: 'unsupported', error: 'oci-source' });
    else if (!/^https:\/\/[^\s'"`$\\]+$/.test(url) || !RELEASE_NAME.test(release) || !DNS_LABEL.test(namespace) || !PACKAGE_NAME.test(c.package)
      || !CHART_VERSION.test(c.from) || !CHART_VERSION.test(c.to) || !KUBE_VERSION.test(base.kube_version) || !rawFileUrl(facts.repo, facts.pr.head_sha, c.file)) {
      Object.assign(base, { status: 'unsupported', error: 'bad-request' });
    }
    const key = `${c.file}|${release}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(base);
  }
  return out;
}

// The per-request results for a PR: its stored requests, then any request
// this run planned that has no row yet.
function r11Results(rows, planned, cache) {
  const cached = (id) => ((cache && cache.results) || []).find((c) => c.id === id) || null;
  const results = (rows || []).map((row) => r11ForRequest(row, cached(row.id)));
  for (const p of planned || []) {
    if (p.queue && results.some((r) => r.path === p.path && r.release === p.release)) continue;
    const base = { id: null, path: p.path, release: p.release, status: p.status, old_digest: null, new_digest: null };
    results.push(Object.assign(base, p.queue && p.status === 'pending' ? { state: 'pending' } : { state: 'not_run', reason: p.error || 'render-failed' }));
  }
  if (!results.length && cache && Array.isArray(cache.results)) {
    for (const c of cache.results) if (c.id === null) results.push(Object.assign({}, c));
  }
  return results;
}

async function fetchHelmReleaseFiles(http, facts, changes, caches) {
  const out = {};
  for (const c of changes.filter((x) => x.kind === 'chart' && x.package && x.from && x.to)) {
    if (Object.prototype.hasOwnProperty.call(out, c.file)) continue;
    const url = rawFileUrl(facts.repo, facts.pr.head_sha, c.file);
    if (!url) { out[c.file] = null; continue; }
    if (!(url in caches.files)) {
      try {
        const r = await http({ method: 'GET', url, headers: { Accept: 'text/plain' } });
        caches.files[url] = r.statusCode === 200 ? bodyText(r.body) : null;
      } catch (e) {
        caches.files[url] = null;
      }
    }
    out[c.file] = caches.files[url];
  }
  return out;
}

// ------------------------------------- rules drift: renovate.json vs config.yaml
// config.yaml mirrors renovate.json by hand: gated <- dependencyDashboardApproval,
// caps and dashboard_caps <- allowedVersions, one_minor_per_pr <- separateMultipleMinor, groups <-
// groupName. deriveRenovateRules maps renovate.json to that shape;
// compareRules says where the two disagree. Advisory: no verdict reads it.

const DRIFT_RULE_KEYS = ['description', 'matchPackageNames', 'matchDatasources', 'matchUpdateTypes', 'matchManagers',
  'dependencyDashboardApproval', 'allowedVersions', 'separateMultipleMinor', 'groupName'];
const DRIFT_TOP_KEYS = ['$schema', 'packageRules'];
const DRIFT_SECTIONS = ['gated', 'caps', 'dashboard_caps', 'one_minor_per_pr', 'groups'];
const DRIFT_KINDS = ['missing-in-config', 'missing-in-renovate', 'unmappable'];
// The two files a PR must touch for its comment to get a drift line.
const DRIFT_FILES = ['renovate.json', 'apps/tools/n8n/triage/config.yaml'];
const DATASOURCE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const GROUP_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CAP_RE = /^<\s*v?(\d+(?:\.\d+){0,3})$/;
const BLOB_SHA = /^[0-9a-f]{40}$/;
// What an item may look like in a comment or an alert; anything else is "other item".
const DRIFT_ITEM_TEXT = /^(?:gated|caps|dashboard_caps|one_minor_per_pr|groups|packageRules|top-level) [A-Za-z0-9._/*@:+<>{},-]{1,120}$/;
const DRIFT_NOT_RUN = {
  'fetch-failed': 'renovate.json or config.yaml could not be read at this commit',
  'renovate-invalid': 'renovate.json does not parse at this commit',
  'config-invalid': 'config.yaml does not load at this commit',
};

// drift_ignore: renovate.json rules (by matcher set) or top-level keys that
// have no triage mirror on purpose. keys narrows a rule entry to those options.
function loadDriftIgnore(list) {
  return asList(list).map((e, i) => {
    const where = `drift_ignore[${i}]`;
    checkKeys(where, e, ['rule', 'top_level', 'keys', 'reason']);
    const hasRule = typeof e.rule === 'string' && e.rule.trim() !== '';
    const hasTop = typeof e.top_level === 'string' && e.top_level.trim() !== '';
    if (hasRule === hasTop) throw new Error(`config: ${where} needs exactly one of rule or top_level`);
    if (typeof e.reason !== 'string' || e.reason.trim() === '' || e.reason.length > 160 || /\n/.test(e.reason)) {
      throw new Error(`config: ${where} needs a one-line reason`);
    }
    const keys = asList(e.keys);
    if (hasTop && keys.length) throw new Error(`config: ${where} keys go with rule only`);
    if (!keys.every((k) => typeof k === 'string' && /^[A-Za-z][A-Za-z0-9]*$/.test(k))) throw new Error(`config: ${where} keys must be renovate.json option names`);
    return { rule: hasRule ? e.rule : null, top_level: hasTop ? e.top_level : null, keys, reason: e.reason };
  });
}

// A packageRule's stable identity: its match* keys and values, sorted. Not its
// position, and not its description.
function renovateRuleKey(rule) {
  const parts = Object.keys(rule).filter((k) => /^match[A-Z]/.test(k)).sort()
    .map((k) => `${k}=${asList(rule[k]).map(String).sort().join(',')}`);
  return parts.length ? parts.join(' ') : '(all packages)';
}

function ruleLabel(rule) {
  for (const k of ['matchPackageNames', 'matchDatasources', 'matchFileNames', 'matchManagers']) {
    const v = asList(rule[k]);
    if (v.length) return v.map(String).sort().join(',');
  }
  return '*';
}

function sortUpdateTypes(types) {
  const rank = (t) => (UPDATE_TYPES.includes(t) ? UPDATE_TYPES.indexOf(t) : UPDATE_TYPES.length);
  return Array.from(new Set(types)).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

const gatedKey = (g) => `${g.package || '*'}@${g.datasource || '*'}:${g.update_types.length ? sortUpdateTypes(g.update_types).join('+') : '*'}`;
const capKey = (c) => `${c.package}<${String(c.below).replace(/^v/, '')}`;
const groupKey = (name, packages) => `${name}{${Array.from(new Set(packages)).sort().join(',')}}`;

// renovate.json (text or parsed) -> the config's shape. Every entry names the
// rule and option it came from, so drift_ignore can match it. A key the
// mapping doesn't cover, or a matcher it can't express, is unmappable.
function deriveRenovateRules(renovateJson) {
  const doc = typeof renovateJson === 'string' ? JSON.parse(renovateJson) : renovateJson;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('renovate.json must be an object');
  const out = { gated: [], caps: [], one_minor_per_pr: [], groups: [], unmappable: [] };
  for (const k of Object.keys(doc)) {
    if (!DRIFT_TOP_KEYS.includes(k)) out.unmappable.push({ rule: null, top_level: k, option: k, key: k });
  }
  const rules = doc.packageRules === undefined ? [] : doc.packageRules;
  if (!Array.isArray(rules)) throw new Error('renovate.json packageRules must be a list');
  for (const r of rules) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      out.unmappable.push({ rule: '(not a rule)', top_level: null, option: 'packageRules', key: 'packageRules@*' });
      continue;
    }
    const rule = renovateRuleKey(r);
    const label = ruleLabel(r);
    const odd = (option) => out.unmappable.push({ rule, top_level: null, option, key: `${option}@${label}` });
    for (const k of Object.keys(r)) if (!DRIFT_RULE_KEYS.includes(k)) odd(k);
    const pk = asList(r.matchPackageNames);
    const ds = asList(r.matchDatasources);
    const ut = asList(r.matchUpdateTypes);
    let expressible = true;
    if (!pk.every((p) => typeof p === 'string' && PACKAGE_NAME.test(p))) { odd('matchPackageNames'); expressible = false; }
    if (!ds.every((d) => typeof d === 'string' && DATASOURCE_NAME.test(d))) { odd('matchDatasources'); expressible = false; }
    if (!ut.every((t) => UPDATE_TYPES.includes(t))) { odd('matchUpdateTypes'); expressible = false; }
    if (!expressible) continue;
    // matchManagers alone gives no datasource: the triage entry then matches any.
    const types = sortUpdateTypes(ut);
    if (r.dependencyDashboardApproval !== undefined) {
      if (r.dependencyDashboardApproval !== true) odd('dependencyDashboardApproval');
      else {
        for (const p of pk.length ? pk : [null]) {
          for (const d of ds.length ? ds : [null]) {
            out.gated.push({ package: p, datasource: d, update_types: types, rule, option: 'dependencyDashboardApproval' });
          }
        }
      }
    }
    // Caps, one-minor rules and groups are per package and for every update type.
    const perPackage = pk.length > 0 && ut.length === 0;
    if (r.allowedVersions !== undefined) {
      const m = typeof r.allowedVersions === 'string' ? r.allowedVersions.trim().match(CAP_RE) : null;
      if (!m || !perPackage) odd('allowedVersions');
      else for (const p of pk) out.caps.push({ package: p, below: m[1], rule, option: 'allowedVersions' });
    }
    if (r.separateMultipleMinor !== undefined) {
      if (r.separateMultipleMinor !== true || !perPackage) odd('separateMultipleMinor');
      else for (const p of pk) out.one_minor_per_pr.push({ package: p, rule, option: 'separateMultipleMinor' });
    }
    if (r.groupName !== undefined) {
      if (typeof r.groupName !== 'string' || !GROUP_NAME.test(r.groupName) || !perPackage) odd('groupName');
      else out.groups.push({ name: r.groupName, packages: pk.slice(), rule, option: 'groupName' });
    }
  }
  return out;
}

// Set comparison per section, order-insensitive. config is a loadConfig()
// result; its drift_ignore drops the renovate.json side it names.
function compareRules(derived, config) {
  const ignores = (config && config.drift_ignore) || [];
  const used = ignores.map(() => new Set());
  const ignored = (e) => {
    let hit = false;
    ignores.forEach((ig, i) => {
      const match = e.rule === null
        ? ig.top_level !== null && ig.top_level === e.top_level
        : ig.rule === e.rule && (ig.keys.length === 0 || ig.keys.includes(e.option));
      if (match) { used[i].add(e.option); hit = true; }
    });
    return hit;
  };
  const keep = (list) => (list || []).filter((e) => !ignored(e));
  const merged = (groups) => {
    const by = {};
    for (const g of groups) by[g.name] = (by[g.name] || []).concat(g.packages);
    return Object.keys(by).map((n) => groupKey(n, by[n]));
  };
  const sides = {
    gated: [keep(derived.gated).map(gatedKey), config.gated.map(gatedKey)],
    caps: [keep(derived.caps).map(capKey), config.caps.map(capKey)],
    dashboard_caps: [keep(derived.caps).map(capKey), asList(config.dashboard_caps).map(capKey)],
    one_minor_per_pr: [keep(derived.one_minor_per_pr).map((e) => e.package), config.one_minor_per_pr.slice()],
    groups: [merged(keep(derived.groups)), merged(config.groups)],
  };
  const items = [];
  for (const section of DRIFT_SECTIONS) {
    const [renovate, cfg] = sides[section].map((l) => new Set(l));
    for (const k of Array.from(renovate).sort()) if (!cfg.has(k)) items.push({ section, kind: 'missing-in-config', key: k });
    for (const k of Array.from(cfg).sort()) if (!renovate.has(k)) items.push({ section, kind: 'missing-in-renovate', key: k });
  }
  const odd = {};
  for (const e of keep(derived.unmappable)) odd[`${e.top_level ? 'top-level' : 'packageRules'} ${e.key}`] = e;
  for (const k of Object.keys(odd).sort()) {
    const e = odd[k];
    items.push({ section: e.top_level ? 'top-level' : 'packageRules', kind: 'unmappable', key: e.key });
  }
  // An entry that matched nothing (or a listed key that never came up) is stale.
  const unused = [];
  ignores.forEach((ig, i) => {
    const missing = ig.keys.filter((k) => !used[i].has(k));
    if (used[i].size === 0 || missing.length) unused.push(ig.top_level ? `top_level ${ig.top_level}` : `rule ${ig.rule}${missing.length ? ` (${missing.join(', ')})` : ''}`);
  });
  return { drift: items.length > 0, items, unused_ignores: unused };
}

const driftItemText = (it) => `${it.section} ${it.key}`;

// The triage comment's drift line. Fixed templates only.
function rulesDriftLine(d) {
  if (!d) return null;
  if (d.state !== 'done') return `Rules drift: not checked — ${DRIFT_NOT_RUN[d.reason] || DRIFT_NOT_RUN['fetch-failed']}`;
  if (!d.items.length) return 'Rules drift: none';
  const shown = d.items.slice(0, 3).map((it) => {
    const t = driftItemText(it);
    return DRIFT_ITEM_TEXT.test(t) ? `\`${t}\`` : 'other item';
  });
  return `Rules drift: ${d.items.length} item(s) — ${shown.join(', ')}${d.items.length > 3 ? '…' : ''}`;
}

function rulesFileUrl(repo, sha, path) {
  if (!DRIFT_FILES.includes(path) || !/^[\w.-]+\/[\w.-]+$/.test(String(repo)) || !SHA_RE.test(String(sha))) return null;
  return `https://raw.githubusercontent.com/${repo}/${sha}/${path}`;
}

function touchesRules(files) {
  return (Array.isArray(files) ? files : []).some((f) => f && (DRIFT_FILES.includes(f.filename) || DRIFT_FILES.includes(f.previous_filename)));
}

// A PR that changes either file: compare both as they are at its head.
// null for any other PR.
async function rulesDriftForPr(http, repo, sha, files, caches) {
  if (!touchesRules(files)) return null;
  const text = {};
  for (const p of DRIFT_FILES) {
    const url = rulesFileUrl(repo, sha, p);
    if (!url) return { state: 'not_run', reason: 'fetch-failed' };
    if (!(url in caches.files)) {
      try {
        const r = await http({ method: 'GET', url, headers: { Accept: 'text/plain' } });
        caches.files[url] = r.statusCode === 200 ? bodyText(r.body) : null;
      } catch (e) {
        caches.files[url] = null;
      }
    }
    if (typeof caches.files[url] !== 'string') return { state: 'not_run', reason: 'fetch-failed' };
    text[p] = caches.files[url];
  }
  let derived;
  let config;
  try { derived = deriveRenovateRules(text['renovate.json']); } catch (e) { return { state: 'not_run', reason: 'renovate-invalid' }; }
  try { config = loadConfig(text[DRIFT_FILES[1]]); } catch (e) { return { state: 'not_run', reason: 'config-invalid' }; }
  const r = compareRules(derived, config);
  return { state: 'done', drift: r.drift, items: r.items };
}

// The live check on the default branch, once per poll. prev is the
// rules-drift heartbeat row's detail; response is the contents API read of
// renovate.json (conditional on prev's ETag); config is the loaded config and
// configSha its hash. A new blob (or a new loaded config) is compared again.
// One alert per drifting (blob, config) pair, and one recovery once it clears.
// A failed read records drift null and never alerts.
function planRulesDrift(prev, response, config, configSha, now) {
  const p = prev && typeof prev === 'object' ? prev : {};
  const alerted = p.alerted && typeof p.alerted === 'object' && typeof p.alerted.key === 'string' ? { key: p.alerted.key, drift: p.alerted.drift === true } : null;
  const r = response || {};
  const body = r.body && typeof r.body === 'object' ? r.body : {};
  let detail;
  let fresh = false;
  if (r.statusCode === 304 && typeof p.drift === 'boolean' && p.config_sha === configSha && BLOB_SHA.test(String(p.sha))) {
    detail = { sha: p.sha, etag: p.etag || null, config_sha: configSha, drift: p.drift, items: p.items, keys: asList(p.keys) };
  } else if (r.statusCode === 200 && BLOB_SHA.test(String(body.sha)) && typeof body.content === 'string' && body.encoding === 'base64') {
    let result = null;
    try { result = compareRules(deriveRenovateRules(decodeBase64Utf8(body.content)), config); } catch (e) { result = null; }
    fresh = true;
    detail = {
      sha: body.sha,
      // No ETag kept for a file that didn't parse, so the next run reads it again.
      etag: result ? header(r.headers, 'etag') || null : null,
      config_sha: configSha,
      drift: result ? result.drift : null,
      items: result ? result.items.length : null,
      keys: result ? result.items.slice(0, 5).map(driftItemText) : [],
    };
  } else {
    detail = { sha: BLOB_SHA.test(String(p.sha)) ? p.sha : null, etag: null, config_sha: configSha, drift: null, items: null, keys: [] };
  }
  detail.alerted = alerted;
  const key = detail.sha ? `${detail.sha}.${configSha}` : null;
  let alert = null;
  if (detail.drift === true && !(alerted && alerted.key === key && alerted.drift)) {
    alert = { source: 'rules-drift', drift: true, items: detail.items, keys: detail.keys.slice(0, 5), sha: detail.sha.slice(0, 7), checked: now };
  } else if (detail.drift === false && alerted && alerted.drift) {
    alert = { source: 'rules-drift', drift: false, items: 0, keys: [], sha: detail.sha.slice(0, 7), checked: now };
  }
  return {
    detail,
    run: { sha: detail.sha, drift: detail.drift, items: detail.items, keys: detail.keys, fresh },
    alert,
    // Written to detail.alerted only after Home Assistant answers 2xx.
    alerted_next: alert ? { key, drift: alert.drift } : null,
  };
}

// ---------------------------------------------------------------- publish (write_mode labels)

// Each open PR gets one triage:<verdict> label, one triage comment and one
// commit status, all written by the GitHub App in the TriagePublishV01
// sub-workflow. planPublish turns what was read into the exact writes; it
// never writes anything itself.

// Escalation order. On one head SHA the automation only moves rightwards.
const SEVERITY = ['low-risk', 'review', 'deep-review', 'human', 'blocked'];
const STATUS_STATES = { 'low-risk': 'success', review: 'pending', 'deep-review': 'pending', human: 'pending', blocked: 'failure' };
const VERDICT_MEANING = {
  'low-risk': 'Low risk: this is the merge signal.',
  review: 'Needs a review: merge it, or escalate to deep-review.',
  'deep-review': 'Needs a deep review: merge it, or hand it to a person.',
  human: 'A person decides: merge it, or apply a merge label.',
  blocked: 'Blocked: no further action on this commit.',
};
const STATUS_DESCRIPTIONS = {
  'low-risk': 'low-risk: the merge signal',
  review: 'review: needs a review before merge',
  'deep-review': 'deep-review: needs a deep review before merge',
  human: 'human: a person decides',
  blocked: 'blocked: no further action on this commit',
};
// model_mode on: the App sets this label while a model outcome exists for the
// head's current payload. Managed like the verdict labels, so a person adding
// or removing it is a human override.
const MODEL_LABEL = 'triage:model-reviewed';
const LABEL_STYLES = {
  [MODEL_LABEL]: { color: '1d76db', description: 'PR triage: reviewed by the local model' },
  'triage:low-risk': { color: '0e8a16', description: 'PR triage: low risk, the merge signal' },
  'triage:review': { color: 'fbca04', description: 'PR triage: needs a review' },
  'triage:deep-review': { color: 'd93f0b', description: 'PR triage: needs a deep review' },
  'triage:human': { color: '5319e7', description: 'PR triage: a person decides' },
  'triage:blocked': { color: 'b60205', description: 'PR triage: blocked' },
};
// The publications.outcome values a plan can start with. Record publish turns
// publishing into published or failed.
const PUBLISH_SKIPS = ['unhealthy', 'closed', 'draft', 'no-verdict', 'no-app', 'label-events-incomplete', 'comments-incomplete', 'bad-input'];
// triage.runs.publish.
const RUN_PUBLISH = ['planned-only', 'skipped-unhealthy', 'no-op', 'published', 'redaction-hit', 'failed'];
const ACTION_TYPES = ['create_comment', 'edit_comment', 'set_status', 'ensure_label', 'remove_label', 'add_label', 'set_automerge_status'];
const MARKER_RE = /^<!-- pr-triage:v1 sha=([0-9a-f]{40}) ruleset=([A-Za-z0-9._-]{1,64}) verdict=([a-z-]+) -->/;
const RULESET_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const RATE_LIMIT_URL = 'https://api.github.com/rate_limit';

function publishMarker(sha, ruleset, verdict) {
  return `<!-- pr-triage:v1 sha=${sha} ruleset=${ruleset} verdict=${verdict} -->`;
}

function parseMarker(body) {
  const m = String(body || '').match(MARKER_RE);
  return m ? { sha: m[1], ruleset: m[2], verdict: m[3] } : null;
}

function managedLabels(config) {
  return VERDICTS.map((v) => config.verdict_labels[v]).concat(config.outcome_labels, [MODEL_LABEL]);
}

function severity(verdict) {
  return SEVERITY.indexOf(verdict);
}

// The reasons rules.js writes, each as a fixed template. A stored reason that
// fits none is shown as a placeholder, so no free text reaches the comment.
const R_ID = 'R[1-9]';
const PKG = '[a-z0-9][a-z0-9._/-]*';
const PATH_CLASSES = ['apps', 'infrastructure', 'clusters', 'gotk', 'other'];
const tpl = (s) => new RegExp(`^${s}$`);
const listOf = (item) => `${item}(?:, ${item})*`;
const REASON_TEMPLATES = [
  tpl('(?:R4|R5|R8|R9) fail'),
  tpl('R3 gated package \\(Dependency Dashboard approval\\)'),
  tpl(`deep-review package: ${listOf(PKG)}`),
  tpl(`floor (?:review|deep-review): ${PKG} is never low-risk`),
  tpl(`floor (?:review|deep-review): dependant [a-z0-9][a-z0-9-]* of ${PKG}`),
  tpl('touches CRDs'),
  tpl(`API version change: ${listOf('(?:core|[a-z0-9][a-z0-9.-]*) [a-z0-9]+ -> [a-z0-9]+')}`),
  tpl('touches clusters/ or gotk-components'),
  tpl('R1 diff and Renovate table disagree'),
  tpl(`R2 not a single version line in apps/ \\(${listOf(`(?:${PATH_CLASSES.join('|')})`)}\\)`),
  tpl(`required checks not run: ${listOf(R_ID)}`),
  tpl('low-risk conditions not all met'),
  tpl('all low-risk conditions hold'),
  tpl('not a Renovate PR: triaged by hand'),
  tpl('R9 not run: left unfinalised'),
  tpl('R11 rendered chart: (?:review|deep-review)'),
  tpl('model review: escalate'),
];

function templatedReason(reason, config) {
  const r = String(reason);
  if (REASON_TEMPLATES.some((t) => t.test(r))) return r;
  const kw = r.match(/^R6 release-note keywords: (.+)$/);
  if (kw && kw[1].split(', ').every((k) => config.release_note_keywords.includes(k))) return r;
  return 'other reason (see triage.verdicts)';
}

// A dependant reason is rendered from the config entry its id names.
function templatedDependant(reason, config) {
  const m = String(reason).match(/^dependant ([a-z0-9][a-z0-9-]*) \(/);
  if (!m) return null;
  for (const entries of Object.values(config.dependants || {})) {
    const d = entries.find((e) => e.id === m[1]);
    if (d) return `${d.id} (${d.where}): ${d.check}`;
  }
  return 'a dependant not in the current config (see triage.verdicts)';
}

// PR and issue references are written without #, so a comment never links
// or notifies anything.
function withoutHashRefs(text) {
  return String(text).replace(/#(\d)/g, 'PR $1').replace(/@(?=[A-Za-z0-9])/g, '@​');
}

// The triage comment: the marker first, then fixed templates only. The same
// inputs give the same bytes, so an unchanged comment is never edited.
function renderTriageComment(input, config) {
  const { head_sha: sha, ruleset, verdict, triaged_verdict: triaged } = input;
  const why = [];
  const deps = [];
  for (const r of input.reasons || []) {
    const d = templatedDependant(r, config);
    if (d) deps.push(d);
    else why.push(templatedReason(r, config));
  }
  const lines = [
    `### PR triage: \`${verdict}\``,
    '',
    `Commit \`${sha.slice(0, 12)}\`, ruleset \`${ruleset}\`. ${VERDICT_MEANING[verdict]}`,
  ];
  if (why.length) lines.push('', '**Why**', ...why.map((r) => `- ${r}`));
  if (deps.length) lines.push('', '**Check outside the repo**', ...deps.map((d) => `- ${d}`));
  if (input.r11_line) lines.push('', input.r11_line);
  if (input.model_line) lines.push('', input.model_line);
  if (input.rules_drift_line) lines.push('', input.rules_drift_line);
  if (triaged && triaged !== verdict) {
    lines.push('', `Held at \`${verdict}\`: this ruleset gave \`${triaged}\`, and triage only escalates a commit.`);
  }
  if (input.override) {
    lines.push('', 'A triage or outcome label on this commit was changed by hand, so triage leaves the labels alone until the next commit.');
  }
  lines.push('', '<sub>Written by the PR triage automation for this commit only. A new commit is triaged again. Merges are by hand.</sub>');
  return `${publishMarker(sha, ruleset, verdict)}\n${withoutHashRefs(lines.join('\n'))}`;
}

// Pages from a Link-paginated read: complete only if every page read and the
// last has no next link. Returns the items, or null.
function pagedItems(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  const items = [];
  for (const p of pages) {
    if (!p || p.statusCode !== 200 || !Array.isArray(p.body)) return null;
    items.push(...p.body);
  }
  const last = pages[pages.length - 1];
  if (/<[^>]+>;\s*rel="next"/.test(String(header(last.headers, 'link') || ''))) return null;
  return items;
}

// The App's actor login, from config.yaml's app_slug. Label events name only
// the actor, so this is how the App's own label events are told apart.
function appLoginOf(config) {
  return `${config.app_slug}[bot]`;
}

// A comment is the App's only if its author is the App's login and GitHub
// says the App made it.
function isAppComment(c, appLogin) {
  const app = c && c.performed_via_github_app;
  return !!(app && c.user && c.user.login === appLogin && `${app.slug}[bot]` === appLogin);
}

// The App's triage comments on this head SHA, oldest first. The stored comment
// is read directly; only when it isn't usable are the PR's comments searched.
function triageComments(read, appLogin, sha) {
  const mine = (c) => isAppComment(c, appLogin) && Number.isInteger(c.id) && (parseMarker(c.body) || {}).sha === sha;
  const stored = read.stored || {};
  if (stored.statusCode === 200 && mine(stored.body)) return { ok: true, comments: [stored.body] };
  if (read.stored_id && ![200, 404, 410].includes(stored.statusCode)) return { ok: false };
  const listed = pagedItems(read.list);
  if (!listed) return { ok: false };
  return { ok: true, comments: listed.filter(mine).sort((a, b) => a.id - b.id) };
}

// A triage or outcome label added or removed on this head SHA by anyone but
// the App. since is when the poll last saw another head SHA of the PR (or the
// latest force push): earlier events belong to an earlier commit.
function findOverride(events, appLogin, managed, since) {
  const from = since ? Date.parse(since) : null;
  const hits = (events || []).filter((e) => e && (e.event === 'labeled' || e.event === 'unlabeled')
    && e.label && managed.includes(e.label.name)
    && (from === null || Date.parse(e.created_at) >= from)
    && !(appLogin && e.actor && e.actor.login === appLogin));
  if (!hits.length) return null;
  const last = hits.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id || 0) - (b.id || 0))[hits.length - 1];
  return { actor: last.actor ? last.actor.login : null, label: last.label.name, event: last.event };
}

// The start of this head SHA's window: the last time the poll saw another head
// SHA of the PR, or the latest force push, whichever is later.
function headSince(seenShas, headSha, events) {
  let t = null;
  for (const [sha, at] of Object.entries(seenShas || {})) {
    if (sha !== headSha && at && (t === null || Date.parse(at) > Date.parse(t))) t = at;
  }
  for (const e of events || []) {
    if (e && e.event === 'head_ref_force_pushed' && e.created_at && (t === null || Date.parse(e.created_at) > Date.parse(t))) t = e.created_at;
  }
  return t;
}

// ------------------------------------------------- pr-triage/automerge-eligible
// A second commit status on each triaged head SHA. success on one of two paths:
//   class:    a Renovate container image update (digest, patch or minor), only
//             in automerge_paths, that the App published low-risk on this SHA
//             under the current ruleset;
//   package:  a Renovate update of one automerge_packages entry, of an update
//             type that entry allows, changing only that entry's files; not
//             blocked and not a draft. Posted only once R11 has finished for
//             this head SHA: while it hasn't, nothing is posted;
//   approval: merge or merge-watched, last applied by the repo owner after this
//             head SHA was first recorded, on a PR that is not blocked and
//             touches no approval_excluded_paths.
// Anything else is failure with the first reason that failed. Descriptions are
// fixed strings: no names, nothing from the PR.
const AUTOMERGE_UPDATE_TYPES = ['digest', 'patch', 'minor'];
const AUTOMERGE_DESCRIPTIONS = {
  class: 'eligible: low-risk container image update',
  approval: 'eligible: merge label from the repo owner on this commit',
  'no-automerge': 'not eligible: no-automerge label',
  verdict: 'not eligible: verdict is not low-risk',
  ruleset: 'not eligible: triaged under an older ruleset',
  'not-published': 'not eligible: low-risk label not set by triage on this commit',
  override: 'not eligible: a triage label was changed by hand on this commit',
  author: 'not eligible: not a Renovate PR',
  'files-incomplete': 'not eligible: the changed files could not all be read',
  paths: 'not eligible: changes files outside the automerge paths',
  kind: 'not eligible: not only container image changes',
  update: 'not eligible: update is not digest, patch or minor',
  'approval-actor': 'not eligible: merge label not applied by the repo owner',
  'approval-early': 'not eligible: merge label predates this commit',
  blocked: 'not eligible: verdict is blocked',
  'approval-paths': 'not eligible: touches a path that needs a manual merge',
  package: 'eligible: allowed package update',
  'package-files': 'not eligible: changes files outside the allowed package files',
  'package-change': 'not eligible: not exactly one version change of the allowed package',
  'package-update': 'not eligible: update type not allowed for this package',
  draft: 'not eligible: draft PR',
  model: 'eligible: model review',
  'model-label': 'not eligible: review label not set by triage on this commit',
  'model-r11': 'not eligible: rendered-chart diff not finished',
};

// The facts automergeStatus reads from a PR, taken from what the poll already
// read (Get PR, Get files). files_complete: every changed file was listed.
function automergeFacts(prBody, filesBody, config) {
  const pr = prBody || {};
  const files = Array.isArray(filesBody) ? filesBody : null;
  const author = pr.user ? pr.user.login : null;
  const ctx = files ? buildContext({ pr: { user_login: author, body: pr.body || '' }, files: { items: files } }, config) : { changes: [] };
  return {
    author,
    files: files ? files.map((f) => f.filename) : [],
    file_items: files ? files.map((f) => ({ filename: f.filename, previous_filename: f.previous_filename || null, status: f.status || null })) : [],
    files_complete: !!files && Number.isInteger(pr.changed_files) && pr.changed_files === files.length,
    changes: ctx.changes.map((c) => ({
      kind: c.kind, update: c.update || null, package: c.package || null, datasource: c.datasource || null, versionOnly: c.versionOnly === true,
    })),
    table: (ctx.table || []).map((r) => ({ package: r.package, update: r.update })),
  };
}

// The package path's shape, from automergeFacts plus the PR's labels. merge.js
// runs it again on what it reads itself. entry: the automerge_packages entry a
// change names, or null (not a package-path PR). reason: null when the shape
// holds, else the first that failed.
function packagePathReason(facts, config) {
  const f = facts || {};
  const changes = Array.isArray(f.changes) ? f.changes : [];
  const entry = (config.automerge_packages || []).find((e) => changes.some((c) => c && c.package === e.package && c.datasource === e.datasource)) || null;
  if (!entry) return { entry: null, reason: null };
  const res = (reason) => ({ entry, reason });
  if (!config.renovate_logins.includes(f.author)) return res('author');
  if ((f.labels || []).includes(config.no_automerge_label)) return res('no-automerge');
  const items = Array.isArray(f.file_items) ? f.file_items : [];
  if (!f.files_complete || items.length === 0) return res('files-incomplete');
  const names = [];
  for (const it of items) names.push(it.filename, ...(it.previous_filename ? [it.previous_filename] : []));
  if (!names.every((n) => entry.files.includes(n)) || !items.every((it) => it.status === 'modified')) return res('package-files');
  const c = changes[0];
  const kind = entry.datasource === 'helm' ? 'chart' : 'image';
  if (changes.length !== 1 || c.kind !== kind || c.versionOnly !== true || c.package !== entry.package || c.datasource !== entry.datasource) return res('package-change');
  const table = Array.isArray(f.table) ? f.table : [];
  if (table.length !== 1 || table[0].package !== entry.package || table[0].update !== c.update) return res('package-change');
  if (c.update === 'major' || !entry.update_types.includes(c.update)) return res('package-update');
  return res(null);
}

// R11 has finished for the head SHA: rendered (any level), or not run because
// the render failed. pending, none or unknown: not finished.
const R11_FINISHED = ['done', 'not_run'];

// The later of two timestamps (either may be null).
function laterOf(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

//   pr      {head_sha, author, labels: [name], files: [filename], files_complete,
//            file_items, changes, table (automergeFacts), draft, since,
//            head_recorded_at, now}
//           since: the start of this head SHA's window (headSince);
//           head_recorded_at: when n8n first recorded this head SHA (null: this run)
//   triage  {verdict, ruleset, current_ruleset, published_verdict, published_label,
//            changes: [{kind, update}], r11, model}, or null while the head SHA is untriaged.
//           r11: the head SHA's R11 summary (r11Summary), for the package and model paths.
//           model: modelForHead's result for the head (model_mode on only; null
//           under a human override), for the model path.
//   labelEvents the PR's issue events (items, complete)
//   owner   the repository owner's login, from the repo API
// Returns {state, description, path, reason}, or null: post nothing.
function automergeStatus(pr, triage, labelEvents, config, owner) {
  if (!triage || !pr || !VERDICTS.includes(triage.verdict)) return null;
  const events = Array.isArray(labelEvents) ? labelEvents : [];
  const labels = Array.isArray(pr.labels) ? pr.labels : [];
  const files = Array.isArray(pr.files) ? pr.files : [];
  const out = (state, reason, path) => ({ state, description: AUTOMERGE_DESCRIPTIONS[reason], path: path || null, reason });
  const fail = (reason) => out('failure', reason);
  if (labels.includes(config.no_automerge_label)) return fail('no-automerge');
  const under = (prefixes) => (f) => prefixes.some((p) => String(f).startsWith(p));

  const appLogin = appLoginOf(config);
  const lowRisk = config.verdict_labels['low-risk'];
  const classReason = (() => {
    if (triage.verdict !== 'low-risk') return 'verdict';
    if (triage.ruleset !== triage.current_ruleset) return 'ruleset';
    if (triage.published_verdict !== 'low-risk' || triage.published_label !== lowRisk || !labels.includes(lowRisk)) return 'not-published';
    if (findOverride(events, appLogin, managedLabels(config), pr.since)) return 'override';
    if (!config.renovate_logins.includes(pr.author)) return 'author';
    if (!pr.files_complete || files.length === 0) return 'files-incomplete';
    if (!files.every(under(config.automerge_paths))) return 'paths';
    const versions = triage.changes || [];
    if (versions.length === 0 || !versions.every((c) => c.kind === 'image')) return 'kind';
    if (!versions.every((c) => AUTOMERGE_UPDATE_TYPES.includes(c.update))) return 'update';
    return null;
  })();
  if (!classReason) return out('success', 'class', 'class');

  const pkg = packagePathReason(Object.assign({}, pr, { labels }), config);
  if (pkg.entry && !pkg.reason) {
    if (pr.draft) return fail('draft');
    if (triage.ruleset !== triage.current_ruleset) return fail('ruleset');
    if (triage.verdict === 'blocked') return fail('blocked');
    // Fail-closed: no status until R11's result is on the PR.
    if (!triage.r11 || !R11_FINISHED.includes(triage.r11.state)) return null;
    return out('success', 'package', 'package');
  }

  // The model path: the model's merge outcome for the head's current payload,
  // on a Renovate PR the App published at review on this commit, with R11
  // finished. A failure here still lets an owner's merge label through below.
  let modelReason = null;
  if (config.model_mode === 'on' && triage.model && triage.model.outcome === 'merge' && triage.verdict === 'review'
    && config.renovate_logins.includes(pr.author)) {
    const review = config.verdict_labels.review;
    if (pr.draft) modelReason = 'draft';
    else if (triage.ruleset !== triage.current_ruleset) modelReason = 'ruleset';
    else if (triage.published_verdict !== 'review' || triage.published_label !== review || !labels.includes(review)) modelReason = 'model-label';
    else if (findOverride(events, appLogin, managedLabels(config), pr.since)) modelReason = 'override';
    else if (!triage.r11 || !['none'].concat(R11_FINISHED).includes(triage.r11.state)) modelReason = 'model-r11';
    else return out('success', 'model', 'model');
  }

  const present = config.outcome_labels.filter((n) => labels.includes(n));
  if (!present.length) return fail(modelReason || (pkg.entry ? pkg.reason : classReason));
  const lastLabeled = (name) => events
    .filter((e) => e && e.event === 'labeled' && e.label && e.label.name === name && e.created_at)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id || 0) - (b.id || 0))
    .pop() || null;
  const approvals = present.map(lastLabeled).filter((e) => e && owner && e.actor && e.actor.login === owner);
  if (!approvals.length) return fail('approval-actor');
  let floor = pr.head_recorded_at || pr.now || null;
  for (const e of events) if (e && e.event === 'head_ref_force_pushed' && e.created_at) floor = laterOf(floor, e.created_at);
  if (!floor || !approvals.some((e) => Date.parse(e.created_at) > Date.parse(floor))) return fail('approval-early');
  if (triage.verdict === 'blocked') return fail('blocked');
  if (!pr.files_complete || files.length === 0) return fail('files-incomplete');
  if (files.some(under(config.approval_excluded_paths))) return fail('approval-paths');
  return out('success', 'approval', 'approval');
}

// ------------------------------------------------- the revert path
// A third way to pr-triage/automerge-eligible: the merger App's own revert of
// one of its merges whose post-merge watch failed with action revert. The poll
// posts the status (planPublish, ctx.revert); merge.js checks the same things
// again itself before it merges. Revert PRs get no verdict: R1-R11 don't run.
const REVERT_MARKER_RE = /<!-- merger-revert: pr=(\d{1,9}) merge=([0-9a-f]{40}) -->/g;
const FAILED_WATCH_STATUSES = ['failed', 'timeout'];
Object.assign(AUTOMERGE_DESCRIPTIONS, {
  revert: 'eligible: exact revert of a failed merger merge',
  'revert-author': 'not eligible: revert not opened by the merger',
  'revert-marker': 'not eligible: no single revert marker',
  'revert-merge': 'not eligible: the reverted merge was not made by the merger',
  'revert-of-revert': 'not eligible: the reverted PR is itself a revert',
  'revert-watch': 'not eligible: the reverted merge has no open failure to revert',
  'revert-diff': 'not eligible: not the exact inverse of the reverted merge',
});

function revertMarker(pr, mergeSha) {
  return `<!-- merger-revert: pr=${pr} merge=${mergeSha} -->`;
}

// The PR and merge SHA the body's marker names, or null: none, or two that
// disagree.
function parseRevertMarker(body) {
  const found = Array.from(new Set(Array.from(String(body || '').matchAll(REVERT_MARKER_RE)).map((m) => `${m[1]}@${m[2]}`)));
  if (found.length !== 1) return null;
  const [pr, sha] = found[0].split('@');
  return { pr: Number(pr), merge_sha: sha };
}

function mergerLoginOf(config) {
  return `${config.merger_app_slug}[bot]`;
}

// Opened by the merger App and carrying a marker: the revert path handles it.
function isRevertPr(pr, config) {
  const login = pr && pr.user ? pr.user.login : pr && pr.author;
  return !!(pr && login === mergerLoginOf(config) && parseRevertMarker(pr.body));
}

// A patch as hunks. Each hunk keeps its header's ranges and its lines as
// blocks: a context line, or a change run {minus, plus}. A "\ No newline"
// line sticks to the line before it.
function patchHunks(patch) {
  if (typeof patch !== 'string' || !patch) return null;
  const hunks = [];
  let h = null;
  let run = null;
  let last = null;
  for (const line of patch.split('\n')) {
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      h = { old: [Number(m[1]), m[2] === undefined ? 1 : Number(m[2])], new: [Number(m[3]), m[4] === undefined ? 1 : Number(m[4])], blocks: [] };
      hunks.push(h);
      run = null;
      last = null;
      continue;
    }
    if (!h) return null;
    if (line.startsWith('\\')) {
      if (!last) return null;
      last.arr[last.i] += '\n\\';
      continue;
    }
    if (line.startsWith('-') || line.startsWith('+')) {
      if (!run) { run = { minus: [], plus: [] }; h.blocks.push(run); }
      const arr = line[0] === '-' ? run.minus : run.plus;
      arr.push(line.slice(1));
      last = { arr, i: arr.length - 1 };
    } else {
      run = null;
      const ctx = [line.slice(1)];
      h.blocks.push({ ctx });
      last = { arr: ctx, i: 0 };
    }
  }
  return hunks.length ? hunks : null;
}

const sameLines = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// b undoes a exactly: the same hunks with old and new swapped, the same
// context, and every change run's removed and added lines swapped.
function hunksInverse(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((h, i) => {
    const g = b[i];
    if (h.old[0] !== g.new[0] || h.old[1] !== g.new[1] || h.new[0] !== g.old[0] || h.new[1] !== g.old[1]) return false;
    if (h.blocks.length !== g.blocks.length) return false;
    return h.blocks.every((x, k) => {
      const y = g.blocks[k];
      if (x.ctx) return !!y.ctx && x.ctx[0] === y.ctx[0];
      return !y.ctx && sameLines(x.minus, y.plus) && sameLines(x.plus, y.minus);
    });
  });
}

const INVERSE_STATUS = { added: 'removed', removed: 'added', modified: 'modified', renamed: 'renamed' };

// The revert PR's files against the merged PR's (both from the PR files API):
// the same file set, each status and patch inverted. null when exact, else a
// reason.
function revertDiffReason(mergedFiles, mergedComplete, revertFiles, revertComplete) {
  if (!mergedComplete || !revertComplete || !Array.isArray(mergedFiles) || !Array.isArray(revertFiles) || !mergedFiles.length) return 'files-incomplete';
  if (mergedFiles.length !== revertFiles.length) return 'revert-diff';
  const byName = new Map(revertFiles.map((f) => [f && f.filename, f]));
  if (byName.size !== revertFiles.length) return 'revert-diff';
  for (const f of mergedFiles) {
    const name = f.status === 'renamed' ? f.previous_filename : f.filename;
    const g = byName.get(name);
    if (!g || !INVERSE_STATUS[f.status] || g.status !== INVERSE_STATUS[f.status]) return 'revert-diff';
    if (f.status === 'renamed' && g.previous_filename !== f.filename) return 'revert-diff';
    // A pure rename has no patch on either side.
    if (f.status === 'renamed' && f.patch === undefined && g.patch === undefined) continue;
    if (!hunksInverse(patchHunks(f.patch), patchHunks(g.patch))) return 'revert-diff';
  }
  return null;
}

// revertPathCheck: is an open PR the merger's exact revert of a failed merger
// merge?
//   input.pr      {author, body, labels: [name], files, files_complete}
//   input.merged  the PR its marker names, read from GitHub: {number,
//                 merge_commit_sha, merged_by (login), body, files,
//                 files_complete}, or null when not read
//   input.merges  the merger's own merges in this repo [{pr, merge_sha, path}]
//   input.watches this repo's failed or timed-out watches [{pr, merge_sha,
//                 status, resolved_at, action}]; action is the watcher's
// Returns {ok: true, marker} or {ok: false, reason, marker}.
function revertPathCheck(input, config) {
  const i = input || {};
  const p = i.pr || {};
  let marker = null;
  const no = (reason) => ({ ok: false, reason, marker });
  const login = mergerLoginOf(config);
  if (p.author !== login) return no('revert-author');
  marker = parseRevertMarker(p.body);
  if (!marker) return no('revert-marker');
  if ((p.labels || []).includes(config.no_automerge_label)) return no('no-automerge');
  const same = (x) => x && x.pr === marker.pr && x.merge_sha === marker.merge_sha;
  const recorded = (i.merges || []).find(same) || null;
  const m = i.merged;
  const merged = m && m.number === marker.pr && m.merge_commit_sha === marker.merge_sha ? m : null;
  if (!recorded && !(merged && merged.merged_by === login)) return no('revert-merge');
  if (!merged) return no('files-incomplete');
  if ((recorded && recorded.path === 'revert') || parseRevertMarker(merged.body)) return no('revert-of-revert');
  const w = (i.watches || []).filter(same).pop();
  if (!w || !FAILED_WATCH_STATUSES.includes(w.status) || w.resolved_at || w.action !== 'revert') return no('revert-watch');
  const diff = revertDiffReason(merged.files, merged.files_complete === true, p.files, p.files_complete === true);
  if (diff) return no(diff);
  return { ok: true, marker };
}

// The pr-triage/automerge-eligible status for a revert PR.
function revertStatus(input, config) {
  const r = revertPathCheck(input, config);
  const reason = r.ok ? 'revert' : r.reason;
  return { state: r.ok ? 'success' : 'failure', description: AUTOMERGE_DESCRIPTIONS[reason], path: r.ok ? 'revert' : null, reason };
}

// Rules 1-6 for one open PR.
//   prState     {repo, number, head_sha, state, draft, labels: [name],
//                repo_labels: [name] | null, since, comments: {stored_id, stored, list}}
//   verdict     the head SHA's current verdict {verdict, reasons, ruleset}, or null
//   publication the triage.publications row for this head SHA, or null
//   labelEvents the PR's issue-event pages [{statusCode, headers, body}]
//   appLogin    the App's login, appLoginOf(config): <app_slug>[bot]
//   ctx         {config, healthy, patterns, app_id, installation_id, r11, automerge}
//               r11 is the PR's R11 summary now (r11Summary), or null.
//               automerge {facts: automergeFacts(...), owner, current_ruleset, head_recorded_at, now},
//               or absent: no pr-triage/automerge-eligible status is planned.
//               revert: revertPathCheck's input, for a revert PR (isRevertPr):
//               the plan is that status alone, with no verdict.
// Returns {action: publish | skip, outcome, actions: [...], ...}. A skip makes
// no request; publish lists the writes in the order they run.
function planPublish(prState, verdict, publication, labelEvents, appLogin, ctx) {
  const config = ctx.config;
  const p = prState || {};
  const plan = {
    repo: p.repo, pr: p.number, head_sha: p.head_sha, action: 'skip', outcome: null, reason: null,
    verdict: null, triaged_verdict: null, ruleset: null, label: null, status: null, automerge: null,
    human_override: false, override_actor: null, override_label: null, actions: [],
  };
  const skip = (reason, extra) => Object.assign(plan, { reason, outcome: reason === 'up-to-date' || reason === 'redaction-hit' ? reason : `skipped-${reason}` }, extra || {});
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(p.repo)) || !Number.isInteger(p.number) || !SHA_RE.test(String(p.head_sha)) || !Array.isArray(p.labels)) return skip('bad-input');
  // The login always comes from config, in every write_mode.
  if (appLogin !== appLoginOf(config)) return skip('bad-input');
  // Rule 6: an unhealthy run publishes nothing. No patterns, or a bad one, is unhealthy.
  const patterns = compilePatterns(ctx.patterns);
  if (!ctx.healthy || patterns.list.length === 0 || patterns.invalid > 0) return skip('unhealthy');
  if (p.state && p.state !== 'open') return skip('closed');
  if (p.draft) return skip('draft');
  // The revert path: the status alone, no verdict, label or comment.
  if (ctx.revert) {
    if (config.write_mode === 'labels' && !(/^\d+$/.test(String(ctx.app_id || '')) && /^\d+$/.test(String(ctx.installation_id || '')))) return skip('no-app');
    const rs = revertStatus(ctx.revert, config);
    const automerge = { state: rs.state, context: config.automerge_context, description: rs.description };
    Object.assign(plan, { automerge, revert: rs.reason });
    if (countMatches(automerge.description, patterns.list)) return skip('redaction-hit', { matched_patterns: 1, automerge: null });
    const pub = publication || {};
    if (pub.automerge_state === automerge.state && pub.automerge_description === automerge.description) return skip('up-to-date');
    return Object.assign(plan, {
      action: 'publish', outcome: config.write_mode === 'labels' ? 'publishing' : 'planned-only',
      actions: [Object.assign({ type: 'set_automerge_status', sha: p.head_sha }, automerge)],
    });
  }
  if (!verdict || !VERDICTS.includes(verdict.verdict) || !RULESET_RE.test(String(verdict.ruleset || ''))) return skip('no-verdict');
  if (config.write_mode === 'labels' && !(/^\d+$/.test(String(ctx.app_id || '')) && /^\d+$/.test(String(ctx.installation_id || '')))) return skip('no-app');
  const events = pagedItems(labelEvents);
  if (!events) return skip('label-events-incomplete');
  const found = triageComments(p.comments || {}, appLogin, p.head_sha);
  if (!found.ok) return skip('comments-incomplete');

  const managed = managedLabels(config);
  const published = publication && VERDICTS.includes(publication.verdict) ? publication : null;
  const override = findOverride(events, appLogin, managed, p.since);
  // model_mode on: the model's word on the head's current payload
  // (modelForHead). Under a human override it is shown and changes nothing else.
  const model = config.model_mode === 'on' && ctx.model ? ctx.model : null;
  // r11_mode on: a render that finished after the verdict can still raise it.
  const r11Raised = applyR11({ verdict: verdict.verdict, reasons: verdict.reasons || [] }, ctx.r11);
  // An escalate outcome, a failed job included, raises review to deep-review.
  const raised = model && !override && model.outcome === 'escalate' && r11Raised.verdict === 'review'
    ? { verdict: 'deep-review', reasons: r11Raised.reasons.concat('model review: escalate') } : r11Raised;
  const triaged = raised.verdict;
  // Rule 2: on one head SHA the automation only escalates.
  const eff = published && severity(published.verdict) > severity(triaged) ? published.verdict : triaged;
  const label = config.verdict_labels[eff];
  const status = { state: STATUS_STATES[eff], context: config.status_context, description: STATUS_DESCRIPTIONS[eff] };
  const modelText = model ? modelLine(model, patterns.list) : null;
  const body = renderTriageComment({ head_sha: p.head_sha, ruleset: verdict.ruleset, verdict: eff, triaged_verdict: triaged, reasons: raised.reasons, override: !!override, r11_line: r11Line(ctx.r11), model_line: modelText, rules_drift_line: rulesDriftLine(ctx.rules_drift) }, config);
  Object.assign(plan, {
    verdict: eff, triaged_verdict: triaged, ruleset: verdict.ruleset,
    label: override ? (published ? published.label || null : null) : label,
    status: override ? null : status,
    human_override: !!override, override_actor: override ? override.actor : null, override_label: override ? override.label : null,
  });
  // pr-triage/automerge-eligible: only once this head SHA's verdict has been
  // published, and set under a human override too.
  const am = ctx.automerge ? automergeStatus(
    Object.assign({}, ctx.automerge.facts, { head_sha: p.head_sha, labels: p.labels, draft: !!p.draft, since: p.since, head_recorded_at: ctx.automerge.head_recorded_at || null, now: ctx.automerge.now || null }),
    published ? {
      verdict: eff, ruleset: verdict.ruleset, current_ruleset: ctx.automerge.current_ruleset,
      published_verdict: published.verdict, published_label: published.label || null, changes: (ctx.automerge.facts || {}).changes || [],
      r11: ctx.r11 || null, model: model && !override ? model : null,
    } : null,
    events, config, ctx.automerge.owner) : null;
  const automerge = am ? { state: am.state, context: config.automerge_context, description: am.description } : null;
  plan.automerge = automerge;
  // Rule 6: a redaction hit publishes nothing. Only a count is kept.
  const hits = countMatches(`${body}\n${status.description}${automerge ? `\n${automerge.description}` : ''}`, patterns.list);
  if (hits) return skip('redaction-hit', { matched_patterns: hits, label: null, status: null, automerge: null });

  const actions = [];
  // The comment. Same verdict: edit in place. Changed verdict or new head SHA:
  // a new comment, unless an earlier try already posted this verdict's one.
  // Under an override the comment is all that changes.
  const mine = found.comments;
  const forVerdict = mine.filter((c) => parseMarker(c.body).verdict === eff).pop();
  const target = override ? mine[mine.length - 1] : forVerdict;
  // An override alone is not a re-triage: with nothing new published here
  // (same verdict, same ruleset), the comment stays as it is.
  const retriage = !published || published.verdict !== eff || published.ruleset !== verdict.ruleset;
  // Under an override, a new or changed Model review line is still shown.
  const modelNew = !!modelText && !!target && !target.body.includes(modelText);
  if (!target) actions.push({ type: 'create_comment', body });
  else if (target.body !== body && (retriage || !override || modelNew)) actions.push({ type: 'edit_comment', comment_id: target.id, body });

  if (!override) {
    const sameVerdict = !!published && published.verdict === eff;
    if (!sameVerdict || published.ruleset !== verdict.ruleset || published.status_state !== status.state) {
      actions.push(Object.assign({ type: 'set_status', sha: p.head_sha }, status));
    }
    // Rule 4. Same verdict: no label change. Changed verdict or new head SHA:
    // swap to the verdict label and drop every other verdict and outcome label.
    if (!sameVerdict) {
      const current = p.labels.filter((n) => managed.includes(n));
      if (!current.includes(label)) {
        if (!(p.repo_labels || []).includes(label)) actions.push(Object.assign({ type: 'ensure_label', name: label }, LABEL_STYLES[label]));
      }
      for (const n of current) if (n !== label && n !== MODEL_LABEL) actions.push({ type: 'remove_label', name: n });
      if (!current.includes(label)) actions.push({ type: 'add_label', name: label });
    }
    // model_mode on: triage:model-reviewed while a model outcome exists for
    // the head's current payload, and not otherwise.
    if (config.model_mode === 'on') {
      const has = p.labels.includes(MODEL_LABEL);
      if (model && !has) {
        if (!(p.repo_labels || []).includes(MODEL_LABEL)) actions.push(Object.assign({ type: 'ensure_label', name: MODEL_LABEL }, LABEL_STYLES[MODEL_LABEL]));
        actions.push({ type: 'add_label', name: MODEL_LABEL });
      } else if (!model && has) {
        actions.push({ type: 'remove_label', name: MODEL_LABEL });
      }
    }
  }
  // Last, after the labels. Only a changed state or description is posted.
  const pub = publication || {};
  if (automerge && (pub.automerge_state !== automerge.state || pub.automerge_description !== automerge.description)) {
    actions.push(Object.assign({ type: 'set_automerge_status', sha: p.head_sha }, automerge));
  }
  if (!actions.length) return skip('up-to-date');
  return Object.assign(plan, { action: 'publish', outcome: config.write_mode === 'labels' ? 'publishing' : 'planned-only', actions });
}

// ------------------------------------------------- R10: post-merge watch
// After a merge to the default branch: did Flux apply it, did each HelmRelease
// it changed upgrade, and did each Deployment or StatefulSet whose image changed
// finish rolling out. Alert-only: nothing here reverts anything.

const WATCH_STATUSES = ['pending', 'ok', 'failed', 'timeout'];
// Failure-only: ok gets no label. One of these on failed or timeout, by action.
const WATCH_LABELS = { revert: 'rollout:revert', 'fix-forward': 'rollout:fix-forward', investigate: 'rollout:investigate' };
const WATCH_LABEL_STYLES = {
  'rollout:revert': { color: 'b60205', description: 'Post-merge: the rollout failed; revert by hand' },
  'rollout:fix-forward': { color: 'd93f0b', description: 'Post-merge: the rollout failed; fix forward, no revert' },
  'rollout:investigate': { color: 'fbca04', description: 'Post-merge: a shared rollout failure; find the cause' },
};
const WATCH_ACTIONS = Object.keys(WATCH_LABELS);
const WATCH_MARKER_RE = /^<!-- pr-triage-watch:v1 sha=([0-9a-f]{40}) status=(failed|timeout) -->/;
const WATCH_ACTION_TYPES = ['watch_ensure_label', 'watch_add_label', 'create_comment'];
const FAILURE_GROUP_RE = /^kustomization [a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?@[0-9a-f]{40}$/;
const WORKLOAD_KINDS = { Deployment: 'deployment', StatefulSet: 'statefulset' };
// The only cluster reads TriageClusterV01 makes. {ns} and {name} are DNS labels.
const CLUSTER_PATHS = [
  '/version',
  '/apis/kustomize.toolkit.fluxcd.io/v1/namespaces/flux-system/kustomizations/{name}',
  '/apis/helm.toolkit.fluxcd.io/v2/namespaces/{ns}/helmreleases/{name}',
  '/apis/apps/v1/namespaces/{ns}/deployments/{name}',
  '/apis/apps/v1/namespaces/{ns}/statefulsets/{name}',
];
const CLUSTER_PATH_FOR = {
  kustomization: CLUSTER_PATHS[1], helmrelease: CLUSTER_PATHS[2], deployment: CLUSTER_PATHS[3], statefulset: CLUSTER_PATHS[4],
};
// A HelmRelease Ready=False reason that means the new chart didn't go in.
const HR_FAIL_REASONS = ['InstallFailed', 'UpgradeFailed', 'TestFailed', 'RollbackSucceeded', 'RollbackFailed', 'UninstallFailed', 'ArtifactFailed', 'InitFailed', 'RetriesExceeded'];
// A Kustomization Ready=False reason that isn't (yet) a failure.
const KS_WAIT_REASONS = ['Progressing', 'DependencyNotReady'];
const FIX_FORWARD_MARKER = /^rollback:\s*fix-forward\s*$/im;

function clusterPath(type, ns, name) {
  const t = CLUSTER_PATH_FOR[type];
  if (!t || !DNS_LABEL.test(String(name || ''))) return null;
  if (t.includes('{ns}') && !DNS_LABEL.test(String(ns || ''))) return null;
  return t.replace('{ns}', ns).replace('{name}', name);
}

// The same check TriageClusterV01 makes before any request.
function allowedClusterPath(path) {
  if (typeof path !== 'string') return false;
  const label = '[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?';
  return CLUSTER_PATHS.some((t) => new RegExp(`^${t.replace(/[.]/g, '\\.').replace('{ns}', label).replace('{name}', label)}$`).test(path));
}

// New-side line numbers a patch touches: added lines, and where removed lines
// were. Also the added lines themselves, by new line number.
function patchLines(patch) {
  const touched = new Set();
  const added = {};
  let n = null;
  for (const line of String(patch || '').split('\n')) {
    const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { n = parseInt(h[1], 10); continue; }
    if (n === null || line.startsWith('\\')) continue;
    if (line.startsWith('+')) { touched.add(n); added[n] = line.slice(1); n++; }
    else if (line.startsWith('-')) touched.add(n);
    else n++;
  }
  return { touched, added };
}

const MANIFEST_FILE = /\.ya?ml$/;
const IMAGE_LINE = /^\s*(?:-\s+)?image:\s*["']?([^\s"'#]+)["']?\s*(?:#.*)?$/;

// The Kubernetes objects in one manifest file, with their line ranges. A
// line scanner, not a YAML parser: enough for kind, metadata, the chart
// version and image lines.
function manifestDocs(text) {
  const lines = String(text || '').split('\n');
  const docs = [];
  let doc = null;
  let stack = [];
  const open = (start) => {
    doc = {
      start, end: start, kind: null, apiVersion: null, name: null, namespace: null, chart: null, version: null, images: [],
      releaseName: null, targetNamespace: null, sourceKind: null, chartRef: false, valuesFrom: false, postRenderers: false,
    };
    docs.push(doc);
    stack = [];
  };
  open(1);
  lines.forEach((raw, i) => {
    const no = i + 1;
    if (/^---(\s|$)/.test(raw)) { doc.end = no - 1; open(no + 1); return; }
    doc.end = no;
    const line = raw.replace(/\s+#.*$/, '');
    if (/^\s*(#|$)/.test(line)) return;
    const img = line.match(IMAGE_LINE);
    if (img) doc.images.push({ line: no, image: img[1] });
    const m = line.match(/^(\s*)(-\s+)?([\w.-]+):\s*(.*)$/);
    if (!m) return;
    const indent = m[1].length + (m[2] ? m[2].length : 0);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    stack.push({ indent, key: m[3] });
    const path = stack.map((s) => s.key).join('.');
    const value = m[4].replace(/^&\S+\s*/, '').replace(/^["']|["']$/g, '').trim();
    if (path === 'kind') doc.kind = value;
    else if (path === 'apiVersion') doc.apiVersion = value;
    else if (path === 'metadata.name') doc.name = value;
    else if (path === 'metadata.namespace') doc.namespace = value;
    else if (path === 'spec.chart.spec.chart') doc.chart = value;
    else if (path === 'spec.chart.spec.version') { doc.version = value; doc.version_line = no; }
    else if (path === 'spec.version') doc.plan_version_line = no;
    else if (path === 'spec.releaseName') doc.releaseName = value;
    else if (path === 'spec.targetNamespace') doc.targetNamespace = value;
    else if (path === 'spec.chart.spec.sourceRef.kind') doc.sourceKind = value;
    else if (path === 'spec.chartRef') doc.chartRef = true;
    else if (path === 'spec.valuesFrom') doc.valuesFrom = true;
    else if (path === 'spec.postRenderers') doc.postRenderers = true;
  });
  return docs.filter((d) => d.kind);
}

// The Kustomization that applies a path: the longest matching prefix.
function kustomizationFor(filename, config) {
  let best = null;
  for (const k of config.watch_kustomizations) {
    if (String(filename).startsWith(k.path) && (!best || k.path.length > best.path.length)) best = k;
  }
  return best;
}

// planWatch: the rollout targets for one merge.
//   files: the PR files API items {filename, previous_filename, status, patch},
//          each with content: the file's text at the merge commit, or null.
// Returns {targets: [{id, type, name, ns?, version?, chart?, images?}], notes}.
function planWatch(files, config) {
  const targets = [];
  const notes = [];
  const ids = new Set();
  const add = (t) => { if (!ids.has(t.id)) { ids.add(t.id); targets.push(t); } };
  for (const f of files || []) {
    for (const name of [f.previous_filename, f.filename].filter(Boolean)) {
      const k = kustomizationFor(name, config);
      if (k) add({ id: `kustomization ${k.name}`, type: 'kustomization', name: k.name });
    }
    if (f.status === 'removed' || !/\.ya?ml$/.test(String(f.filename))) continue;
    const ks = kustomizationFor(f.filename, config);
    const hasPatch = typeof f.patch === 'string';
    const p = hasPatch ? patchLines(f.patch) : null;
    const relevant = hasPatch && Object.values(p.added).some((l) => IMAGE_LINE.test(l) || /^\s*(?:-\s+)?(version|chart):/.test(l));
    if (typeof f.content !== 'string') {
      if (!hasPatch || relevant) notes.push(`${f.filename}: not read at the merge commit; kustomization check only`);
      continue;
    }
    if (!hasPatch) notes.push(`${f.filename}: no patch in the API response; every object in it is checked`);
    for (const d of manifestDocs(f.content)) {
      const inDoc = (no) => no >= d.start && no <= d.end;
      const changed = !hasPatch || Array.from(p.touched).some(inDoc);
      if (!changed) continue;
      const ns = (ks && ks.target_namespace) || d.namespace;
      const where = `${d.kind} ${ns || '?'}/${d.name || '?'}`;
      if (d.kind === 'HelmRelease' && /^helm\.toolkit\.fluxcd\.io\//.test(String(d.apiVersion))) {
        if (!d.version) { notes.push(`${where}: no spec.chart.spec.version; kustomization check only`); continue; }
        const path = clusterPath('helmrelease', ns, d.name);
        if (!path) { notes.push(`${where}: name or namespace not resolved; kustomization check only`); continue; }
        add({ id: `helmrelease ${ns}/${d.name}`, type: 'helmrelease', ns, name: d.name, chart: d.chart, version: d.version });
        continue;
      }
      const images = d.images.filter((im) => !hasPatch || p.added[im.line] !== undefined).map((im) => im.image);
      if (!images.length) continue;
      const type = WORKLOAD_KINDS[d.kind];
      if (!type) { notes.push(`${where}: image change in a ${d.kind}; kustomization check only`); continue; }
      if (!clusterPath(type, ns, d.name)) { notes.push(`${where}: name or namespace not resolved; kustomization check only`); continue; }
      add({ id: `${type} ${ns}/${d.name}`, type, ns, name: d.name, images: Array.from(new Set(images)) });
    }
  }
  return { targets, notes };
}

// The cluster reads for a watch's targets, as TriageClusterV01 paths.
function watchReads(targets) {
  return (targets || []).map((t) => ({ id: t.id, path: clusterPath(t.type, t.ns, t.name) })).filter((r) => r.path);
}

function revisionSha(rev) {
  const m = String(rev || '').match(/(?:^|[@:])([0-9a-f]{40})$/);
  return m ? m[1] : null;
}

// Reasons and versions from the cluster, before they go into a condition.
const safeWord = (s) => (/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(String(s)) ? String(s) : 'Unknown');
const conditionOf = (body, type) => (((body || {}).status || {}).conditions || []).find((c) => c && c.type === type) || null;

function checkKustomization(t, read, includes) {
  if (!read || read.statusCode === 404) return read ? { state: 'fail', cond: 'not found' } : { state: 'pending', cond: 'not read' };
  if (read.statusCode !== 200 || !read.body) return { state: 'pending', cond: 'not read' };
  const st = read.body.status || {};
  const ready = conditionOf(read.body, 'Ready');
  const applied = revisionSha(st.lastAppliedRevision);
  const attempted = revisionSha(st.lastAttemptedRevision);
  // lastAppliedRevision moves only after a successful apply. While Flux
  // reconciles again (every interval, a few seconds), Ready is Unknown and
  // the applied revision still stands, so that counts as applied too.
  if (ready && ready.status === 'False' && !KS_WAIT_REASONS.includes(ready.reason) && includes(attempted) === true) {
    return { state: 'fail', cond: `Ready=False (${safeWord(ready.reason)})`, revision: attempted };
  }
  if (ready && ready.status !== 'False' && includes(applied) === true) {
    return { state: 'ok', cond: ready.status === 'True' ? 'applied' : 'applied (reconciling again)' };
  }
  if (includes(applied) === null || includes(attempted) === null) return { state: 'pending', cond: 'revision not compared yet' };
  if (ready && ready.status === 'Unknown') return { state: 'pending', cond: 'merge not applied yet (reconciling)' };
  return { state: 'pending', cond: 'merge not applied yet' };
}

function checkHelmRelease(t, read) {
  if (!read || read.statusCode === 404) return read ? { state: 'fail', cond: 'not found' } : { state: 'pending', cond: 'not read' };
  if (read.statusCode !== 200 || !read.body) return { state: 'pending', cond: 'not read' };
  const b = read.body;
  const live = (((b.spec || {}).chart || {}).spec || {}).version;
  const hist = ((b.status || {}).history || [])[0] || {};
  const ready = conditionOf(b, 'Ready');
  const stalled = conditionOf(b, 'Stalled');
  const settled = (b.status || {}).observedGeneration === (b.metadata || {}).generation;
  // history[0] is the release Helm last deployed. Ready=Unknown means another
  // reconcile is running, which doesn't undo it.
  const deployed = hist.chartVersion === t.version && (hist.status === undefined || hist.status === 'deployed');
  if (deployed && ready && ready.status !== 'False' && settled) {
    return { state: 'ok', cond: ready.status === 'True' ? `chart ${t.version} installed` : `chart ${t.version} installed (reconciling again)` };
  }
  if (live === t.version && stalled && stalled.status === 'True') return { state: 'fail', cond: `Stalled (${safeWord(stalled.reason)})` };
  if (live === t.version && ready && ready.status === 'False' && HR_FAIL_REASONS.includes(ready.reason)) {
    return { state: 'fail', cond: `Ready=False (${safeWord(ready.reason)})` };
  }
  if (live !== t.version) return { state: 'pending', cond: 'new chart version not applied yet' };
  return { state: 'pending', cond: `chart ${t.version} not installed yet` };
}

function checkWorkload(t, read) {
  if (!read || read.statusCode === 404) return read ? { state: 'fail', cond: 'not found' } : { state: 'pending', cond: 'not read' };
  if (read.statusCode !== 200 || !read.body) return { state: 'pending', cond: 'not read' };
  const b = read.body;
  const spec = b.spec || {};
  const st = b.status || {};
  const pod = ((spec.template || {}).spec) || {};
  const live = [].concat(pod.containers || [], pod.initContainers || []).map((c) => c && c.image);
  const imageLive = (t.images || []).every((im) => live.includes(im));
  const want = Number.isInteger(spec.replicas) ? spec.replicas : 1;
  const [replicas, updated, ready] = [st.replicas, st.updatedReplicas, st.readyReplicas].map((x) => (Number.isInteger(x) ? x : 0));
  const observed = st.observedGeneration === (b.metadata || {}).generation;
  if (observed && imageLive && updated === ready && ready === replicas && replicas === want) return { state: 'ok', cond: 'rolled out' };
  const progressing = conditionOf(b, 'Progressing');
  if (observed && imageLive && progressing && progressing.status === 'False' && progressing.reason === 'ProgressDeadlineExceeded') {
    return { state: 'fail', cond: 'ProgressDeadlineExceeded' };
  }
  if (!imageLive) return { state: 'pending', cond: 'new image not in the spec yet' };
  if (!observed) return { state: 'pending', cond: 'generation not observed yet' };
  return { state: 'pending', cond: `rollout ${updated}/${want} updated, ${ready} ready` };
}

// evaluateWatch: one check of one watch.
//   targets      from planWatch
//   observations {merge_sha, reads: {target id: {statusCode, body}},
//                 compare: {sha: compare API status}} (missing: not compared)
//   now, mergedAt ISO-8601 or ms; history: the fail_streak from the last check
//   opts         {timeout_min}
// Returns {status, fail_streak, detail: [{id, state, cond}]}. failed needs the
// same failing condition on two checks in a row; timeout is timeout_min after
// the merge.
function evaluateWatch(targets, observations, now, mergedAt, history, opts) {
  const obs = observations || {};
  const reads = obs.reads || {};
  const compare = obs.compare || {};
  const includes = (sha) => {
    if (!sha) return false;
    if (sha === obs.merge_sha) return true;
    const s = compare[sha];
    if (s === undefined || s === null) return null;
    return s === 'identical' || s === 'ahead';
  };
  const detail = (targets || []).map((t) => {
    const read = reads[t.id];
    let r;
    if (t.type === 'kustomization') r = checkKustomization(t, read, includes);
    else if (t.type === 'helmrelease') r = checkHelmRelease(t, read);
    else if (t.type === 'deployment' || t.type === 'statefulset') r = checkWorkload(t, read);
    else r = { state: 'pending', cond: 'unknown target type' };
    return Object.assign({ id: t.id, state: r.state, cond: r.cond }, r.revision ? { revision: r.revision } : {});
  });
  const streak = {};
  for (const d of detail) {
    if (d.state !== 'fail') continue;
    const prev = (history || {})[d.id];
    streak[d.id] = { cond: d.cond, count: prev && prev.cond === d.cond ? prev.count + 1 : 1 };
  }
  const timeoutMs = ((opts || {}).timeout_min || 30) * 60000;
  const elapsed = new Date(now).getTime() - new Date(mergedAt).getTime();
  let status = 'pending';
  if (detail.every((d) => d.state === 'ok')) status = 'ok';
  else if (Object.values(streak).some((s) => s.count >= 2)) status = 'failed';
  else if (elapsed >= timeoutMs) status = 'timeout';
  return { status, fail_streak: streak, detail };
}

// The shared-failure keys in one watch's detail: each Kustomization failing at
// a revision, as `kustomization <name>@<sha>`, sorted.
function failureKeys(detail) {
  const keys = (detail || []).filter((d) => d && d.state === 'fail' && /^kustomization /.test(String(d.id)) && SHA_RE.test(String(d.revision)))
    .map((d) => `${d.id}@${d.revision}`).filter((k) => FAILURE_GROUP_RE.test(k));
  return Array.from(new Set(keys)).sort();
}

// groupFailures: shared failures among this run's checks.
//   checks [{watch_id, status, detail}], evaluateWatch's results for every
//          pending watch of one repo, checked against the same cluster reads
// A Kustomization failing at revision R fails every watch whose merge R
// includes. When one of them finishes (failed or timeout), every watch failing
// on that Kustomization at R finishes with it, in the same run, so none is
// published as attributed before the others are known. Returns the checks with
// failure_group: the key for a finished watch that has one (the first sorted, a
// group of one included), null otherwise. A pending member becomes failed, or
// timeout when no member failed.
function groupFailures(checks) {
  const list = (checks || []).map((c) => Object.assign({}, c, { keys: failureKeys(c.detail) }));
  const finished = (c) => c.status === 'failed' || c.status === 'timeout';
  const byKey = {};
  for (const c of list) for (const k of c.keys) (byKey[k] = byKey[k] || []).push(c);
  for (const k of Object.keys(byKey).sort()) {
    const members = byKey[k];
    if (members.length < 2 || !members.some(finished)) continue;
    const status = members.some((c) => c.status === 'failed') ? 'failed' : 'timeout';
    for (const c of members) {
      if (c.failure_group) continue;
      c.failure_group = k;
      if (!finished(c)) c.status = status;
    }
  }
  const out = list.map(({ keys, ...c }) => Object.assign(c, { failure_group: c.failure_group || (finished(c) && keys.length ? keys[0] : null) }));
  // A finished watch whose failing target was already failing joins the
  // earlier failure's group.
  for (const c of out) {
    const cause = finished(c) ? preexistingCause(c) : null;
    if (cause && cause.failure_group) c.failure_group = cause.failure_group;
  }
  return out;
}

// preexistingFailures: the targets of one merge that were already failing
// before it, and since which earlier merge.
//   targets  from planWatch
//   obs      {merge_sha, merged_at, reads, compare}, as for evaluateWatch
//   history  the repo's other watches [{id, pr, merge_sha, merged_at, status,
//            failure_group, detail}], any status
// A target was already failing when an earlier merge's watch finished failed or
// timeout with it not ok, and no watch merged after that one reports it ok. A
// Kustomization also was when it is Ready=False at a revision that predates the
// merge: an earlier watched merge, or one the compare API says is behind.
// Returns [{id, pr, merge_sha, failure_group, source}], at most one per target:
// the first failure since the target was last ok.
function preexistingFailures(targets, obs, history) {
  const o = obs || {};
  const at = new Date(o.merged_at).getTime();
  const earlier = (history || []).filter((w) => w && w.merge_sha !== o.merge_sha && new Date(w.merged_at).getTime() < at)
    .sort((a, b) => new Date(a.merged_at).getTime() - new Date(b.merged_at).getTime() || (a.id || 0) - (b.id || 0));
  const out = [];
  for (const t of targets || []) {
    let first = null;
    for (const w of earlier) {
      const d = (Array.isArray(w.detail) ? w.detail : []).find((x) => x && x.id === t.id);
      if (!d) continue;
      if (d.state === 'ok') first = null;
      else if (!first && (w.status === 'failed' || w.status === 'timeout')) first = w;
    }
    let hit = first ? { id: t.id, pr: Number.isInteger(first.pr) ? first.pr : null, merge_sha: first.merge_sha, failure_group: first.failure_group || null, source: 'watch' } : null;
    const read = (o.reads || {})[t.id];
    if (!hit && t.type === 'kustomization' && read && read.statusCode === 200 && read.body) {
      const ready = conditionOf(read.body, 'Ready');
      const rev = revisionSha((read.body.status || {}).lastAttemptedRevision);
      const w = earlier.find((x) => x.merge_sha === rev);
      if (ready && ready.status === 'False' && !KS_WAIT_REASONS.includes(ready.reason) && rev && rev !== o.merge_sha
          && (w || (o.compare || {})[rev] === 'behind')) {
        const key = `${t.id}@${rev}`;
        hit = {
          id: t.id, pr: w && Number.isInteger(w.pr) ? w.pr : null, merge_sha: rev,
          failure_group: (w && w.failure_group) || (FAILURE_GROUP_RE.test(key) ? key : null), source: 'cluster',
        };
      }
    }
    if (hit) out.push(hit);
  }
  return out;
}

// A watch's recorded pre-existing failures with new ones added; one per target,
// the first recorded kept.
function mergePreexisting(stored, fresh) {
  const out = (Array.isArray(stored) ? stored : []).filter((p) => p && typeof p.id === 'string');
  for (const p of fresh || []) if (p && !out.some((q) => q.id === p.id)) out.push(p);
  return out;
}

// The pre-existing failure behind one of a watch's targets that isn't ok, or null.
function preexistingCause(watch) {
  const w = watch || {};
  const failing = new Set((Array.isArray(w.detail) ? w.detail : []).filter((d) => d && d.state !== 'ok').map((d) => d.id));
  return (Array.isArray(w.preexisting) ? w.preexisting : []).find((p) => p && failing.has(p.id)) || null;
}

// The members of a watch's group that failed together, leaving out those that
// joined it because their target was already failing.
function sharedMembers(watch) {
  const w = watch || {};
  if (!Array.isArray(w.group)) return [];
  const joined = (g) => Array.isArray(g.preexisting) && g.preexisting.some((p) => p && p.failure_group && p.failure_group === w.failure_group);
  return w.group.filter((g) => g && !joined(g));
}

// The action for one finished, failed watch: for a target already failing
// before the merge, fix-forward or investigate; for a shared failure (two or
// more watches failing together), investigate; else fix-forward or revert.
function watchAction(watch) {
  const w = watch || {};
  if (preexistingCause(w)) return w.fix_forward === true ? 'fix-forward' : 'investigate';
  if (sharedMembers(w).length >= 2) return 'investigate';
  return w.fix_forward === true ? 'fix-forward' : 'revert';
}

// The Home Assistant alert for one finished watch, or null: none on ok, and one
// per group, sent by its lowest watch id. A watch that joined an earlier
// failure's group sends none; one with no group names both PRs.
// auto_revert: autoRevertExpected (config: the loaded config).
function watchAlert(watch, now, config) {
  const w = watch || {};
  if (!['failed', 'timeout'].includes(w.status)) return null;
  const cause = preexistingCause(w);
  if (cause && Array.isArray(w.group) && w.group.some((g) => g && g.id < w.id)) return null;
  const shared = cause ? [] : sharedMembers(w);
  const group = shared.length >= 2 ? shared.slice().sort((a, b) => a.id - b.id) : null;
  if (group && group[0].id !== w.id) return null;
  const prs = group ? Array.from(new Set(group.map((g) => g.pr))).filter(Number.isInteger).sort((a, b) => a - b)
    : Array.from(new Set([cause ? cause.pr : null, w.pr])).filter(Number.isInteger).sort((a, b) => a - b);
  return {
    source: 'pr-watch', pr: prs[0], prs, status: w.status, action: watchAction(w),
    fix_forward: group ? group.some((g) => g.fix_forward === true) : w.fix_forward === true,
    auto_revert: autoRevertExpected(w, config), checked: now,
  };
}

// Whether the merger will try to revert this finished watch's merge: merge_mode
// isn't off, the action is revert, the merger made the merge (w.merger_merge:
// a triage.merges row; or merged_by is the merger App), and the merge isn't
// itself a revert (w.is_revert).
function autoRevertExpected(watch, config) {
  const w = watch || {};
  if (!config || !config.merger_app_slug || config.merge_mode === 'off') return false;
  if (!FAILED_WATCH_STATUSES.includes(w.status) || watchAction(w) !== 'revert' || w.is_revert === true) return false;
  return w.merger_merge === true || w.merged_by === mergerLoginOf(config);
}

// resolveWatch: whether a failed or timed-out watch's failure has gone.
//   watch {merge_sha, status, targets, detail, resolved_at}
//   obs   {later_ok: [target id], reads: {target id: {statusCode, body}},
//          compare: {sha: compare API status of merge_sha...sha}}
//         later_ok: the targets a watch merged later reports ok, with that
//         watch finished ok.
// Each failing target (not ok in the detail; every target if there is no
// detail) must be one of:
//   later-ok  in later_ok;
//   pruned    a Deployment, StatefulSet or HelmRelease that now reads 404,
//             while every Kustomization target of the watch has applied a
//             revision past the merge (compare says ahead) and isn't
//             Ready=False.
// Returns {resolution: later-ok | pruned | null, targets: [{id, by}]}: pruned
// when any target was pruned. A resolved watch, or one not failed, gives null.
function resolveWatch(watch, obs) {
  const w = watch || {};
  const o = obs || {};
  const none = { resolution: null, targets: [] };
  if (!FAILED_WATCH_STATUSES.includes(w.status) || w.resolved_at || !SHA_RE.test(String(w.merge_sha))) return none;
  const targets = Array.isArray(w.targets) ? w.targets.filter((t) => t && typeof t.id === 'string') : [];
  const detail = Array.isArray(w.detail) ? w.detail.filter((d) => d && typeof d.id === 'string') : [];
  const failing = detail.length ? detail.filter((d) => d.state !== 'ok').map((d) => d.id) : targets.map((t) => t.id);
  if (!failing.length) return none;
  const laterOk = new Set(Array.isArray(o.later_ok) ? o.later_ok : []);
  const reads = o.reads || {};
  const compare = o.compare || {};
  const kss = targets.filter((t) => t.type === 'kustomization');
  const pastMerge = kss.length > 0 && kss.every((k) => {
    const r = reads[k.id];
    if (!r || r.statusCode !== 200 || !r.body) return false;
    const ready = conditionOf(r.body, 'Ready');
    const applied = revisionSha((r.body.status || {}).lastAppliedRevision);
    return !!ready && ready.status !== 'False' && !!applied && applied !== w.merge_sha && compare[applied] === 'ahead';
  });
  const out = [];
  for (const id of failing) {
    if (laterOk.has(id)) { out.push({ id, by: 'later-ok' }); continue; }
    const t = targets.find((x) => x.id === id);
    const r = reads[id];
    if (t && ['deployment', 'statefulset', 'helmrelease'].includes(t.type) && r && r.statusCode === 404 && pastMerge) {
      out.push({ id, by: 'pruned' });
      continue;
    }
    return none;
  }
  return { resolution: out.some((x) => x.by === 'pruned') ? 'pruned' : 'later-ok', targets: out };
}

// Text outside fenced code blocks.
function outsideCode(text) {
  const out = [];
  let fence = null;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (m) {
      if (!fence) fence = m[1][0];
      else if (m[1][0] === fence) fence = null;
      continue;
    }
    if (!fence) out.push(line);
  }
  return out.join('\n');
}

// fixForward: whether a revert would do more harm than the failure.
//   pr        the PR {body, user: {login}}; reviews, comments: API items
//   files     as for planWatch
//   identities {app_login, bot_login, owner_login}: who may write the marker
// Returns {fix_forward, source}. The marker is a line `rollback: fix-forward`
// outside code and quotes, written by one of those identities.
function fixForward(pr, reviews, comments, files, identities, config) {
  const allowed = new Set(Object.values(identities || {}).filter((l) => typeof l === 'string' && l).map((l) => l.toLowerCase()));
  const by = (x) => !!(x && x.user && typeof x.user.login === 'string' && allowed.has(x.user.login.toLowerCase()));
  const marked = (x) => by(x) && FIX_FORWARD_MARKER.test(outsideCode(x.body));
  if (marked(pr)) return { fix_forward: true, source: 'marker in the PR description' };
  if ((reviews || []).some(marked)) return { fix_forward: true, source: 'marker in a review' };
  if ((comments || []).some(marked)) return { fix_forward: true, source: 'marker in a comment' };

  const packages = (config && config.fix_forward_packages) || [];
  const imageOf = (line) => {
    const kv = keyValue(line);
    return kv && kv.key === 'image' ? parseImageRef(kv.value) : null;
  };
  const repoIn = (lines) => lines.map(keyValue).filter((kv) => kv && kv.key === 'repository').map((kv) => kv.value).find((v) => packages.includes(v));
  let pvcs = 0;
  for (const f of files || []) {
    // Only manifests count: not docs, code, or YAML kept as test data.
    if (!MANIFEST_FILE.test(String(f.filename)) || /(^|\/)(fixtures|testdata)\//.test(String(f.filename))) continue;
    for (const pair of parsePatch(f.patch)) {
      for (const [side, sign] of [[pair.old, -1], [pair.new, 1]]) {
        if (side !== null && /^\s*kind:\s*PersistentVolumeClaim\s*$/.test(side)) pvcs -= sign;
      }
      if (pair.old === pair.new) continue;
      // A changed image line for a listed package, on either side.
      for (const side of [pair.old, pair.new]) {
        const im = imageOf(side);
        if (im && packages.includes(im.depName)) return { fix_forward: true, source: `fix-forward package ${im.depName}` };
      }
      // A chart's image as repository: <package> with its tag changed, or the
      // repository line itself changed.
      const kvOld = keyValue(pair.old);
      const kvNew = keyValue(pair.new);
      const repoLine = [kvOld, kvNew].find((kv) => kv && kv.key === 'repository' && packages.includes(kv.value));
      if (repoLine) return { fix_forward: true, source: `fix-forward package ${repoLine.value}` };
      if (kvOld && kvNew && kvOld.key === 'tag' && kvNew.key === 'tag' && kvOld.value !== kvNew.value) {
        const pkg = repoIn(pair.context);
        if (pkg) return { fix_forward: true, source: `fix-forward package ${pkg}` };
      }
      const a = imageOf(pair.old);
      const b = imageOf(pair.new);
      const va = a ? parseVersion(a.tag) : null;
      const vb = b ? parseVersion(b.tag) : null;
      if (a && b && a.depName === 'postgres' && b.depName === 'postgres' && va && vb && va.nums[0] !== vb.nums[0]) {
        return { fix_forward: true, source: 'Postgres major change' };
      }
      if (kvNew && kvNew.key === 'version' && kvOld && kvOld.key === 'version' && kvOld.value !== kvNew.value && /depName=k3s-io\/k3s\b/.test(pair.context.join('\n'))) {
        return { fix_forward: true, source: 'k3s Plan version change' };
      }
    }
    if (f.status === 'removed' && typeof f.patch !== 'string' && /pvc/i.test(String(f.filename))) pvcs++;
    if (typeof f.content === 'string' && f.status !== 'removed') {
      const p = typeof f.patch === 'string' ? patchLines(f.patch) : null;
      // The version line itself must change, not just something in the object.
      const versionChanged = (no) => !p || (no !== undefined && p.touched.has(no));
      for (const d of manifestDocs(f.content)) {
        if (d.kind === 'HelmRelease' && d.chart && packages.includes(d.chart) && versionChanged(d.version_line)) {
          return { fix_forward: true, source: `fix-forward package ${d.chart}` };
        }
        if (d.kind === 'HelmRelease' && d.chart === 'longhorn' && versionChanged(d.version_line)) return { fix_forward: true, source: 'Longhorn chart change' };
        if (d.kind === 'Plan' && /^upgrade\.cattle\.io\//.test(String(d.apiVersion)) && versionChanged(d.plan_version_line)) {
          return { fix_forward: true, source: 'k3s Plan version change' };
        }
      }
    }
  }
  if (pvcs > 0) return { fix_forward: true, source: 'a PersistentVolumeClaim is deleted' };
  return { fix_forward: false, source: null };
}

// Base64 to text (UTF-8), for the contents API. Code nodes have no Buffer
// guarantee, and rules.js loads nothing.
function decodeBase64Utf8(b64) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = String(b64 || '').replace(/[^A-Za-z0-9+/]/g, '');
  const bytes = [];
  for (let i = 0; i + 1 < clean.length; i += 4) {
    const n = [0, 1, 2, 3].map((k) => (i + k < clean.length ? alphabet.indexOf(clean[i + k]) : -1));
    bytes.push((n[0] << 2) | (n[1] >> 4));
    if (n[2] >= 0) bytes.push(((n[1] & 15) << 4) | (n[2] >> 2));
    if (n[3] >= 0) bytes.push(((n[2] & 3) << 6) | n[3]);
  }
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.slice(i, i + 8192));
  try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
}

function watchMarker(sha, status) {
  return `<!-- pr-triage-watch:v1 sha=${sha} status=${status} -->`;
}

// The failure comment: the marker, then fixed templates only. It never
// suggests a revert when fix-forward applies.
function renderWatchComment(watch, config) {
  const failing = (watch.detail || []).filter((d) => d.state !== 'ok');
  const action = watchAction(watch);
  const lines = [
    `### Post-merge check: \`${watch.status}\``,
    '',
    watch.status === 'timeout'
      ? `Merge commit \`${watch.merge_sha.slice(0, 12)}\` had not rolled out ${config.watch_timeout_min} minutes after the merge.`
      : `Merge commit \`${watch.merge_sha.slice(0, 12)}\` failed to roll out.`,
  ];
  if (failing.length) lines.push('', '**Not rolled out**', ...failing.map((d) => `- \`${d.id}\`: ${d.cond}`));
  const cause = preexistingCause(watch);
  if (cause) {
    const at = SHA_RE.test(String(cause.merge_sha)) ? ` (\`${cause.id}\`, revision \`${cause.merge_sha.slice(0, 12)}\`)` : ` (\`${cause.id}\`)`;
    lines.push('', Number.isInteger(cause.pr)
      ? `**Already failing.** Target was already failing from PR ${cause.pr} before this merge${at}.`
      : `**Already failing.** Target was already failing before this merge${at}.`);
    lines.push('', action === 'fix-forward'
      ? `**Fix forward — no revert.** Source: ${watch.fix_forward_source}. Fix the earlier failure first.`
      : '**Investigate.** This merge waited behind the earlier failure; fix that first. Don\'t revert this merge for it.');
  } else if (action === 'investigate') {
    const m = String(watch.failure_group || '').match(/^(kustomization \S+)@([0-9a-f]{40})$/);
    const ks = m ? (failing.find((d) => d.id === m[1]) || {}) : {};
    lines.push('', m
      ? `**Shared failure.** \`${m[1]}\` failed at revision \`${m[2].slice(0, 12)}\` (${ks.cond || 'failed'}), which includes all of these merges:`
      : '**Shared failure.** One Kustomization revision that includes all of these merges failed:');
    lines.push(...sharedMembers(watch).sort((a, b) => a.pr - b.pr || String(a.merge_sha).localeCompare(String(b.merge_sha)))
      .map((g) => `- PR ${g.pr}, merge \`${String(g.merge_sha).slice(0, 12)}\``));
    lines.push('', '**Investigate.** The cause can\'t be attributed to one merge.');
    if (watch.fix_forward) lines.push('', `**This merge is fix forward — don't revert it.** Source: ${watch.fix_forward_source}.`);
  } else {
    lines.push('', action === 'fix-forward'
      ? `**Fix forward — no revert.** Source: ${watch.fix_forward_source}.`
      : autoRevertExpected(watch, config)
        ? '**Revert.** The merger made this merge, so it opens a revert PR and merges it once that PR is eligible. Merging stays stopped until the revert rolls out.'
        : '**Revert by hand.** This merge was not made by an automated merger, so nothing reverts it automatically.');
  }
  lines.push('', '<sub>Written by the PR triage post-merge watcher for this merge commit only. Nothing here reverts anything.</sub>');
  return `${watchMarker(watch.merge_sha, watch.status)}\n${withoutHashRefs(lines.join('\n'))}`;
}

// planWatchPublish: the writes for one finished watch.
//   watch  {repo, pr, merge_sha, status, fix_forward, fix_forward_source, detail,
//           failure_group, preexisting (preexistingFailures),
//           group: [{id, pr, merge_sha, fix_forward, preexisting}] | null}
//   reads  {pr_labels: pages, comments: pages, repo_labels: [name] | null}
//   ctx    {config, patterns, mode: off | labels}
// Returns {action: publish | skip, outcome, actions, mode}. Nothing on ok. On
// failed or timeout, one rollout label (watchAction) and one comment per merge
// SHA; labels are only ever added.
function planWatchPublish(watch, reads, ctx) {
  const config = ctx.config;
  const w = watch || {};
  const plan = { mode: ctx.mode, action: 'skip', outcome: null, reason: null, labels: [], comment: false, actions: [] };
  const skip = (reason) => Object.assign(plan, { reason, outcome: reason === 'up-to-date' ? reason : `skipped-${reason}` });
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(w.repo)) || !Number.isInteger(w.pr) || !SHA_RE.test(String(w.merge_sha)) || !['ok', 'failed', 'timeout'].includes(w.status)) return skip('bad-input');
  if (w.status === 'ok') return skip('up-to-date');
  const patterns = compilePatterns(ctx.patterns);
  if (patterns.list.length === 0 || patterns.invalid > 0) return skip('unhealthy');
  const labels = pagedItems((reads || {}).pr_labels);
  if (!labels) return skip('labels-incomplete');
  const on = labels.map((l) => l && l.name);
  const repoLabels = (reads || {}).repo_labels || [];
  plan.rollout_action = watchAction(w);
  const want = [WATCH_LABELS[plan.rollout_action]];
  plan.labels = want;
  const actions = [];
  for (const name of want) {
    if (on.includes(name)) continue;
    if (!repoLabels.includes(name)) actions.push(Object.assign({ type: 'watch_ensure_label', name }, WATCH_LABEL_STYLES[name]));
    actions.push({ type: 'watch_add_label', name });
  }
  const comments = pagedItems((reads || {}).comments);
  if (!comments) return skip('comments-incomplete');
  const appLogin = appLoginOf(config);
  const posted = comments.some((c) => isAppComment(c, appLogin) && (String(c.body || '').match(WATCH_MARKER_RE) || [])[1] === w.merge_sha);
  if (!posted) {
    const body = renderWatchComment(w, config);
    // A redaction hit drops the comment; the labels are fixed strings.
    if (countMatches(body, patterns.list)) plan.redaction_hit = true;
    else { actions.push({ type: 'create_comment', body }); plan.comment = true; }
  }
  if (!actions.length) return skip('up-to-date');
  return Object.assign(plan, { action: 'publish', outcome: ctx.mode === 'labels' ? 'publishing' : 'planned-only', actions });
}

// ------------------------------------------- local-model review queue

// A local model on the laptop reviews the Renovate PRs the rules leave at
// review. The poll queues one job per head SHA and payload; the laptop claims
// jobs over the TriageModelHook webhooks and posts a result, which is checked
// against the payload it was sent. off: nothing is queued and a claim returns
// no jobs. shadow: results and the outcome a model path would take go to the
// database only, with no GitHub write. on: the publish also writes the
// comment's Model review line, the triage:model-reviewed label, the deep-review
// raise and the model path's automerge-eligible status (planPublish), and the
// merger may merge on the model path (merge.js).
const MODEL_MODES = ['off', 'shadow', 'on'];
const MODEL_VERDICTS = ['low', 'review', 'block'];
const MODEL_OUTCOMES = ['merge', 'escalate'];
const MODEL_REJECTS = ['bad-lease', 'superseded', 'stale-head', 'model-not-allowed', 'bad-schema', 'evidence-not-found'];
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MODEL_DIGEST = /^[0-9a-f]{64}$/;
const MODEL_REASON_CODE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODEL_BODY_KEYS = ['job_id', 'lease_token', 'head_sha', 'model', 'model_digest', 'verdict', 'confidence', 'reasons', 'summary', 'resolve'];
// The payload's fixed heading for the PR body, as the benchmark packets have it.
const MODEL_BODY_HEADING = 'PR BODY (release notes, truncated):';
const MODEL_EVIDENCE_MIN = 12;
const MODEL_EVIDENCE_MAX = 2000;
const MODEL_SUMMARY_MAX = 600;
// resolve: optional, up to this many items, each 1 to MODEL_RESOLVE_ITEM_MAX
// characters after trimming. Shown in the comment in mode on; never part of the outcome.
const MODEL_RESOLVE_MAX = 3;
const MODEL_RESOLVE_ITEM_MAX = 200;
// The most model_diff_max and model_body_max may add up to, in characters.
const MODEL_PAYLOAD_CAPS_MAX = 60000;

function loadModel(cfg) {
  const mode = cfg.model_mode === undefined ? 'off' : cfg.model_mode;
  if (!MODEL_MODES.includes(mode)) throw new Error(`config: model_mode must be one of ${MODEL_MODES.join(', ')}`);
  const int = (key, def, min, max) => {
    const v = cfg[key] === undefined ? def : cfg[key];
    if (!Number.isInteger(v) || v < min || v > max) throw new Error(`config: ${key} must be an integer from ${min} to ${max}`);
    return v;
  };
  // The config parser has no floats: 0.75 arrives as text.
  const raw = cfg.model_merge_min_confidence === undefined ? 0.75 : cfg.model_merge_min_confidence;
  const conf = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
  if (typeof conf !== 'number' || !(conf > 0 && conf <= 1)) throw new Error('config: model_merge_min_confidence must be a number in (0, 1]');
  const allowed = asList(cfg.model_allowed).map((m, i) => {
    const where = `model_allowed[${i}]`;
    checkKeys(where, m, ['name', 'digest']);
    if (typeof m.name !== 'string' || !MODEL_NAME.test(m.name)) throw new Error(`config: ${where} name must be a model name`);
    if (typeof m.digest !== 'string' || !MODEL_DIGEST.test(m.digest)) throw new Error(`config: ${where} digest must be 64 lowercase hex characters`);
    return { name: m.name, digest: m.digest };
  });
  if (mode !== 'off' && allowed.length === 0) throw new Error('config: model_allowed must list a model unless model_mode is off');
  const diffMax = int('model_diff_max', 6000, 1, 100000);
  const bodyMax = int('model_body_max', 12000, 1, 100000);
  // Both caps together keep the payload well inside the model's 32k-token context.
  if (diffMax + bodyMax > MODEL_PAYLOAD_CAPS_MAX) {
    throw new Error(`config: model_diff_max + model_body_max must be at most ${MODEL_PAYLOAD_CAPS_MAX} (is ${diffMax + bodyMax})`);
  }
  return {
    model_mode: mode,
    model_merge_min_confidence: conf,
    model_allowed: allowed,
    model_max_attempts: int('model_max_attempts', 3, 1, 10),
    model_lease_min: int('model_lease_min', 30, 1, 240),
    model_claim_max: int('model_claim_max', 3, 1, 10),
    model_diff_max: diffMax,
    model_body_max: bodyMax,
  };
}

// The first n code points of s (the benchmark cuts Python strings, which
// count code points), and whether anything was cut.
function codePointSlice(s, n) {
  let i = 0;
  let count = 0;
  while (i < s.length && count < n) {
    const c = s.charCodeAt(i);
    const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
    i += c >= 0xd800 && c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff ? 2 : 1;
    count++;
  }
  return { text: s.slice(0, i), cut: i < s.length };
}

// Renovate's update table. R1 owns the version facts, so the table is not
// quotable evidence. The first table only, as the benchmark's
// strip_renovate_table does. [^\n] stands in for Python's . (which matches \r).
const MODEL_TABLE = /This PR contains the following updates:\s*\n(?:[ \t]*\|[^\n]*\n?)+/;
function stripRenovateTable(text) {
  return String(text).replace(MODEL_TABLE, () => '');
}

// The packet the local model reviews, built exactly as the benchmark built
// its packets: title without " - autoclosed", the changed paths, the diff
// (cut at model_diff_max), and the body cut at Renovate's Configuration
// section, without HTML comments, cut at model_body_max. Renovate's table is
// then removed. DEPENDANTS is appended only for a package with dependants.
// Returns {payload, payload_sha, truncated}, or null when the body has no
// release-note text left (nothing for the model to read) or the diff is missing.
function buildModelPayload(pr, files, diff, body, dependants, cfg) {
  if (typeof diff !== 'string' || !pr || typeof pr.title !== 'string') return null;
  const c = cfg || {};
  const diffMax = Number.isInteger(c.model_diff_max) ? c.model_diff_max : 6000;
  const bodyMax = Number.isInteger(c.model_body_max) ? c.model_body_max : 12000;
  const title = pr.title.replace(/\s*-\s*autoclosed\s*$/i, '');
  const paths = (files || []).map((f) => (typeof f === 'string' ? f : f && f.filename)).filter((f) => typeof f === 'string');
  const d = codePointSlice(diff, diffMax);
  let b = String(body || '').split(/\n---\s*\n\s*### Configuration/)[0];
  b = b.replace(/<!--[\s\S]*?-->/g, '');
  const bc = codePointSlice(b, bodyMax);
  if (stripRenovateTable(bc.text).trim() === '') return null;
  let payload = stripRenovateTable(`TITLE: ${title}\nFILES: ${paths.join(', ')}\n\nDIFF:\n${d.text}\n\n${MODEL_BODY_HEADING}\n${bc.text}`);
  const checks = (dependants || []).map((x) => x && x.check).filter((x) => typeof x === 'string' && x.trim() !== '');
  if (checks.length) payload += `\n\nDEPENDANTS:\n${checks.join('\n')}`;
  return { payload, payload_sha: sha256Hex(payload), truncated: d.cut || bc.cut };
}

// The benchmark's norm_md: applied to both the evidence and the payload, so
// a quote that differs only in markdown, links, zero-width spaces or arrows
// still matches.
function normMd(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&#8203;|&#x200b;|​/gi, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*|>#]/g, ' ')
    .replace(/→/g, '->')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

// Each reason's evidence checked against the payload: elided (... or …), under
// MODEL_EVIDENCE_MIN characters once normalised, or not in the normalised
// payload is kept: false. validateModelResult and the merger (merge.js) both
// use this, so the merger re-derives what was kept from the stored payload.
function modelEvidence(reasons, payload) {
  const hay = normMd(payload);
  return (Array.isArray(reasons) ? reasons : []).map((r) => {
    const rr = isPlainObject(r) ? r : {};
    const evidence = typeof rr.evidence === 'string' ? rr.evidence : '';
    const ev = normMd(evidence);
    let why = null;
    if (/\.\.\.|…/.test(evidence)) why = 'elided';
    else if (ev.length < MODEL_EVIDENCE_MIN) why = 'too-short';
    else if (!hay.includes(ev)) why = 'not-found';
    return why ? { code: rr.code, evidence, kept: false, why } : { code: rr.code, evidence, kept: true };
  });
}

// resolve, trimmed, if it has the allowed shape; undefined when absent; null
// for any other shape.
function modelResolve(v) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > MODEL_RESOLVE_MAX) return null;
  const out = [];
  for (const x of v) {
    if (typeof x !== 'string') return null;
    const t = x.trim();
    if (t.length < 1 || t.length > MODEL_RESOLVE_ITEM_MAX) return null;
    out.push(t);
  }
  return out;
}

// Checks one posted result against the job it answers.
//   job   {id, repo, pr, head_sha, payload, payload_sha, truncated, status,
//          lease_token, lease_expired} as the hook loaded it, or null
//   body  the posted JSON: {job_id, lease_token, head_sha, model, model_digest,
//          verdict, confidence, reasons: [{code, evidence}], summary,
//          resolve (optional): [string]}
// Returns {valid, reject_reason, verdict, confidence, reasons, summary, resolve,
// model, model_digest}. resolve is null unless the schema holds. The hard rejects (bad-lease, superseded, stale-head,
// model-not-allowed, bad-schema) are stored and leave the job as it is. A
// reason whose evidence is elided, too short, or not in the payload is kept
// with kept: false; with no reason kept the result is evidence-not-found.
function validateModelResult(job, body, cfg) {
  const b = isPlainObject(body) ? body : {};
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);
  const out = {
    valid: false,
    reject_reason: null,
    verdict: MODEL_VERDICTS.includes(b.verdict) ? b.verdict : null,
    confidence: typeof b.confidence === 'number' && b.confidence >= 0 && b.confidence <= 1 ? b.confidence : null,
    reasons: [],
    summary: str(b.summary, MODEL_SUMMARY_MAX),
    resolve: null,
    model: str(b.model, 128),
    model_digest: str(b.model_digest, 80),
  };
  const reject = (why) => Object.assign(out, { valid: false, reject_reason: why });
  if (!isPlainObject(job)) return reject('bad-lease');
  if (job.status === 'superseded') return reject('superseded');
  if (job.status !== 'claimed' || job.lease_expired !== false || typeof b.lease_token !== 'string'
    || typeof job.lease_token !== 'string' || b.lease_token !== job.lease_token || String(b.job_id) !== String(job.id)) return reject('bad-lease');
  if (b.head_sha !== job.head_sha) return reject('stale-head');
  const digest = typeof b.model_digest === 'string' ? b.model_digest.replace(/^sha256:/, '') : null;
  if (!(cfg.model_allowed || []).some((m) => m.name === b.model && m.digest === digest)) return reject('model-not-allowed');
  const reasonOk = (r) => isPlainObject(r) && Object.keys(r).every((k) => k === 'code' || k === 'evidence')
    && typeof r.code === 'string' && r.code.length <= 40 && MODEL_REASON_CODE.test(r.code)
    && typeof r.evidence === 'string' && r.evidence.length <= MODEL_EVIDENCE_MAX;
  const schemaOk = Object.keys(b).every((k) => MODEL_BODY_KEYS.includes(k))
    && MODEL_VERDICTS.includes(b.verdict)
    && typeof b.confidence === 'number' && Number.isFinite(b.confidence) && b.confidence >= 0 && b.confidence <= 1
    && Array.isArray(b.reasons) && b.reasons.length >= 1 && b.reasons.length <= 3 && b.reasons.every(reasonOk)
    && typeof b.summary === 'string' && b.summary.length <= MODEL_SUMMARY_MAX
    && modelResolve(b.resolve) !== null;
  if (!schemaOk) return reject('bad-schema');
  const resolve = modelResolve(b.resolve);
  if (resolve !== undefined) out.resolve = resolve;
  out.reasons = modelEvidence(b.reasons, job.payload);
  if (!out.reasons.some((r) => r.kept)) return reject('evidence-not-found');
  return Object.assign(out, { valid: true, reject_reason: null });
}

// What a later model path would do with one result: merge only for a valid,
// confident low on a job the payload covered in full, while the rules still
// say review and no R11 render is pending for the head. Everything else,
// a failed job included, escalates.
//   result  {valid, verdict, confidence}
//   job     {status, truncated}
//   prState {verdict: the current rules verdict for the head, r11_pending}
function modelOutcome(result, job, cfg, prState) {
  if (!isPlainObject(job) || job.status === 'failed' || job.status === 'superseded') return 'escalate';
  if (!isPlainObject(result) || result.valid !== true || result.verdict !== 'low') return 'escalate';
  if (typeof result.confidence !== 'number' || !(result.confidence >= cfg.model_merge_min_confidence)) return 'escalate';
  if (job.truncated !== false) return 'escalate';
  if (!isPlainObject(prState) || prState.r11_pending !== false || prState.verdict !== 'review') return 'escalate';
  return 'merge';
}

// Which open PRs' diffs a poll reads for the queue (model_mode shadow or on).
// The heads selectPRs picked come first. The rest of per_run_cap goes to
// catch-up: open, non-draft Renovate PRs whose head is in missing (Start run's
// model_missing: at review, with no pending, claimed or done job), oldest
// first. The PR read URLs node makes the same choice from the same inputs; the
// Triage node uses a diff only for a head chosen here.
//   lists     as selectPRs takes them: [{repo, response}]
//   selected  selectPRs(...).selected
//   missing   ["repo#pr@head_sha"]
// Returns {diff, catch_up, deferred}: the heads to read a diff for, the
// catch-up heads among them, and the catch-up heads left for a later run.
function modelReads(lists, selected, missing, config) {
  if (config.model_mode === 'off') return { diff: [], catch_up: [], deferred: [] };
  const picked = new Set((selected || []).map((s) => `${s.repo}#${s.number}@${s.head_sha}`));
  const want = new Set(Array.isArray(missing) ? missing : []);
  const open = [];
  for (const l of lists || []) {
    const r = l.response || {};
    if (r.statusCode !== 200 || !Array.isArray(r.body)) continue;
    for (const pr of r.body) {
      if (!pr || pr.draft || !pr.user || !pr.head || !config.renovate_logins.includes(pr.user.login)) continue;
      open.push({ key: `${l.repo}#${pr.number}@${pr.head.sha}`, number: pr.number, created_at: pr.created_at });
    }
  }
  open.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
  const fresh = open.filter((o) => picked.has(o.key)).map((o) => o.key);
  const behind = open.filter((o) => !picked.has(o.key) && want.has(o.key)).map((o) => o.key);
  const room = Math.max(0, config.per_run_cap - picked.size);
  return { diff: fresh.concat(behind.slice(0, room)), catch_up: behind.slice(0, room), deferred: behind.slice(room) };
}

// The payload for one PR, with its dependants' checks: the poll's queue and the
// merger (which rebuilds it to check the stored job) both use this.
//   p  {title, body, user_login, files: GitHub's file list, diff: text}
function modelPayloadFor(p, config) {
  const ctx = buildContext({ pr: { user_login: p.user_login, body: p.body || '' }, files: { items: p.files } }, config);
  return buildModelPayload({ title: p.title }, p.files, p.diff, p.body, dependantsOf(ctx, config), config);
}

// One poll's queue work (model_mode shadow or on), for triage.model_queue_sync.
//   prs       per open PR read this run: {repo, number, head_sha, draft,
//             user_login, title, body, files (array | null), diff (string |
//             null), verdict (the current rules verdict for the head | null)}
//   listed    [{repo, open: [number]}]: repos whose open-PR list was read
//   results   results with no outcome yet: {id, valid, verdict, confidence,
//             job_status, truncated, verdict_now, r11_pending}
// Returns null in mode off, else {enqueue, seen, listed, outcomes}. seen.known
// is false when the head's state couldn't be read: its jobs for other heads
// are superseded, its own are left alone.
function planModelQueue(prs, listed, results, config) {
  if (config.model_mode === 'off') return null;
  const enqueue = [];
  const seen = [];
  for (const p of prs || []) {
    if (!p || !Number.isInteger(p.number) || !SHA_RE.test(String(p.head_sha))) continue;
    const entry = { repo: p.repo, pr: p.number, head_sha: p.head_sha, known: true, payload_sha: null };
    seen.push(entry);
    const eligible = !p.draft && config.renovate_logins.includes(p.user_login) && p.verdict === 'review';
    if (!eligible) {
      // No verdict yet for this head (capped, or a new ruleset): unknown.
      if (p.verdict === null || p.verdict === undefined) entry.known = false;
      continue;
    }
    if (!Array.isArray(p.files) || typeof p.diff !== 'string') { entry.known = false; continue; }
    const built = modelPayloadFor(p, config);
    if (!built) continue;
    entry.payload_sha = built.payload_sha;
    enqueue.push({ repo: p.repo, pr: p.number, head_sha: p.head_sha, payload_sha: built.payload_sha, payload: built.payload, truncated: built.truncated });
  }
  const outcomes = (results || []).map((r) => ({
    id: r.id,
    outcome: modelOutcome(r, { status: r.job_status, truncated: r.truncated }, config, { verdict: r.verdict_now || null, r11_pending: r.r11_pending === true }),
  }));
  return { enqueue, seen, listed: listed || [], outcomes };
}

// The model's word on one head, for the publish (model_mode on). Only the
// head's latest job counts: a result for an older payload of the same head
// keeps its recorded outcome, but is never used here or by the merger.
//   row  {job: the newest job for (repo, pr, head_sha): {id, payload_sha,
//        status, truncated}, result: that job's latest valid result, else the
//        result that finished it (evidence-not-found), or null: {job_id,
//        payload_sha, valid, verdict, confidence, reasons, summary, resolve}}
// Returns null while the latest job has no outcome (pending, claimed,
// superseded, or done with no such result). Otherwise {outcome, failed, valid,
// verdict, confidence, codes, summary, resolve}: outcome is the model's own
// (modelOutcome with the rules at review and no render pending); planPublish
// checks the rules verdict, R11 and overrides itself. A failed job escalates.
function modelForHead(row, config) {
  const job = isPlainObject(row) && isPlainObject(row.job) ? row.job : null;
  if (!job) return null;
  if (job.status === 'failed') {
    return { outcome: 'escalate', failed: true, valid: false, verdict: null, confidence: null, codes: [], summary: null, resolve: [] };
  }
  const res = isPlainObject(row.result) && String(row.result.job_id) === String(job.id) && row.result.payload_sha === job.payload_sha ? row.result : null;
  if (job.status !== 'done' || !res) return null;
  const outcome = modelOutcome(res, { status: job.status, truncated: job.truncated }, config, { verdict: 'review', r11_pending: false });
  const reasons = (Array.isArray(res.reasons) ? res.reasons : [])
    .filter((x) => isPlainObject(x) && typeof x.code === 'string' && x.code.length <= 40 && MODEL_REASON_CODE.test(x.code));
  const kept = reasons.filter((x) => x.kept === true);
  return {
    outcome,
    failed: false,
    valid: res.valid === true,
    verdict: MODEL_VERDICTS.includes(res.verdict) ? res.verdict : null,
    confidence: typeof res.confidence === 'number' && res.confidence >= 0 && res.confidence <= 1 ? res.confidence : null,
    codes: Array.from(new Set((kept.length ? kept : reasons).map((x) => x.code))),
    summary: typeof res.summary === 'string' ? res.summary : null,
    resolve: modelResolve(res.resolve) || [],
  };
}

// Model free text as one plain line: no HTML, no backticks, no link syntax.
function modelText(s, max) {
  return codePointSlice(String(s).replace(/[<>`]/g, ' ').replace(/\]\(/g, '] (').replace(/\s+/g, ' ').trim(), max).text;
}

// The triage comment's Model review line (model_mode on): the outcome, the
// model's verdict and confidence and the reason codes, then the summary and
// up to MODEL_RESOLVE_MAX resolve items. The free text goes through the
// redaction patterns (compiled): any hit drops all of it, leaving the codes
// and the outcome.
function modelLine(model, compiled) {
  if (!model) return null;
  if (model.failed) return '**Model review:** `escalate`: the model review failed (no result after every attempt).';
  const parts = [`**Model review:** \`${model.outcome}\``];
  if (model.verdict) parts.push(`verdict \`${model.verdict}\``);
  if (model.confidence !== null) parts.push(`confidence ${model.confidence.toFixed(2)}`);
  let head = parts.join(', ');
  if (model.codes.length) head += `; reasons ${model.codes.map((c) => `\`${c}\``).join(', ')}`;
  if (!model.valid) head += '; evidence not found in the payload';
  head += '.';
  const summary = model.summary ? modelText(model.summary, MODEL_SUMMARY_MAX) : '';
  const resolve = (model.resolve || []).slice(0, MODEL_RESOLVE_MAX).map((x) => modelText(x, MODEL_RESOLVE_ITEM_MAX)).filter(Boolean);
  if (!summary && !resolve.length) return head;
  if (countMatches([summary].concat(resolve).join('\n'), compiled || [])) return `${head} Summary withheld.`;
  const lines = [head];
  if (summary) lines.push('', `Summary: ${summary}`);
  if (resolve.length) lines.push('', 'To resolve:', ...resolve.map((x) => `- ${x}`));
  return lines.join('\n');
}

// ---------------------------------------------------------------- Dependency Dashboard watch

// TriageDashboard01: which of the updates Renovate is holding could go ahead.
// Four checks per item, each with its evidence, then one state. Nothing here
// writes: the workflow stores the rows in triage.dashboard_items.

// off: no run. shadow: database only. on is rejected until there is something to publish.
const DASHBOARD_MODES = ['off', 'shadow', 'on'];
const DASHBOARD_STATES = ['ready', 'wait', 'needs-reading', 'blocked', 'info', 'gone'];
const DASHBOARD_RESULTS = ['pass', 'wait', 'needs-reading', 'blocked', 'not-run'];
const DASHBOARD_ITEM_MARKERS = { 'approve-branch': 'pending', 'unschedule-branch': 'scheduled', 'recreate-branch': 'closed' };
const DASHBOARD_INFO_SECTIONS = ['scheduled', 'closed'];
const DASHBOARD_REASONS = { scheduled: 'waiting for its Renovate schedule', closed: 'its PR was closed' };
// Package -> GitHub repository (releases, advisories) and endoflife.date
// product. A package not listed is read as owner/name if it looks like one.
// The Read URLs node carries the same map; dashboard.test.js compares them.
const DASHBOARD_SOURCES = {
  'k3s-io/k3s': { github: 'k3s-io/k3s', eol: 'kubernetes' },
  'fluxcd/flux2': { github: 'fluxcd/flux2', eol: 'flux' },
  postgres: { github: null, eol: 'postgresql' },
  'n8nio/n8n': { github: 'n8n-io/n8n', eol: null },
  caddy: { github: 'caddyserver/caddy', eol: null },
  node: { github: 'nodejs/node', eol: 'nodejs' },
  'eclipse-mosquitto': { github: 'eclipse-mosquitto/mosquitto', eol: null },
  'grafana/grafana': { github: 'grafana/grafana', eol: 'grafana' },
  'inventree/inventree': { github: 'inventree/InvenTree', eol: null },
  'alpine/helm': { github: 'helm/helm', eol: null },
  'external-secrets': { github: 'external-secrets/external-secrets', eol: null },
  longhorn: { github: 'longhorn/longhorn', eol: 'longhorn' },
  'cert-manager': { github: 'cert-manager/cert-manager', eol: 'cert-manager' },
  rancher: { github: 'rancher/rancher', eol: 'rancher' },
  traefik: { github: 'traefik/traefik-helm-chart', eol: null },
  'tailscale-operator': { github: 'tailscale/tailscale', eol: null },
  portainer: { github: 'portainer/k8s', eol: null },
  reflector: { github: 'emberstack/kubernetes-reflector', eol: null },
  'node-feature-discovery': { github: 'kubernetes-sigs/node-feature-discovery', eol: null },
  influxdb: { github: 'influxdata/helm-charts', eol: null },
  influxdb2: { github: 'influxdata/helm-charts', eol: null },
  connect: { github: '1Password/connect-helm-charts', eol: null },
};
// Their changes can touch any manifest, so every file read is searched.
const DASHBOARD_WIDE = ['k3s-io/k3s', 'fluxcd/flux2'];
const EOL_API = 'https://endoflife.date/api/v1/products/';
const DAY_MS = 86400000;

function dashboardSource(pkg) {
  const key = String(pkg || '');
  if (Object.prototype.hasOwnProperty.call(DASHBOARD_SOURCES, key)) return DASHBOARD_SOURCES[key];
  return { github: /^[\w.-]+\/[\w.-]+$/.test(key) ? key : null, eol: null };
}

function loadDashboard(cfg) {
  const mode = cfg.dashboard_mode === undefined ? 'off' : cfg.dashboard_mode;
  if (!DASHBOARD_MODES.includes(mode)) throw new Error(`config: dashboard_mode must be one of ${DASHBOARD_MODES.join(', ')}`);
  if (mode === 'on') throw new Error('config: dashboard_mode on is not available yet; use off or shadow');
  const title = cfg.dashboard_issue_title === undefined ? 'Dependency Dashboard' : cfg.dashboard_issue_title;
  if (typeof title !== 'string' || title.trim() !== title || title === '' || title.length > 100) throw new Error('config: dashboard_issue_title must be an issue title');
  const days = (key, v) => {
    if (!Number.isInteger(v) || v < 0 || v > 365) throw new Error(`config: ${key} must be a whole number of days, 0 to 365`);
    return v;
  };
  const ages = cfg.dashboard_min_age_days === undefined ? { patch: 3, minor: 14, major: 14 } : cfg.dashboard_min_age_days;
  checkKeys('dashboard_min_age_days', ages, ['patch', 'minor', 'major']);
  const minAge = {};
  for (const t of ['patch', 'minor', 'major']) minAge[t] = days(`dashboard_min_age_days.${t}`, ages[t]);
  const grace = days('dashboard_first_patch_grace_days', cfg.dashboard_first_patch_grace_days === undefined ? 30 : cfg.dashboard_first_patch_grace_days);
  const seen = new Set();
  const caps = asList(cfg.dashboard_caps).map((c, i) => {
    const where = `dashboard_caps[${i}]`;
    checkKeys(where, c, ['package', 'below', 'clear']);
    checkPackage(where, c.package);
    if (!/^\d+(?:\.\d+){0,3}$/.test(String(c.below))) throw new Error(`config: ${where} below must be a version`);
    if (seen.has(c.package)) throw new Error(`config: ${where} repeats ${c.package}`);
    seen.add(c.package);
    if (c.clear === 'manual') return { package: c.package, below: String(c.below), clear: 'manual' };
    if (!c.clear || typeof c.clear !== 'object') throw new Error(`config: ${where} clear must be manual or cluster_minor_gte`);
    checkKeys(`${where}.clear`, c.clear, ['cluster_minor_gte']);
    if (!/^\d+\.\d+$/.test(String(c.clear.cluster_minor_gte))) throw new Error(`config: ${where} cluster_minor_gte must be a Kubernetes minor such as "1.35"`);
    return { package: c.package, below: String(c.below), clear: { cluster_minor_gte: String(c.clear.cluster_minor_gte) } };
  });
  const links = asList(cfg.dashboard_links).map((l, i) => {
    const where = `dashboard_links[${i}]`;
    checkKeys(where, l, ['package', 'versions', 'target', 'issues']);
    checkPackage(where, l.package);
    if (l.versions !== undefined && l.target !== undefined) throw new Error(`config: ${where} takes versions or target, not both`);
    if (l.versions !== undefined && satisfies('1.0.0', l.versions) === null) throw new Error(`config: ${where} versions must be a version range`);
    if (l.target !== undefined && (typeof l.target !== 'string' || l.target === '')) throw new Error(`config: ${where} target must be a version`);
    const issues = asList(l.issues);
    if (issues.length === 0 || !issues.every((n) => Number.isInteger(n) && n > 0)) throw new Error(`config: ${where} issues must list issue numbers`);
    return { package: l.package, versions: l.versions === undefined ? null : l.versions, target: l.target === undefined ? null : l.target, issues };
  });
  return {
    dashboard_mode: mode, dashboard_issue_title: title, dashboard_min_age_days: minAge,
    dashboard_first_patch_grace_days: grace, dashboard_caps: caps, dashboard_links: links,
  };
}

// A version's numbers without prefix, image suffix or build ("17.12-alpine",
// "v1.35.11+k3s1", "3.0.0"), or null.
function versionCore(raw) {
  const v = parseVersion(raw);
  if (!v) return null;
  return { nums: v.nums, given: v.given, pre: '', text: v.nums.slice(0, Math.max(v.given, v.nums[3] ? 4 : 1)).join('.') };
}

function minorOf(v) {
  return `${v.nums[0]}.${v.nums[1]}`;
}

// The Dashboard's Detected Dependencies: every `name current` line, with the
// updates Renovate lists for it, its manager and its file.
function parseDetected(lines) {
  const out = [];
  let on = false;
  let manager = null;
  let file = null;
  for (const line of lines) {
    if (/^##\s/.test(line)) { on = /^##\s+Detected Dependencies/i.test(line); continue; }
    if (!on) continue;
    const s = line.match(/<summary>(.+?) \(\d+\)<\/summary>/);
    if (s) {
      if (/[/.]/.test(s[1])) file = s[1];
      else { manager = s[1]; file = null; }
      continue;
    }
    const m = line.match(/^\s*-\s+`([^`\s]+)\s+([^`]+)`(?:\s*→\s*\[Updates:\s*(.*)\])?\s*$/);
    if (!m) continue;
    out.push({ package: m[1], current: m[2].trim(), updates: Array.from((m[3] || '').matchAll(/`([^`]+)`/g)).map((x) => x[1]), manager, file });
  }
  return out;
}

// One held update from a marker line's text. Renovate's titles give a short
// target ("v3"); the Updates list has the full version.
function dashboardItem(marker, branch, text, detected) {
  const link = text.match(/^\[(.*)\]\(\.\.\/pull\/(\d+)\)\s*$/);
  const title = (link ? link[1] : text).trim();
  const m = title.match(/\bupdate (?:(dependency|helm release) )?(\S+?)(?: (docker tag|docker digest))? to (\S+)$/i);
  const item = {
    key: branch, section: DASHBOARD_ITEM_MARKERS[marker], package: m ? m[2] : null, current: null, target: m ? m[4] : null,
    update_type: 'unknown', kind: null, pr: link ? parseInt(link[2], 10) : null, files: [],
  };
  if (!m) return item;
  const same = detected.filter((d) => d.package.toLowerCase() === item.package.toLowerCase());
  const want = parseVersion(item.target);
  const fits = (u) => {
    if (u === item.target) return true;
    const v = parseVersion(u);
    return Boolean(v && want && v.build === (want.build || v.build) && v.nums.slice(0, want.given).join('.') === want.nums.slice(0, want.given).join('.'));
  };
  const hit = same.find((d) => d.updates.includes(item.target)) || same.find((d) => d.updates.some(fits));
  const from = hit || same[0];
  if (hit && !hit.updates.includes(item.target)) item.target = hit.updates.find(fits);
  if (from) {
    item.current = from.current;
    item.files = Array.from(new Set((hit ? same.filter((d) => d.updates.includes(item.target)) : same).map((d) => d.file).filter(Boolean)));
  }
  item.kind = /^[a-z0-9.-]+\/v\d+(?:(?:alpha|beta)\d+)?$/.test(item.target) ? 'api'
    : /helm release/i.test(m[1] || '') ? 'chart'
      : m[3] ? 'image' : 'release';
  const a = versionCore(item.current);
  const b = versionCore(item.target);
  if (item.kind === 'api') item.update_type = 'api';
  else if (a && b) item.update_type = classifyUpdate(a.text, b.text);
  return item;
}

const evidence = (source, etagOrSha, value) => ({ source: source || null, etag_or_sha: etagOrSha || null, value: typeof value === 'string' ? value.slice(0, 400) : value });

// Missing evidence means not-run, never a result: every check returns through here.
function dashboardResult(result, list, reason) {
  const ev = (list || []).filter(Boolean);
  const ok = DASHBOARD_RESULTS.includes(result) && ev.length > 0 && ev.every((e) => e.source && e.etag_or_sha);
  const out = { result: ok ? result : 'not-run', evidence: ev };
  if (reason) out.reason = reason;
  return out;
}

// GitHub releases (and endoflife.date's latest versions) as {version, core,
// published, body, source, etag_or_sha}. Drafts, prereleases and tags that
// aren't this package's versions are left out; two tags for one version merge.
function normaliseReleases(list, pkg, source, etag) {
  const seg = String(pkg || '').split('/').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tagRe = new RegExp(`^(?:helm-chart-|${seg}[-@])?(v?\\d+\\.\\d+.*)$`, 'i');
  const by = {};
  for (const r of asList(list)) {
    if (!r || r.draft || r.prerelease) continue;
    const m = String(r.tag_name || '').match(tagRe);
    const v = m ? parseVersion(m[1]) : null;
    if (!v || v.pre) continue;
    const core = versionCore(m[1]);
    const key = core.nums.join('.') + (v.build ? `+${v.build}` : '');
    const e = { version: m[1], core, published: r.published_at || null, body: String(r.body || ''), source: r.html_url || source, etag_or_sha: etag };
    if (!by[key]) by[key] = e;
    else {
      const first = [by[key].published, e.published].filter(Boolean).sort()[0] || null;
      by[key] = Object.assign({}, e.body.length > by[key].body.length ? e : by[key], { published: first });
    }
  }
  return Object.values(by).sort((a, b) => compareVersions(b.core, a.core));
}

function eolReleases(eol) {
  if (!eol || !Array.isArray(eol.releases)) return [];
  return eol.releases.map((r) => r && r.latest).filter((l) => l && versionCore(l.name))
    .map((l) => ({ version: l.name, core: versionCore(l.name), published: l.date || null, body: null, source: eol.url, etag_or_sha: eol.etag }));
}

function findRelease(releases, version) {
  const core = versionCore(version);
  if (!core) return null;
  const same = releases.filter((r) => compareVersions(r.core, core) === 0);
  const v = parseVersion(version);
  return same.find((r) => parseVersion(r.version).build === v.build) || same[0] || null;
}

// Is version a .0 minor or major? Two-part versions (postgres 19.0) patch in
// their second number.
function firstPatch(version, updateType) {
  const v = versionCore(version);
  if (!v || (updateType !== 'minor' && updateType !== 'major')) return null;
  const at = v.given === 2 ? 1 : 2;
  if (v.given < 2 || v.nums[at] !== 0 || (at === 1 && updateType !== 'major')) return null;
  return { nums: v.nums, at };
}

function checkAge(item, releases, now, config) {
  const list = asList(releases);
  const r = findRelease(list, item.target);
  const min = config.dashboard_min_age_days[item.update_type];
  if (!r || !r.published || min === undefined) {
    return dashboardResult('not-run', list.length ? [evidence(list[0].source, list[0].etag_or_sha, `no dated release found for ${item.target}`)] : [], 'release date not found');
  }
  const days = Math.floor((Date.parse(now) - Date.parse(r.published)) / DAY_MS);
  if (!Number.isFinite(days)) return dashboardResult('not-run', [], 'release date not readable');
  const ev = [evidence(r.source, r.etag_or_sha, `${r.version} released ${r.published.slice(0, 10)}, ${days} days ago; ${item.update_type} needs ${min}`)];
  if (days < min) return dashboardResult('wait', ev, `released ${days} of ${min} days ago`);
  const first = firstPatch(item.target, item.update_type);
  if (first) {
    const next = list.find((x) => x.core.nums.slice(0, first.at).join('.') === first.nums.slice(0, first.at).join('.') && x.core.nums[first.at] >= 1);
    const grace = config.dashboard_first_patch_grace_days;
    if (next) ev.push(evidence(next.source, next.etag_or_sha, `first patch out: ${next.version}`));
    else if (days < grace) {
      return dashboardResult('wait', ev, `a .0 release with no patch yet; ${days} of ${grace} days`);
    } else ev.push(evidence(r.source, r.etag_or_sha, `no patch release yet, past the ${grace}-day wait`));
  }
  return dashboardResult('pass', ev);
}

// Does an advisory's ranges cover this version? GitHub lists one "< fixed"
// range per maintained line, so the range for the version's own line decides.
function advisoryCovers(ranges, version) {
  const core = versionCore(version);
  if (!core) return { hit: false, unread: 0 };
  let unread = 0;
  let hit = false;
  const uppers = [];
  for (const raw of ranges) {
    const range = String(raw || '').trim();
    const only = range.match(/^<=?\s*v?(\d+(?:\.\d+)*)[^\s,]*$/);
    const ok = range === '' ? null : satisfies(core.text, range);
    if (ok === null) { unread++; continue; }
    if (only) uppers.push({ ok, bound: versionCore(only[1]) });
    else if (ok) hit = true;
  }
  const line = (n) => uppers.filter((u) => u.bound.nums.slice(0, n).join('.') === core.nums.slice(0, n).join('.'));
  const own = line(2).length ? line(2) : line(1).length ? line(1) : uppers;
  return { hit: hit || own.some((u) => u.ok), unread };
}

// Support of the target's release line, and security advisories. An advisory on the
// current version sets priority; it never changes the result.
function checkSupport(item, eol, advisories) {
  const ev = [];
  let result = 'not-run';
  let reason = null;
  const target = versionCore(item.target);
  if (eol && Array.isArray(eol.releases) && target) {
    const cycle = eol.releases.find((r) => r.name === minorOf(target)) || eol.releases.find((r) => r.name === String(target.nums[0]));
    if (cycle) {
      ev.push(evidence(eol.url, eol.etag, `${cycle.name} ${cycle.isEol ? 'is end of life' : 'is supported'}${cycle.eolFrom ? ` (end of life ${cycle.eolFrom})` : ''}`));
      result = cycle.isEol ? 'needs-reading' : 'pass';
      if (cycle.isEol) reason = `${cycle.name} is end of life`;
    } else {
      ev.push(evidence(eol.url, eol.etag, `${minorOf(target)} is not listed`));
      reason = 'target not in the EOL source';
    }
  } else reason = 'no EOL source';
  let priority = false;
  if (advisories && Array.isArray(advisories.list)) {
    const seg = String(item.package || '').toLowerCase().split('/').pop();
    const repo = String(advisories.repo || '').toLowerCase();
    const ours = (name) => {
      const n = String(name || '').toLowerCase();
      return n === seg || n === repo || n === String(item.package || '').toLowerCase() || n.endsWith(`/${repo}`);
    };
    const current = [];
    const still = [];
    let unread = 0;
    for (const a of advisories.list) {
      const ranges = asList(a.vulnerabilities).filter((v) => v && v.package && ours(v.package.name)).map((v) => v.vulnerable_version_range);
      if (!ranges.length) continue;
      const c = advisoryCovers(ranges, item.current);
      unread += c.unread;
      if (c.hit) current.push(`${a.ghsa_id} (${a.severity || 'unknown'})`);
      if (advisoryCovers(ranges, item.target).hit) still.push(a.ghsa_id);
    }
    priority = current.length > 0;
    const parts = [current.length ? `${current.length} on the current version: ${current.slice(0, 5).join(', ')}` : 'none on the current version'];
    if (still.length) parts.push(`${still.length} on the target: ${still.slice(0, 5).join(', ')}`);
    if (unread) parts.push(`${unread} range(s) not readable`);
    ev.push(evidence(advisories.url, advisories.etag, `advisories: ${parts.join('; ')}`));
    if (still.length) {
      result = 'needs-reading';
      reason = 'an advisory covers the target version';
    }
  }
  return Object.assign(dashboardResult(result, ev, reason), { priority });
}

const BREAKING_RE = /\bbreaking\b|\baction required\b|\burgent upgrade\b|\bmigration (?:guide|steps?|required)\b|\bno longer supported\b|^\s*[-*]?\s*[a-z]+(?:\([^)]*\))?!:/i;

// The lines of a release's notes that carry a marker. A heading ("Breaking
// changes:") brings the bullets under it.
function breakingLines(body) {
  const lines = body.split(/\r?\n/);
  const out = [];
  lines.forEach((l, i) => {
    if (!BREAKING_RE.test(l)) return;
    out.push(l);
    if (!/^\s*#|:[\s*_]*$/.test(l)) return;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') continue;
      if (!/^\s*[-*+]\s|^\s{2,}\S/.test(lines[j])) break;
      out.push(lines[j]);
    }
  });
  return Array.from(new Set(out));
}

// notes: {current, target, releases, reaches_current}. Markers in any release
// after current up to the target mean a person reads them. Backticked names in
// those lines that also appear in the repo's files go into the evidence.
function checkBreaking(notes, repoFiles) {
  const list = asList(notes && notes.releases).filter((r) => r && typeof r.body === 'string');
  const words = (b) => b.replace(/https?:\/\/\S+/g, ' ').replace(/full changelog/gi, ' ').replace(/[^A-Za-z0-9]+/g, '');
  const withText = list.filter((r) => words(r.body) !== '');
  if (!withText.length) return dashboardResult('not-run', [], 'no release notes found');
  const marked = [];
  const names = new Set();
  for (const r of withText) {
    const lines = breakingLines(r.body);
    if (!lines.length) continue;
    marked.push(evidence(r.source, r.etag_or_sha, `${r.version}: ${lines.slice(0, 3).map((l) => l.trim().slice(0, 110)).join(' | ')}`));
    for (const l of lines) for (const m of l.matchAll(/`([A-Za-z][\w./-]{3,80})`/g)) names.add(m[1]);
  }
  if (marked.length) {
    const used = [];
    for (const f of asList(repoFiles)) {
      if (!f || typeof f.text !== 'string') continue;
      const hits = Array.from(names).filter((n) => {
        const parts = n.split('.');
        const last = parts.pop();
        // Alert.spec.summary: only a file with that kind.
        if (parts.length && /^[A-Z]/.test(parts[0]) && !new RegExp(`^\\s*kind:\\s*${parts[0].replace(/\W/g, '\\$&')}\\s*$`, 'm').test(f.text)) return false;
        return last.length >= 4 && new RegExp(`(?<![\\w-])${last.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![\\w-])`).test(f.text);
      });
      if (hits.length) used.push(evidence(f.path, f.sha, `uses ${hits.slice(0, 5).join(', ')}`));
    }
    return dashboardResult('needs-reading', marked.slice(0, 8).concat(used.slice(0, 5)), `breaking-change markers in ${marked.length} release(s)`);
  }
  const target = findRelease(withText, notes.target);
  if (!target || !notes.reaches_current) {
    return dashboardResult('not-run', withText.slice(0, 1).map((r) => evidence(r.source, r.etag_or_sha, `read ${withText.length} release(s)`)), 'release notes incomplete');
  }
  return dashboardResult('pass', [evidence(target.source, target.etag_or_sha, `no breaking-change marker in ${withText.length} release(s)`)]);
}

// clusterVersion: {url, gitVersion, etag_or_sha}. helmIndex: {"chart@version":
// {url, etag, found, kubeVersion}}. item.one_minor: the package moves one
// minor at a time. item.charts: the pinned charts, for a k3s item.
function checkPrereqs(item, clusterVersion, helmIndex) {
  const cluster = clusterVersion && clusterVersion.gitVersion ? clusterVersion : null;
  const clusterEv = cluster ? evidence(cluster.url, cluster.etag_or_sha, `cluster is ${cluster.gitVersion}`) : null;
  const isK3s = item.package === 'k3s-io/k3s';
  const target = versionCore(item.target);
  const ev = [];
  if (isK3s && !cluster) return dashboardResult('not-run', [], 'cluster version not read');
  const from = versionCore(isK3s ? cluster.gitVersion : item.current);
  if (isK3s || item.one_minor) {
    if (!target || !from || target.given < 2) return dashboardResult('not-run', [clusterEv], 'versions not readable');
    const source = isK3s ? clusterEv : evidence(item.source, item.source_sha, `current is ${item.current}`);
    ev.push(source);
    if (target.nums[0] === from.nums[0] && target.nums[1] - from.nums[1] > 1) {
      return dashboardResult('blocked', ev, `needs ${from.nums[0]}.${from.nums[1] + 1}`);
    }
    if (target.nums[0] !== from.nums[0]) return dashboardResult('needs-reading', ev, 'a major step of a package that moves one minor at a time');
  }
  const kube = (key, against) => {
    const fact = (helmIndex || {})[key];
    if (!fact || fact.error || !fact.found) return { key, result: 'not_run', reason: (fact && fact.error) || 'not in the chart index', fact };
    return Object.assign({ key, fact }, evaluateKubeVersion(fact, against));
  };
  let charts = [];
  if (isK3s) charts = asList(item.charts).map((c) => kube(`${c.package}@${c.version}`, { gitVersion: item.target }));
  else if (item.kind === 'chart') charts = [kube(`${item.package}@${item.target}`, cluster)];
  for (const c of charts) {
    if (c.fact && c.fact.url) ev.push(evidence(c.fact.url, c.fact.etag, `${c.key}: ${c.fact.kubeVersion ? `kubeVersion ${c.fact.kubeVersion}` : c.reason || 'no kubeVersion'}${c.result === 'fail' ? ', not met' : ''}`));
  }
  if (item.kind === 'chart' && !isK3s && clusterEv) ev.push(clusterEv);
  const failed = charts.filter((c) => c.result === 'fail');
  if (failed.length) return dashboardResult('blocked', ev.filter((e) => e.source && e.etag_or_sha), `kubeVersion not met: ${failed.map((c) => c.key).join(', ')}`);
  const unread = charts.filter((c) => c.result !== 'pass');
  if (unread.length) return dashboardResult('not-run', ev, `chart not checked: ${unread.map((c) => c.key).join(', ')}`);
  if (isK3s && !charts.length) return dashboardResult('not-run', ev, 'pinned charts not read');
  if (item.kind === 'image' && !ev.length) ev.push(evidence(item.source, item.source_sha, 'container image: no chart or cluster version requirement'));
  return dashboardResult('pass', ev, ev.length ? null : 'no prerequisite source');
}

// One version cap: has its condition been met, and what is the newest version
// above it? liveState: {cluster: {url, gitVersion, etag_or_sha}, one_minor, current}.
function evaluateCap(cap, liveState, releases) {
  const live = liveState || {};
  const list = asList(releases);
  const below = versionCore(cap.below);
  const above = list.filter((r) => compareVersions(r.core, below) >= 0);
  const newest = above[0] || null;
  // One minor at a time: the next step is the newest patch of the next minor.
  const from = versionCore(live.current);
  const step = live.one_minor && from
    ? above.find((r) => r.core.nums[0] === from.nums[0] && r.core.nums[1] === from.nums[1] + 1) || null : null;
  const out = {
    status: 'held', newest: newest ? newest.version : null, target: (step || newest || {}).version || null, reason: null,
    releases_read: list.length > 0,
    evidence: newest ? [evidence(newest.source, newest.etag_or_sha, `newest above the cap: ${newest.version}`)] : list.slice(0, 1).map((r) => evidence(r.source, r.etag_or_sha, `nothing at or above ${cap.below}`)),
  };
  if (cap.clear === 'manual') return Object.assign(out, { reason: 'a person clears this cap' });
  const need = cap.clear && cap.clear.cluster_minor_gte;
  const have = live.cluster && versionCore(live.cluster.gitVersion);
  if (!need) return Object.assign(out, { reason: 'no dashboard_caps entry for this cap' });
  if (!have) return Object.assign(out, { status: 'not-run', reason: 'cluster version not read' });
  const met = compareVersions({ nums: [have.nums[0], have.nums[1], 0, 0], pre: '' }, versionCore(need)) >= 0;
  out.evidence.push(evidence(live.cluster.url, live.cluster.etag_or_sha, `cluster is ${live.cluster.gitVersion}; the cap needs ${need}`));
  return Object.assign(out, { status: met ? 'cleared' : 'held', reason: met ? `cluster is at ${minorOf(have)}` : `needs cluster ${need}` });
}

// blocked > needs-reading > wait > ready. A check that did not run needs a
// person, except support: most packages have no EOL source.
function readiness(checks) {
  const c = checks || {};
  const results = ['age', 'support', 'breaking', 'prereqs'].map((k) => {
    const r = c[k] && DASHBOARD_RESULTS.includes(c[k].result) ? c[k].result : 'not-run';
    if (r !== 'not-run') return r;
    return k === 'support' ? 'pass' : 'needs-reading';
  });
  if (c.cap && c.cap.result !== 'pass') results.push(c.cap.result === 'blocked' ? 'blocked' : 'needs-reading');
  for (const s of ['blocked', 'needs-reading', 'wait']) if (results.includes(s)) return s;
  return 'ready';
}

// Two synthetic inputs with known answers. Either wrong means the checks can't
// be trusted, and the run is broken.
function dashboardControls(config, now) {
  const src = 'negative-control';
  const old = new Date(Date.parse(now) - 400 * DAY_MS).toISOString();
  const rel = (version, body) => ({ version, core: versionCore(version), published: old, body, source: src, etag_or_sha: src });
  const releases = [rel('1.0.2', 'BREAKING CHANGE: the old field is gone'), rel('1.0.1', 'Fixes')];
  const item = { package: 'control', kind: 'image', current: '1.0.1', target: '1.0.2', update_type: 'patch', source: src, source_sha: src };
  const checks = {
    age: checkAge(item, releases, now, config), support: checkSupport(item, null, null),
    breaking: checkBreaking({ current: item.current, target: item.target, releases: releases.slice(0, 1), reaches_current: true }, []),
    prereqs: checkPrereqs(item, null, {}),
  };
  const others = checks.age.result === 'pass' && checks.prereqs.result === 'pass';
  const cap = evaluateCap({ package: 'control', below: '1.0.2', clear: { cluster_minor_gte: '1.2' } },
    { cluster: { url: src, gitVersion: 'v1.2.3', etag_or_sha: src }, current: '1.0.1' }, releases);
  return {
    breaking: others && readiness(checks) === 'needs-reading',
    cap: cap.status === 'cleared' && cap.newest === '1.0.2',
  };
}

function dashboardLinks(config, pkg, target) {
  const core = versionCore(target);
  const out = new Set();
  for (const l of config.dashboard_links) {
    if (l.package !== String(pkg || '').toLowerCase()) continue;
    if (l.target !== null && l.target !== target) continue;
    if (l.versions !== null && !(core && satisfies(core.text, l.versions))) continue;
    l.issues.forEach((n) => out.add(n));
  }
  return Array.from(out).sort((a, b) => a - b);
}

// The caps to judge: renovate.json's, each with its dashboard_caps condition.
function dashboardCaps(renovateText, config) {
  return deriveRenovateRules(renovateText).caps.map((c) => {
    const own = config.dashboard_caps.find((d) => capKey(d) === capKey(c));
    return { package: c.package, below: c.below, clear: own ? own.clear : null };
  });
}

const pinnedCharts = (detected, config) => {
  const by = {};
  for (const d of detected) {
    if (d.manager === 'flux' && Object.prototype.hasOwnProperty.call(config.helm_index, d.package)) by[`${d.package}@${d.current}`] = { package: d.package, version: d.current };
  }
  return Object.values(by);
};

// The facts the checks need that carry no credential: Helm indexes, one at a
// time and only the wanted entries kept, and endoflife.date.
async function fetchDashboardFacts(http, dash, caps, config) {
  const want = {};
  const charts = pinnedCharts(dash.detected, config).concat(dash.items.filter((i) => i.kind === 'chart').map((i) => ({ package: i.package, version: i.target })));
  const helm = {};
  for (const c of charts) {
    const base = config.helm_index[c.package];
    if (!base) { helm[`${c.package}@${c.version}`] = { error: 'chart has no helm_index entry in config' }; continue; }
    const url = `${String(base).replace(/\/+$/, '')}/index.yaml`;
    (want[url] = want[url] || []).push(c);
  }
  for (const url of Object.keys(want)) {
    const idx = await fetchChartIndex(http, url);
    for (const c of want[url]) {
      const entry = idx.error ? null : findChartEntry(idx.text, c.package, c.version);
      helm[`${c.package}@${c.version}`] = entry ? { url, etag: idx.etag, found: entry.found, kubeVersion: entry.kubeVersion } : { url, error: idx.error || 'not a Helm index' };
    }
  }
  const eol = {};
  const slugs = new Set(dash.items.concat(caps).map((i) => dashboardSource(i.package).eol).filter(Boolean));
  for (const slug of slugs) {
    const url = EOL_API + slug;
    try {
      const r = await http({ method: 'GET', url, headers: { Accept: 'application/json' } });
      const j = r.statusCode === 200 ? bodyJson(r.body) : null;
      if (j && j.result && Array.isArray(j.result.releases)) eol[slug] = { url, etag: header(r.headers, 'etag') || `sha256:${sha256Hex(bodyText(r.body))}`, releases: j.result.releases };
    } catch (e) { /* no evidence: the check reports not-run */ }
  }
  return { helm, eol };
}

// Every row for triage.dashboard_items, the counts, and the digest's hash.
// input: {config, now, dashboard: {url, etag, body}, renovate: {text}, reads:
// [{kind: releases|advisories|file, repo|path, url, statusCode, etag, json}],
// cluster, helm, eol, previous_digest}. Throws when the Dashboard or
// renovate.json can't be read: rows are then left alone.
function planDashboard(input) {
  const { config, now } = input;
  const dash = parseDashboard(input.dashboard.body);
  if (!dash.detected.length) throw new Error('dashboard: no Detected Dependencies in the issue body');
  const caps = dashboardCaps(input.renovate.text, config);
  const source = { source: input.dashboard.url, source_sha: input.dashboard.etag };
  const good = (kind, repo) => asList(input.reads).find((r) => r.kind === kind && r.repo === repo && r.statusCode === 200 && Array.isArray(r.json));
  const files = asList(input.reads).filter((r) => r.kind === 'file' && r.statusCode === 200 && r.json && typeof r.json.content === 'string')
    .map((r) => ({ path: r.path, sha: r.json.sha, text: decodeBase64Utf8(r.json.content) }));
  const releasesOf = (pkg) => {
    const s = dashboardSource(pkg);
    const r = s.github ? good('releases', s.github) : null;
    const own = r ? normaliseReleases(r.json, pkg, r.url, r.etag) : [];
    return { own, all: own.concat(eolReleases(s.eol ? (input.eol || {})[s.eol] : null)) };
  };
  const judge = (item) => {
    const s = dashboardSource(item.package);
    const rel = releasesOf(item.package);
    const adv = s.github ? good('advisories', s.github) : null;
    const a = versionCore(item.current);
    const b = versionCore(item.target);
    const between = a && b ? rel.own.filter((r) => compareVersions(r.core, a) > 0 && compareVersions(r.core, b) <= 0) : [];
    const full = Object.assign({}, item, source, {
      one_minor: config.one_minor_per_pr.includes(item.package),
      charts: item.package === 'k3s-io/k3s' ? pinnedCharts(dash.detected, config) : [],
    });
    return {
      age: checkAge(full, rel.all, now, config),
      support: checkSupport(full, s.eol ? (input.eol || {})[s.eol] : null, adv ? { repo: s.github, url: adv.url, etag: adv.etag, list: adv.json } : null),
      breaking: checkBreaking({ current: item.current, target: item.target, releases: between, reaches_current: Boolean(a && rel.own.some((r) => compareVersions(r.core, a) <= 0)) },
        files.filter((f) => DASHBOARD_WIDE.includes(item.package) || item.files.includes(f.path))),
      prereqs: checkPrereqs(full, input.cluster, input.helm),
    };
  };
  const row = (item, checks, state, reason) => ({
    key: item.key, section: item.section, package: item.package, current: item.current, target: item.target, update_type: item.update_type, state,
    checks: Object.assign({}, checks, { priority: Boolean(checks.support && checks.support.priority), reason }),
    links: dashboardLinks(config, item.package, item.target),
  });
  const reasonOf = (checks, state) => {
    const rank = { blocked: ['blocked'], 'needs-reading': ['needs-reading', 'not-run'], wait: ['wait'] }[state] || [];
    return Object.keys(checks).filter((k) => rank.includes(checks[k].result) && !(k === 'support' && checks[k].result === 'not-run'))
      .map((k) => `${k}: ${checks[k].reason || checks[k].result}`).join('; ') || null;
  };
  const rows = dash.items.map((item) => {
    const checks = judge(item);
    if (DASHBOARD_INFO_SECTIONS.includes(item.section)) return row(item, checks, 'info', DASHBOARD_REASONS[item.section]);
    const state = readiness(checks);
    return row(item, checks, state, reasonOf(checks, state));
  });
  for (const cap of caps) {
    const own = dash.detected.find((d) => d.package === cap.package);
    const current = own ? own.current : null;
    const ev = evaluateCap(cap, { cluster: input.cluster, one_minor: config.one_minor_per_pr.includes(cap.package), current }, releasesOf(cap.package).all);
    const a = versionCore(current);
    const b = versionCore(ev.target);
    const item = {
      key: `cap:${cap.package}`, section: 'cap', package: cap.package, current, target: ev.target, files: own && own.file ? [own.file] : [],
      update_type: a && b ? classifyUpdate(a.text, b.text) : 'unknown', kind: own && own.manager === 'flux' && config.helm_index[cap.package] ? 'chart' : 'release',
    };
    if (own && own.manager === 'kubernetes') item.kind = 'image';
    const capCheck = Object.assign(dashboardResult({ cleared: 'pass', held: 'blocked' }[ev.status] || 'not-run', ev.evidence, ev.reason), { status: ev.status, below: cap.below, newest: ev.newest });
    if (!ev.target) {
      rows.push(row(item, { cap: capCheck }, ev.releases_read ? 'info' : 'needs-reading', ev.releases_read ? 'nothing released above the cap' : 'releases not read'));
      continue;
    }
    // The chart index is read for listed targets only, so a held chart cap says so in its own check.
    const checks = Object.assign({ cap: capCheck }, judge(item));
    if (capCheck.result !== 'not-run') checks.prereqs = mergeCapPrereq(checks.prereqs, capCheck);
    const state = readiness(checks);
    rows.push(row(item, checks, state, reasonOf(checks, state)));
  }
  const keys = rows.map((r) => r.key);
  if (new Set(keys).size !== keys.length) throw new Error('dashboard: an item is listed twice');
  const counts = {};
  for (const s of DASHBOARD_STATES) if (s !== 'gone') counts[s] = rows.filter((r) => r.state === s).length;
  const digest = sha256Hex(JSON.stringify(rows.map((r) => [r.key, r.target, r.state, r.links, r.checks.priority]).sort((x, y) => (x[0] < y[0] ? -1 : 1))));
  const controls = dashboardControls(config, now);
  return { rows, counts, digest, would_publish: digest !== (input.previous_digest || null), controls, broken: !(controls.breaking && controls.cap) };
}

// A cap's condition is a prerequisite too, so the prereqs check shows it: the
// cleared cap's evidence, or the held cap as its reason.
function mergeCapPrereq(prereqs, cap) {
  const evs = cap.evidence.concat(prereqs.evidence);
  if (cap.result === 'blocked') return dashboardResult('blocked', cap.evidence, `cap <${cap.below} held: ${cap.reason}`);
  if (prereqs.result === 'not-run' && prereqs.reason !== 'no prerequisite source') return dashboardResult('not-run', evs, prereqs.reason);
  const out = dashboardResult(prereqs.result === 'not-run' ? 'pass' : prereqs.result, evs, prereqs.reason && prereqs.result !== 'not-run' ? prereqs.reason : `cap <${cap.below} cleared: ${cap.reason}`);
  return out;
}

const RULES_EXPORTS = {
  RESULTS, VERDICTS, WRITE_MODES, CHECK_IDS, MERGE_MODES,
  parseConfigYaml, loadConfig, reposFromConfigLine, assertReposMatch, parseVersion, compareVersions, satisfies, classifyUpdate,
  parseRenovateTable, extractReleaseNotes, parseImageRef, imageKey, parsePatch, extractChanges,
  pathClass, sha256Hex, parseDashboard, findChartEntry, parseAuthChallenge, amd64InIndex, bodyText, bodyJson,
  fetchClusterVersion, fetchChartIndex, fetchImage, gatherExternalFacts,
  finalize, evaluate, verdictFor, triagePR, newCaches, negativeControl, selectPRs, compilePatterns, carryForward,
  SEVERITY, STATUS_STATES, LABEL_STYLES, PUBLISH_SKIPS, RUN_PUBLISH, ACTION_TYPES, OUTCOME_LABELS, RATE_LIMIT_URL,
  publishMarker, parseMarker, managedLabels, renderTriageComment, pagedItems, isAppComment, appLoginOf,
  triageComments, findOverride, headSince, planPublish,
  AUTOMERGE_DESCRIPTIONS, AUTOMERGE_UPDATE_TYPES, automergeFacts, automergeStatus, packagePathReason, PACKAGE_UPDATE_TYPES,
  watchStaleFromConfigLine, WATCH_STATUSES, IMAGE_LINE, WATCH_LABELS, WATCH_LABEL_STYLES, WATCH_ACTIONS, WATCH_ACTION_TYPES, CLUSTER_PATHS,
  clusterPath, allowedClusterPath, patchLines, manifestDocs, kustomizationFor, planWatch, watchReads, revisionSha,
  evaluateWatch, failureKeys, groupFailures, preexistingFailures, mergePreexisting, preexistingCause, sharedMembers,
  watchAction, watchAlert, outsideCode, fixForward, decodeBase64Utf8,
  autoRevertExpected, resolveWatch, FAILED_WATCH_STATUSES,
  revertMarker, parseRevertMarker, mergerLoginOf, isRevertPr, patchHunks, hunksInverse, revertDiffReason, revertPathCheck, revertStatus,
  watchMarker, renderWatchComment, planWatchPublish,
  R11_MODES, R11_LEVELS, RENDER_STATUSES, RENDER_ERRORS, classifyRender, normaliseRender, appVersionImage, renderErrorCode,
  r11ForRequest, r11Summary, r11Line, r11Cache, checkR11, applyR11, planRenderRequests, r11Results, rawFileUrl, fetchHelmReleaseFiles,
  DRIFT_SECTIONS, DRIFT_KINDS, DRIFT_FILES, deriveRenovateRules, compareRules, renovateRuleKey, rulesDriftLine, rulesFileUrl, touchesRules,
  rulesDriftForPr, planRulesDrift,
  MODEL_MODES, MODEL_VERDICTS, MODEL_OUTCOMES, MODEL_REJECTS, loadModel, buildModelPayload, stripRenovateTable, normMd,
  validateModelResult, modelOutcome, modelReads, planModelQueue,
  MODEL_LABEL, MODEL_EVIDENCE_MIN, MODEL_RESOLVE_MAX, MODEL_RESOLVE_ITEM_MAX, modelEvidence, modelResolve, modelForHead, modelLine, modelPayloadFor,
  DASHBOARD_MODES, DASHBOARD_STATES, DASHBOARD_SOURCES, loadDashboard, versionCore, normaliseReleases, checkAge, checkSupport, checkBreaking,
  checkPrereqs, evaluateCap, readiness, dashboardControls, dashboardCaps, fetchDashboardFacts, planDashboard,
};

if (typeof module !== 'undefined' && module.exports && typeof $input === 'undefined') {
  module.exports = RULES_EXPORTS;
}
