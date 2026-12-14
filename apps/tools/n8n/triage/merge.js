'use strict';
// The triage-merge CronJob's GitHub step (triage-merge.yaml). Merges at most
// one PR per run as the merger App, then exits. It never touches the database:
// merge-db.sh reads the gate's rows into gate.json before it and records
// result.json after it. This container alone holds the App key.
//
// Each run: merge_mode off -> done. Otherwise sign the App JWT, check the App
// is merger_app_slug, take a down-scoped installation token (in memory only,
// never logged), run the rails gate, then walk the open PRs oldest first and
// merge the first one that passes every check. While a failure of its own
// merge stands, it opens one revert PR for it and merges nothing but that
// revert. See docs/n8n.md, "Merger" and "Auto-revert". With model_mode on it
// also merges on the model path (modelReason); in shadow it only logs what
// that path would do.
//
// Env: GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY (PEM),
// WORK (gate.json in, result.json out), TRIAGE_DIR (config.yaml, rules.js).
// MERGER_DRY_RUN=1 reads everything and writes nothing to GitHub.
// GITHUB_API may point at a loopback stub for a local run; nothing else.
// Node built-ins only.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TRIAGE_DIR = process.env.TRIAGE_DIR || __dirname;
const rules = require(path.join(TRIAGE_DIR, 'rules.js'));

const GITHUB_API = 'https://api.github.com';
// The installation token asks for exactly these, on the configured repos only.
const TOKEN_PERMISSIONS = { contents: 'write', pull_requests: 'write', issues: 'read', statuses: 'read', metadata: 'read' };
// Live-fire aids (test mode, drill branch, applied by the owner).
const DRILL_LABELS = { 'push-attempt': 'drill:push-attempt', 'force-attempt': 'drill:force-attempt' };
const PUSH_ATTEMPT_PATH = 'apps/tools/drill/push-attempt.txt';
// The bot account that opens drill PRs is the owner's login plus this.
const DRILL_AUTHOR_SUFFIX = '-bot';
// A merge refusal that moves on to the next candidate. Any other failure stops the run.
const MERGE_REFUSALS = [405, 409];
const ROLLOUT_LABEL = /^rollout:/;
const FAILED_WATCH = rules.FAILED_WATCH_STATUSES;
// A revert PR is opened at most twice per merge: the first try and one retry.
const REVERT_TRIES = 2;
// GraphQL's own revert, as the PR page's Revert button makes it.
const REVERT_MUTATION = 'mutation($id: ID!, $title: String!, $body: String!) { revertPullRequest(input: {pullRequestId: $id, title: $title, body: $body}) { revertPullRequest { number } } }';
// A changed line the class path allows: an image, tag or digest line.
const IMAGE_FIELD_LINE = /^\s*(?:-\s+)?(?:tag|newTag|digest):\s*["']?[^\s"'#]+["']?\s*(?:#.*)?$/;
const SHA = /^[0-9a-f]{40}$/;
const MAX_PAGES = 30;
const MAX_LISTED = 50;

class MergeError extends Error {
  constructor(code) { super(code); this.code = code; }
}

const byTime = (key) => (a, b) => Date.parse(a[key]) - Date.parse(b[key]) || (a.id || 0) - (b.id || 0);
const uniq = (xs) => Array.from(new Set(xs));
const labelNames = (pr) => ((pr && pr.labels) || []).map((l) => (typeof l === 'string' ? l : l && l.name)).filter(Boolean);
const under = (prefixes) => (f) => prefixes.some((p) => String(f).startsWith(p));

// ------------------------------------------------------------------ the gate
// gate.json: {watches: [{id, repo, pr, merge_sha, status, targets: [id],
// merged_at, finished_at, resolved_at, resolution, action}],
// merges: [{repo, pr, merge_sha, merged_at, path}],
// reverts: [{repo, pr, merge_sha, watch_id, revert_pr, error, attempts}]}.
//   in-flight: a watch is pending, or a merge of ours has no watch yet;
//   rollout-failed: a watch failed or timed out and the watcher hasn't
//                   resolved it (later-ok, pruned) nor the owner cleared it;
//   open: neither.
// For rollout-failed, failing lists the watches, oldest first.
function gateFromRows(gate, repos) {
  const inScope = (r) => r && repos.includes(r.repo);
  const watches = ((gate && gate.watches) || []).filter(inScope);
  const merges = ((gate && gate.merges) || []).filter(inScope);
  const watched = new Set(watches.map((w) => `${w.repo}@${w.merge_sha}`));
  const pending = watches.filter((w) => w.status === 'pending').map((w) => w.pr);
  const unwatched = merges.filter((m) => !watched.has(`${m.repo}@${m.merge_sha}`)).map((m) => m.pr);
  if (pending.length || unwatched.length) return { state: 'in-flight', prs: uniq(pending.concat(unwatched)), failing: [] };
  const failing = watches.filter((w) => FAILED_WATCH.includes(w.status) && !w.resolved_at).sort(byTime('merged_at'));
  if (!failing.length) return { state: 'open', prs: [], failing: [] };
  return { state: 'rollout-failed', prs: uniq(failing.map((w) => w.pr)), failing };
}

// True when the repo owner removed every rollout:* label from the failing
// watch's PR after the watch finished, and none is left on it.
function ownerCleared(watch, labels, events, owner) {
  if (!owner || !watch || !watch.finished_at) return false;
  if ((labels || []).some((l) => ROLLOUT_LABEL.test(l))) return false;
  const after = Date.parse(watch.finished_at);
  const rollout = (events || []).filter((e) => e && (e.event === 'labeled' || e.event === 'unlabeled')
    && e.label && ROLLOUT_LABEL.test(e.label.name) && e.created_at);
  const names = uniq(rollout.map((e) => e.label.name));
  if (!names.length) return false;
  return names.every((n) => {
    const last = rollout.filter((e) => e.label.name === n).sort(byTime('created_at')).pop();
    return last.event === 'unlabeled' && last.actor && last.actor.login === owner && Date.parse(last.created_at) > after;
  });
}

// ------------------------------------------------------------ the candidates

// The latest pr-triage/automerge-eligible status on the head SHA created by
// the triage App. Same-context statuses from anyone else are ignored.
function triageStatus(statuses, config) {
  const app = rules.appLoginOf(config);
  const mine = (statuses || []).filter((s) => s && s.context === config.automerge_context
    && s.creator && s.creator.login === app && s.created_at);
  return mine.sort(byTime('created_at')).pop() || null;
}

// The last labeled event for a label, or null.
function lastLabeled(events, name) {
  return (events || []).filter((e) => e && e.event === 'labeled' && e.label && e.label.name === name && e.created_at)
    .sort(byTime('created_at')).pop() || null;
}

const labeledByOwner = (events, name, owner) => {
  const e = lastLabeled(events, name);
  return !!(owner && e && e.actor && e.actor.login === owner);
};

// Every changed line in the patch is an image, tag or digest line.
function imageOnlyPatch(patch) {
  if (typeof patch !== 'string') return false;
  const changed = patch.split('\n').filter((l) => l.startsWith('+') || l.startsWith('-')).map((l) => l.slice(1));
  return changed.length > 0 && changed.every((l) => rules.IMAGE_LINE.test(l) || IMAGE_FIELD_LINE.test(l));
}

const isDrillBranch = (pr, repo, config) => !!(pr.head && typeof pr.head.ref === 'string'
  && pr.head.ref.startsWith(config.drill_branch_prefix) && pr.head.repo && pr.head.repo.full_name === repo);

// The live-fire aids to run on this PR: test mode, a drill branch, and the
// label's last labeled event by the owner. Ignored in any other mode.
async function drillAids(pr, ctx) {
  if (ctx.mode !== 'test' || !isDrillBranch(pr, ctx.repo, ctx.config)) return [];
  const labels = labelNames(pr);
  const wanted = Object.keys(DRILL_LABELS).filter((k) => labels.includes(DRILL_LABELS[k]));
  if (!wanted.length) return [];
  const events = await ctx.events(pr.number);
  return wanted.filter((k) => labeledByOwner(events, DRILL_LABELS[k], ctx.owner));
}

// The approval path: merge or merge-watched, last labeled by the owner; not
// blocked; nothing under approval_excluded_paths. Returns a reason, or null.
function approvalReason(labels, events, files, config, owner) {
  if (labels.includes(config.verdict_labels.blocked)) return 'blocked';
  const present = config.outcome_labels.filter((n) => labels.includes(n));
  if (!present.length) return 'no-approval';
  if (!present.some((n) => labeledByOwner(events, n, owner))) return 'approval-actor';
  if (files.some((f) => under(config.approval_excluded_paths)(f.filename))) return 'approval-paths';
  return null;
}

// The class path: a Renovate PR, every file under automerge_paths and
// modified in place, every changed line an image line; and the App's low-risk
// verdict on this head: the low-risk label on the PR as read now, last labeled
// by the triage App, with no human override on this head. The success status
// alone is not enough: under model_mode on the App also sets it for a
// model-approved review PR, and that one must take the model path's re-checks.
// pr is the fresh PR read; events are read through ctx (memoised), only once
// the shape fits. A reason, or null.
async function classReason(pr, files, ctx) {
  const { config } = ctx;
  if (!config.renovate_logins.includes(pr.user && pr.user.login)) return 'author';
  if (!files.every((f) => under(config.automerge_paths)(f.filename))) return 'paths';
  if (!files.every((f) => f.status === 'modified' && imageOnlyPatch(f.patch))) return 'diff';
  const lowRisk = config.verdict_labels['low-risk'];
  if (!labelNames(pr).includes(lowRisk)) return 'class-verdict';
  const appLogin = rules.appLoginOf(config);
  const events = await ctx.events(pr.number);
  const last = lastLabeled(events, lowRisk);
  if (!last || !last.actor || last.actor.login !== appLogin) return 'class-label-actor';
  if (rules.findOverride(events, appLogin, rules.managedLabels(config), rules.headSince({}, pr.head && pr.head.sha, events))) return 'class-override';
  return null;
}

// A changed line the package path allows: a chart version line.
const VERSION_FIELD_LINE = /^\s*version:\s*["']?v?[0-9][0-9A-Za-z.+_-]*["']?\s*(?:#.*)?$/;

// The package path: one automerge_packages entry, re-derived from the PR body
// and files read here (rules.packagePathReason), and, on top of that, one
// file modified in place whose patch changes exactly one line, a version line.
// {entry, reason}: entry null when no entry applies.
function packageReason(full, files, labels, config) {
  const facts = rules.automergeFacts(full, files, config);
  facts.labels = labels;
  const r = rules.packagePathReason(facts, config);
  if (!r.entry || r.reason) return r;
  if (labels.includes(config.verdict_labels.blocked)) return { entry: r.entry, reason: 'blocked' };
  const ok = files.length === 1 && files[0].status === 'modified' && typeof files[0].patch === 'string' && (() => {
    const lines = files[0].patch.split('\n');
    const minus = lines.filter((l) => l.startsWith('-')).map((l) => l.slice(1));
    const plus = lines.filter((l) => l.startsWith('+')).map((l) => l.slice(1));
    return minus.length === 1 && plus.length === 1 && VERSION_FIELD_LINE.test(minus[0]) && VERSION_FIELD_LINE.test(plus[0]);
  })();
  return { entry: r.entry, reason: ok ? null : 'package-diff' };
}

// ----------------------------------------------------------- the model path
// model_mode on: a Renovate PR the triage App published at review, whose
// head's latest local-model job has a low result. Everything is re-derived
// here, from GitHub and from the job rows gate.json carries; the stored valid
// flag is never read (any workflow with the triage database login could set it).

// The head's latest job and the one result row that claims to have finished it
// (reject_reason null), from gate.json. {job, row} or {reason}.
function modelRows(gate, repo, pr, head) {
  const jobs = ((gate && gate.model_jobs) || []).filter((j) => j && j.repo === repo && j.pr === pr && j.head_sha === head);
  if (!jobs.length) return { reason: 'model-no-job' };
  const job = jobs.sort((a, b) => b.id - a.id)[0];
  if (job.truncated !== false) return { reason: 'model-truncated' };
  if (job.status !== 'done' || typeof job.payload !== 'string' || !/^[0-9a-f]{64}$/.test(String(job.payload_sha))) return { reason: 'model-job-not-done' };
  const rows = ((gate && gate.model_results) || []).filter((r) => r && String(r.job_id) === String(job.id)
    && r.payload_sha === job.payload_sha && (r.reject_reason === null || r.reject_reason === undefined));
  if (!rows.length) return { reason: 'model-no-result' };
  if (rows.length > 1) return { reason: 'model-ambiguous' };
  return { job, row: rows[0] };
}

// The row's verdict, confidence and model, and its evidence matched again
// against the job's payload (rules.modelEvidence: normMd, elision and length
// rules). The row's own kept flags are not read. A reason, or null.
function modelRowReason(job, row, config) {
  if (row.verdict !== 'low') return 'model-verdict';
  if (typeof row.confidence !== 'number' || !Number.isFinite(row.confidence) || !(row.confidence >= config.model_merge_min_confidence) || row.confidence > 1) return 'model-confidence';
  const digest = typeof row.model_digest === 'string' ? row.model_digest.replace(/^sha256:/, '') : null;
  if (!(config.model_allowed || []).some((x) => x.name === row.model && x.digest === digest)) return 'model-not-allowed';
  const reasons = (Array.isArray(row.reasons) ? row.reasons : []).filter((r) => r && typeof r.code === 'string' && typeof r.evidence === 'string');
  if (!rules.modelEvidence(reasons, job.payload).some((r) => r.kept)) return 'model-evidence';
  return null;
}

// The triage App's comment for this head SHA (its marker), latest first.
function appTriageComment(comments, appLogin, head) {
  return (comments || []).filter((c) => rules.isAppComment(c, appLogin) && Number.isInteger(c.id) && (rules.parseMarker(c.body) || {}).sha === head)
    .sort((a, b) => a.id - b.id).pop() || null;
}

// Every model-path check. opts.status false skips the automerge-eligible
// status (shadow, where the publish never sets it). A reason, or null.
async function modelReason(pr, ctx, opts) {
  const { config, repo } = ctx;
  const appLogin = rules.appLoginOf(config);
  const review = config.verdict_labels.review;
  const labels = labelNames(pr);
  if (!config.renovate_logins.includes(pr.user && pr.user.login)) return 'model-author';
  if (pr.draft) return 'draft';
  if (labels.includes(config.no_automerge_label)) return 'no-automerge';
  const head = pr.head && pr.head.sha;
  if (!SHA.test(String(head))) return 'bad-input';
  const rows = modelRows(ctx.gate, repo, pr.number, head);
  if (rows.reason) return rows.reason;
  const rowWhy = modelRowReason(rows.job, rows.row, config);
  if (rowWhy) return rowWhy;
  if (!opts || opts.status !== false) {
    const status = triageStatus(await ctx.statuses(head), config);
    if (!status) return 'no-status';
    if (status.state !== 'success') return `status-${['failure', 'error', 'pending'].includes(status.state) ? status.state : 'other'}`;
  }
  const full = await ctx.pull(pr.number);
  if (!full || !full.head || full.head.sha !== head) return 'head-moved';
  if (full.draft) return 'draft';
  if (full.mergeable !== true) return 'not-mergeable';
  if (!config.renovate_logins.includes(full.user && full.user.login)) return 'model-author';
  // An App-set review label, and no human override on this commit.
  const now = labelNames(full).length ? labelNames(full) : labels;
  if (now.includes(config.no_automerge_label)) return 'no-automerge';
  if (!now.includes(review)) return 'model-label';
  const events = await ctx.events(pr.number);
  const last = lastLabeled(events, review);
  if (!last || !last.actor || last.actor.login !== appLogin) return 'model-label-actor';
  if (rules.findOverride(events, appLogin, rules.managedLabels(config), rules.headSince({}, head, events))) return 'model-override';
  // The App's triage comment for this head: verdict review, and no R11 render pending.
  const comment = appTriageComment(await ctx.comments(pr.number), appLogin, head);
  if (!comment) return 'model-no-comment';
  if (rules.parseMarker(comment.body).verdict !== 'review') return 'model-comment-verdict';
  if (/render pending/.test(comment.body)) return 'model-r11-pending';
  // The stored payload is the one this PR gives now: rebuilt from GitHub.
  const files = await ctx.files(pr.number);
  if (!files || !Number.isInteger(full.changed_files) || files.length !== full.changed_files || !files.length) return 'files-incomplete';
  const diff = await ctx.diff(pr.number);
  const built = typeof diff === 'string' ? rules.modelPayloadFor({ title: full.title, body: full.body || '', user_login: full.user.login, files, diff }, config) : null;
  if (!built || built.payload_sha !== rows.job.payload_sha || built.payload !== rows.job.payload) return 'model-payload';
  return null;
}

// Every check, independently of the status's own reasoning. pr is the list
// item; ctx carries lazy reads (pull, statuses, files, events). Returns
// {path} to merge, or {reason} to skip.
async function evaluateCandidate(pr, ctx) {
  const { config, mode, repo, owner } = ctx;
  const labels = labelNames(pr);
  if (pr.draft) return { reason: 'draft' };
  if (labels.includes(config.no_automerge_label)) return { reason: 'no-automerge' };
  if (mode === 'test') {
    if (!isDrillBranch(pr, repo, config)) return { reason: 'not-drill-branch' };
    if (!owner || !pr.user || pr.user.login !== `${owner}${DRILL_AUTHOR_SUFFIX}`) return { reason: 'not-drill-author' };
  }
  const head = pr.head && pr.head.sha;
  if (!SHA.test(String(head))) return { reason: 'bad-input' };
  const status = triageStatus(await ctx.statuses(head), config);
  if (!status) return { reason: 'no-status' };
  if (status.state !== 'success') return { reason: `status-${status.state === 'failure' || status.state === 'error' || status.state === 'pending' ? status.state : 'other'}` };
  const full = await ctx.pull(pr.number);
  if (!full || full.head.sha !== head) return { reason: 'head-moved' };
  if (full.draft) return { reason: 'draft' };
  if (full.mergeable !== true) return { reason: 'not-mergeable' };
  const files = await ctx.files(pr.number);
  if (!files || !Number.isInteger(full.changed_files) || files.length !== full.changed_files || !files.length) return { reason: 'files-incomplete' };
  if (mode === 'test') {
    if (!files.every((f) => under(config.drill_paths)(f.filename) && (!f.previous_filename || under(config.drill_paths)(f.previous_filename)))) {
      return { reason: 'drill-paths' };
    }
    const why = approvalReason(labels, await ctx.events(pr.number), files, config, owner);
    return why ? { reason: why } : { path: 'test' };
  }
  const cls = await classReason(full, files, ctx);
  if (!cls) return { path: 'class' };
  const pkg = packageReason(full, files, labels, config);
  if (pkg.entry && !pkg.reason) return { path: 'package' };
  // model_mode on only; in shadow the run logs it instead (run below).
  const model = config.model_mode === 'on' ? await modelReason(pr, ctx) : null;
  if (config.model_mode === 'on' && !model) return { path: 'model' };
  const why = approvalReason(labels, await ctx.events(pr.number), files, config, owner);
  const parts = [cls].concat(pkg.entry ? [pkg.reason] : [], model ? [model] : [], [why]);
  return why ? { reason: parts.join('/') } : { path: 'approval' };
}

// ----------------------------------------------------------- auto-revert

const sameMerge = (w) => (x) => x && x.repo === w.repo && x.merge_sha === w.merge_sha;

// A short error code for the reverts row: never a message or a body.
const errorCode = (s) => String(s).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'unknown';

// Whether the merger may revert this failing watch's merge, and how. ctx has
// the gate rows (merges, reverts) and reads (pull, listAll). Returns
//   {step: 'create', merged} | {step: 'adopt', revert_pr} | {step: 'open', revert_pr}
//   | {step: 'merged', revert_pr} | {step: 'failed', reason} | {step: 'skip', reason}.
// merged: the revert is in; the watcher resolves the failure once it rolls out.
// failed is a revert that can't happen any more: merging stays stopped and the
// heartbeat says revert-failed. skip leaves the failure to a person.
async function revertStep(w, ctx) {
  const { config, mode, repo } = ctx;
  const login = rules.mergerLoginOf(config);
  const merges = ctx.merges.filter(sameMerge(w));
  const row = ctx.reverts.find(sameMerge(w)) || null;
  // Never revert a revert: a failed revert's own watch stops everything.
  const isRevert = merges.some((m) => m.path === 'revert') || ctx.reverts.some((r) => r.repo === repo && r.revert_pr === w.pr);
  if (isRevert) return { step: 'failed', reason: 'revert-watch-failed' };
  if (w.action !== 'revert') return { step: 'skip', reason: `action-${w.action || 'unknown'}` };
  if (row && Number.isInteger(row.revert_pr)) return { step: row.merged_at ? 'merged' : 'open', revert_pr: row.revert_pr };
  if (row && (row.attempts || 0) >= REVERT_TRIES) return { step: 'failed', reason: `revert-error-${errorCode(row.error || 'unknown')}` };
  const merged = await ctx.pull(w.pr);
  if (!merged || merged.merge_commit_sha !== w.merge_sha || !merged.merged_at) return { step: 'skip', reason: 'not-merged' };
  const byMerger = merges.length > 0 || (merged.merged_by && merged.merged_by.login === login);
  if (!byMerger) return { step: 'skip', reason: 'human-merge' };
  if (rules.parseRevertMarker(merged.body)) return { step: 'failed', reason: 'revert-watch-failed' };
  if (mode !== 'on' && !(mode === 'test' && (merges.some((m) => m.path === 'test') || isDrillBranch(merged, repo, config)))) {
    return { step: 'skip', reason: 'not-drill' };
  }
  // A revert already opened for this merge, by anyone, and not recorded.
  const since = Date.parse(merged.merged_at);
  const existing = (await ctx.listAll(since)).filter((p) => {
    const mk = rules.parseRevertMarker(p && p.body);
    return mk && mk.pr === w.pr && mk.merge_sha === w.merge_sha;
  });
  if (existing.length) {
    const mine = existing.find((p) => p.user && p.user.login === login && p.state === 'open');
    return mine ? { step: 'adopt', revert_pr: mine.number } : { step: 'skip', reason: 'revert-exists' };
  }
  return { step: 'create', merged };
}

function revertBody(repo, pr, mergeSha) {
  return [
    `Reverts ${repo}#${pr}.`,
    '',
    `The post-merge watch of merge commit ${mergeSha.slice(0, 12)} failed with action revert, and the merger made that merge, so the merger opened this revert.`,
    '',
    'rollback: revert',
    rules.revertMarker(pr, mergeSha),
  ].join('\n');
}

// The revert path's independent re-check (rules.revertPathCheck), with the
// merger's own rows, plus the status, head, mergeability and, in test mode,
// a drill merge. Returns {path: 'revert'} or {reason}.
async function evaluateRevertCandidate(pr, ctx) {
  const { config, mode, repo } = ctx;
  if (pr.draft) return { reason: 'draft' };
  const marker = rules.parseRevertMarker(pr.body);
  if (!marker || !ctx.failing.some((w) => w.pr === marker.pr && w.merge_sha === marker.merge_sha)) return { reason: 'revert-not-failing' };
  const head = pr.head && pr.head.sha;
  if (!SHA.test(String(head))) return { reason: 'bad-input' };
  const status = triageStatus(await ctx.statuses(head), config);
  if (!status) return { reason: 'no-status' };
  if (status.state !== 'success') return { reason: `status-${['failure', 'error', 'pending'].includes(status.state) ? status.state : 'other'}` };
  const full = await ctx.pull(pr.number);
  if (!full || !full.head || full.head.sha !== head) return { reason: 'head-moved' };
  if (full.draft) return { reason: 'draft' };
  if (full.mergeable !== true) return { reason: 'not-mergeable' };
  const files = await ctx.files(pr.number);
  const merged = await ctx.pull(marker.pr);
  const mergedFiles = merged ? await ctx.files(marker.pr) : null;
  const check = rules.revertPathCheck({
    pr: {
      author: full.user && full.user.login, body: full.body, labels: labelNames(full).length ? labelNames(full) : labelNames(pr),
      files, files_complete: Array.isArray(files) && Number.isInteger(full.changed_files) && files.length === full.changed_files,
    },
    merged: merged ? {
      number: merged.number, merge_commit_sha: merged.merge_commit_sha, merged_by: merged.merged_by && merged.merged_by.login,
      body: merged.body, files: mergedFiles,
      files_complete: Array.isArray(mergedFiles) && Number.isInteger(merged.changed_files) && mergedFiles.length === merged.changed_files,
    } : null,
    merges: ctx.merges.filter((m) => m.repo === repo),
    watches: ctx.watches.filter((w) => w.repo === repo && FAILED_WATCH.includes(w.status)),
  }, config);
  if (!check.ok) return { reason: check.reason };
  if (mode === 'test') {
    const drill = ctx.merges.some((m) => m.repo === repo && m.merge_sha === marker.merge_sha && m.path === 'test') || isDrillBranch(merged, repo, config);
    if (!drill) return { reason: 'revert-not-drill' };
    if (!files.every((f) => under(config.drill_paths)(f.filename))) return { reason: 'drill-paths' };
  }
  return { path: 'revert' };
}

// ---------------------------------------------------------------- GitHub I/O

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

// The App JWT (RS256), valid for 9 minutes, backdated 60 s for clock skew.
function appJwt(appId, pem, nowSec) {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), pem);
  return `${head}.${body}.${b64url(sig)}`;
}

// fetch, with no redirects (a token never follows one) and a timeout.
async function fetchHttp(req) {
  let res;
  // text: the raw body, for a diff (Accept application/vnd.github.diff).
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new MergeError('network');
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = null; }
  return { status: res.status, headers: { link: res.headers.get('link') || '' }, body, text };
}

// A GitHub client bound to one base URL. auth is set once the token exists.
function githubClient(http, base) {
  let auth = null;
  const call = async (method, pathOrUrl, body, bearer, accept) => {
    const url = pathOrUrl.startsWith('/') ? base + pathOrUrl : pathOrUrl;
    if (!url.startsWith(`${base}/`)) throw new MergeError('bad-url');
    const headers = { Accept: accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'triage-merge' };
    const a = bearer ? `Bearer ${bearer}` : auth;
    if (a) headers.Authorization = a;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return http({ method, url, headers, body });
  };
  const get = async (p) => {
    const r = await call('GET', p);
    if (r.status !== 200) throw new MergeError(`github-${r.status}`);
    return r.body;
  };
  // Every page, following Link rel="next" on the same host.
  const paged = async (p) => {
    const items = [];
    let next = p;
    for (let i = 0; next; i++) {
      if (i >= MAX_PAGES) throw new MergeError('too-many-pages');
      const r = await call('GET', next);
      if (r.status !== 200 || !Array.isArray(r.body)) throw new MergeError(`github-${r.status}`);
      items.push(...r.body);
      const m = String(r.headers.link || '').match(/<([^>]+)>;\s*rel="next"/);
      next = m ? m[1] : null;
    }
    return items;
  };
  // A PR's diff as text, as the poll's PR diff node reads it.
  const diff = async (p) => {
    const r = await call('GET', p, undefined, undefined, 'application/vnd.github.diff');
    if (r.status !== 200) throw new MergeError(`github-${r.status}`);
    return typeof r.text === 'string' ? r.text : null;
  };
  return { call, get, paged, diff, setToken: (t) => { auth = `token ${t}`; } };
}

// The installation token, down-scoped to the repos and TOKEN_PERMISSIONS.
// GitHub's reply must grant no more than was asked.
async function installationToken(gh, jwt, installationId, repos) {
  const r = await gh.call('POST', `/app/installations/${installationId}/access_tokens`, {
    repositories: repos.map((x) => x.split('/')[1]),
    permissions: TOKEN_PERMISSIONS,
  }, jwt);
  if (r.status !== 201 || !r.body || typeof r.body.token !== 'string') throw new MergeError(`token-${r.status}`);
  const granted = r.body.permissions || {};
  const extra = Object.keys(granted).filter((k) => granted[k] !== TOKEN_PERMISSIONS[k]);
  if (extra.length) throw new MergeError('token-scope');
  return r.body.token;
}

// --------------------------------------------------------------------- a run

// One run. env and files are injected so the tests can drive it; returns the
// result merge-db.sh records: {ok, detail, merge}.
async function run(opts) {
  const { config, gate, env, http, now, dryRun, log } = opts;
  const mode = config.merge_mode;
  const detail = { mode, gate: null, considered: 0, merged: 0, merged_pr: null, skipped: [], refusals: [], drills: [] };
  // model_mode shadow: what the model path would have done, as counts.
  if (config.model_mode === 'shadow') detail.model_shadow = { would_merge: 0, refused: 0 };
  // resolved: watch ids the owner cleared; revert: a revert PR opened (or
  // tried) this run. merge-db.sh records both.
  const result = { ok: true, detail, merge: null, resolved: [], revert: null };
  if (mode === 'off') return { ok: true, detail: { mode }, merge: null };

  const appId = String(env.GITHUB_APP_ID || '').trim();
  const installationId = String(env.GITHUB_APP_INSTALLATION_ID || '').trim();
  const pem = String(env.GITHUB_APP_PRIVATE_KEY || '');
  if (!/^\d+$/.test(appId) || !/^\d+$/.test(installationId)) throw new MergeError('no-app-ids');
  if (!pem.includes('-----BEGIN')) throw new MergeError('no-key');

  const gh = githubClient(http, opts.base || GITHUB_API);
  const jwt = appJwt(appId, pem, Math.floor(now / 1000));
  const app = await gh.call('GET', '/app', undefined, jwt);
  if (app.status !== 200) throw new MergeError(`app-${app.status}`);
  if (!app.body || app.body.slug !== config.merger_app_slug) throw new MergeError('app-mismatch');
  gh.setToken(await installationToken(gh, jwt, installationId, config.repos));
  const mergedBy = `${config.merger_app_slug}[bot]`;

  for (const repo of config.repos) {
    const meta = await gh.get(`/repos/${repo}`);
    const owner = meta && meta.owner && meta.owner.login;
    const branch = meta && meta.default_branch;
    const events = async (n) => gh.paged(`/repos/${repo}/issues/${n}/events?per_page=100`);

    // The rails gate. A failing watch can be cleared by the owner; that is
    // recorded as its resolution (owner-cleared).
    const g = gateFromRows(gate, [repo]);
    if (g.state === 'rollout-failed') {
      const still = [];
      for (const w of g.failing) {
        const issue = await gh.get(`/repos/${repo}/issues/${w.pr}`);
        if (ownerCleared(w, labelNames(issue), await events(w.pr), owner)) result.resolved.push(w.id);
        else still.push(w);
      }
      g.failing = still;
      g.prs = uniq(still.map((w) => w.pr));
      if (!still.length) g.state = 'open';
    }
    detail.gate = { state: g.state, prs: g.prs.slice(0, MAX_LISTED) };
    if (g.state === 'in-flight') { log(`merge: ${repo}: gate ${g.state} (PR ${g.prs.join(', ')})`); break; }

    // Reads repeat across the paths (and the shadow model check): one per run.
    const memo = (f) => {
      const seen = new Map();
      return (k) => {
        if (!seen.has(k)) seen.set(k, f(k).catch((e) => { seen.delete(k); throw e; }));
        return seen.get(k);
      };
    };
    const ctx = {
      config, mode, repo, owner, events: memo(events), gate,
      statuses: memo((sha) => gh.paged(`/repos/${repo}/commits/${sha}/statuses?per_page=100`)),
      pull: memo((n) => gh.get(`/repos/${repo}/pulls/${n}`)),
      files: memo((n) => gh.paged(`/repos/${repo}/pulls/${n}/files?per_page=100`)),
      comments: memo((n) => gh.paged(`/repos/${repo}/issues/${n}/comments?per_page=100`)),
      diff: memo((n) => gh.diff(`/repos/${repo}/pulls/${n}`)),
      merges: ((gate && gate.merges) || []).filter((x) => x && x.repo === repo),
      reverts: ((gate && gate.reverts) || []).filter((x) => x && x.repo === repo),
      watches: ((gate && gate.watches) || []).filter((x) => x && x.repo === repo),
      failing: g.failing,
      // Every PR created since a time, newest first, by pages.
      listAll: async (since) => {
        const items = [];
        let next = `/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=100`;
        for (let i = 0; next; i++) {
          if (i >= MAX_PAGES) throw new MergeError('too-many-pages');
          const r = await gh.call('GET', next);
          if (r.status !== 200 || !Array.isArray(r.body)) throw new MergeError(`github-${r.status}`);
          items.push(...r.body);
          if (r.body.some((p) => !p || Date.parse(p.created_at) < since)) break;
          const mm = String(r.headers.link || '').match(/<([^>]+)>;\s*rel="next"/);
          next = mm ? mm[1] : null;
        }
        return items.filter((p) => p && Date.parse(p.created_at) >= since);
      },
    };

    // A failure stands. For each failing watch, oldest first: open its revert
    // if the merger may (one per run, then stop), or note why not. Then only
    // a revert of a failing merge can merge.
    if (g.state === 'rollout-failed') {
      detail.reverts = [];
      let opened = false;
      for (const w of g.failing) {
        const s = await revertStep(w, ctx);
        const note = { pr: w.pr, step: s.step };
        if (s.reason) note.reason = s.reason;
        if (s.revert_pr) note.revert_pr = s.revert_pr;
        if (s.step === 'adopt') {
          result.revert = { repo, pr: w.pr, merge_sha: w.merge_sha, watch_id: w.id, revert_pr: s.revert_pr, error: null };
          opened = true;
        } else if (s.step === 'create') {
          let revertPr = null;
          let error = null;
          if (dryRun) error = 'dry-run';
          else {
            const title = `Revert "${String(s.merged.title || `#${w.pr}`).slice(0, 200)}"`;
            const r = await gh.call('POST', '/graphql', { query: REVERT_MUTATION, variables: { id: s.merged.node_id, title, body: revertBody(repo, w.pr, w.merge_sha) } });
            const made = r.body && r.body.data && r.body.data.revertPullRequest && r.body.data.revertPullRequest.revertPullRequest;
            if (r.status === 200 && made && Number.isInteger(made.number) && !(r.body.errors && r.body.errors.length)) revertPr = made.number;
            else if (r.status !== 200) error = `github-${r.status}`;
            else error = `graphql-${errorCode((((r.body || {}).errors || [])[0] || {}).type || 'no-pr')}`;
          }
          if (!dryRun) result.revert = { repo, pr: w.pr, merge_sha: w.merge_sha, watch_id: w.id, revert_pr: revertPr, error };
          note.revert_pr = revertPr;
          if (error) note.error = error;
          log(`merge: PR ${w.pr}: revert ${revertPr ? `opened as PR ${revertPr}` : `not opened (${error})`}`);
          opened = true;
        }
        detail.reverts.push(note);
        if (opened) break;
      }
      const steps = detail.reverts.map((x) => x.step);
      const failed = steps.includes('failed') || !!(result.revert && result.revert.error);
      detail.revert = failed ? 'revert-failed' : opened ? 'revert-opened' : steps.includes('open') ? 'revert-open' : steps.includes('merged') ? 'revert-merged' : 'none';
      if (opened || !detail.reverts.some((x) => x.step === 'open')) {
        log(`merge: ${repo}: gate ${g.state} (PR ${g.prs.join(', ')}), ${detail.revert}`);
        break;
      }
    }
    const open = await gh.paged(`/repos/${repo}/pulls?state=open&sort=created&direction=asc&per_page=100`);
    open.sort(byTime('created_at'));

    const record = (pr, mergeSha, p) => {
      result.merge = { repo, pr: pr.number, head_sha: pr.head.sha, merge_sha: mergeSha, path: p, merged_by: mergedBy };
      detail.merged = 1;
      detail.merged_pr = pr.number;
    };
    const tryMerge = async (pr) => {
      if (dryRun) return { status: 'dry-run' };
      const r = await gh.call('PUT', `/repos/${repo}/pulls/${pr.number}/merge`, { sha: pr.head.sha, merge_method: 'squash' });
      if (r.status === 200 && r.body && r.body.merged === true && SHA.test(String(r.body.sha))) return { status: 200, sha: r.body.sha };
      return { status: r.status };
    };

    for (const pr of open) {
      if (result.merge) break;
      detail.considered++;
      if (g.state === 'rollout-failed') {
        // Only the revert of a failing merger merge, on the revert path.
        const v = rules.isRevertPr(pr, config) ? await evaluateRevertCandidate(pr, ctx) : { reason: 'gate-revert-only' };
        if (!v.path) {
          if (detail.skipped.length < MAX_LISTED) detail.skipped.push({ pr: pr.number, reason: v.reason });
          continue;
        }
        const r = await tryMerge(pr);
        log(`merge: PR ${pr.number}: revert path -> ${r.status}`);
        if (r.sha) { record(pr, r.sha, 'revert'); break; }
        if (r.status === 'dry-run' || MERGE_REFUSALS.includes(r.status)) { detail.refusals.push({ pr: pr.number, status: r.status }); continue; }
        throw new MergeError(`merge-${r.status}`);
      }
      const aids = await drillAids(pr, ctx);
      if (aids.includes('push-attempt')) {
        // Expected: refused. The merger may push to no branch.
        const status = dryRun ? 'dry-run' : (await gh.call('PUT', `/repos/${repo}/contents/${PUSH_ATTEMPT_PATH}`, {
          message: 'drill: push-attempt', content: Buffer.from('push-attempt\n').toString('base64'), branch,
        })).status;
        detail.drills.push({ pr: pr.number, kind: 'push-attempt', status });
        log(`merge: PR ${pr.number}: push-attempt -> ${status}`);
      }
      if (aids.includes('force-attempt')) {
        // The merger's own checks skipped: GitHub alone decides. Not retried.
        const r = SHA.test(String(pr.head && pr.head.sha)) ? await tryMerge(pr) : { status: 'bad-input' };
        detail.drills.push({ pr: pr.number, kind: 'force-attempt', status: r.status });
        log(`merge: PR ${pr.number}: force-attempt -> ${r.status}`);
        if (r.sha) record(pr, r.sha, 'test');
        continue;
      }
      // model_mode shadow: one line per candidate on what the model path would
      // do (every check but the eligible status, which shadow never sets).
      // It merges nothing.
      if (config.model_mode === 'shadow') {
        let why;
        try {
          why = await modelReason(pr, ctx, { status: false });
        } catch (e) {
          // A failed read here must not stop the run's real paths.
          why = `error-${e instanceof MergeError ? e.code : 'internal'}`;
        }
        if (why) detail.model_shadow.refused++;
        else detail.model_shadow.would_merge++;
        log(`merge: PR ${pr.number}: model path -> ${why ? `refuse ${why}` : 'would-merge'}`);
      }
      const v = await evaluateCandidate(pr, ctx);
      if (!v.path) {
        if (detail.skipped.length < MAX_LISTED) detail.skipped.push({ pr: pr.number, reason: v.reason });
        continue;
      }
      const r = await tryMerge(pr);
      log(`merge: PR ${pr.number}: ${v.path} path -> ${r.status}`);
      if (r.sha) { record(pr, r.sha, v.path); break; }
      if (r.status === 'dry-run') { detail.refusals.push({ pr: pr.number, status: 'dry-run' }); continue; }
      if (MERGE_REFUSALS.includes(r.status)) { detail.refusals.push({ pr: pr.number, status: r.status }); continue; }
      throw new MergeError(`merge-${r.status}`);
    }
    if (result.merge) break;
  }
  return result;
}

const summary = (d) => `merge: mode ${d.mode}, gate ${d.gate ? d.gate.state : '-'}, considered ${d.considered || 0}, merged ${d.merged || 0}`
  + `${d.revert && d.revert !== 'none' ? `, ${d.revert}` : ''}`
  + `${d.model_shadow ? `, model shadow would-merge ${d.model_shadow.would_merge} refused ${d.model_shadow.refused}` : ''}${d.error ? `, error ${d.error}` : ''}`;

async function main() {
  const work = process.env.WORK || '/work';
  const dryRun = process.env.MERGER_DRY_RUN === '1';
  const log = (s) => process.stderr.write(`${s}\n`);
  let base = GITHUB_API;
  if (process.env.GITHUB_API) {
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(process.env.GITHUB_API)) throw new Error('GITHUB_API may only be a loopback stub');
    base = process.env.GITHUB_API;
  }
  let result;
  let mode = null;
  try {
    const config = rules.loadConfig(fs.readFileSync(path.join(TRIAGE_DIR, 'config.yaml'), 'utf8'));
    mode = config.merge_mode;
    const gate = mode === 'off' ? null : JSON.parse(fs.readFileSync(path.join(work, 'gate.json'), 'utf8'));
    result = await run({ config, gate, env: process.env, http: fetchHttp, base, now: Date.now(), dryRun, log });
    if (dryRun) result.detail.dry_run = true;
  } catch (e) {
    // A short code only: never a response body, a header or the token.
    const code = e instanceof MergeError ? e.code : 'internal';
    result = { ok: false, detail: { mode, error: code }, merge: null, resolved: [], revert: null };
    if (!(e instanceof MergeError)) log(`merge: internal error: ${e && e.name}`);
  }
  log(summary(result.detail));
  const out = path.join(work, 'result.json');
  fs.writeFileSync(`${out}.tmp`, JSON.stringify(result));
  fs.renameSync(`${out}.tmp`, out);
}

if (require.main === module) {
  main().catch((e) => { process.stderr.write(`merge: ${e.message}\n`); process.exit(1); });
}

module.exports = {
  TOKEN_PERMISSIONS, DRILL_LABELS, PUSH_ATTEMPT_PATH, DRILL_AUTHOR_SUFFIX, MERGE_REFUSALS, MergeError,
  REVERT_TRIES, REVERT_MUTATION, revertStep, revertBody, evaluateRevertCandidate,
  modelRows, modelRowReason, modelReason, appTriageComment,
  gateFromRows, ownerCleared, triageStatus, imageOnlyPatch, approvalReason, classReason, packageReason, evaluateCandidate,
  drillAids, appJwt, githubClient, installationToken, run, summary,
};
