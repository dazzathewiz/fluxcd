-- PR triage schema. Applied on every pod start by the triage-schema
-- initContainer, so every statement must be idempotent.

CREATE SCHEMA IF NOT EXISTS triage;

CREATE TABLE IF NOT EXISTS triage.runs (
  id               bigserial PRIMARY KEY,
  started          timestamptz NOT NULL DEFAULT now(),
  finished         timestamptz,
  pr_count         integer,
  -- Must be 'fail' on every run; anything else marks the run broken.
  negative_control text,
  ok               boolean,
  -- Per-repo ETag of the open-PR list, for conditional requests.
  list_etags       jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- The ruleset this run triaged with (see the verdicts table).
  ruleset          text,
  -- The publish outcome: planned-only (write_mode off), skipped-unhealthy,
  -- no-op, published, redaction-hit or failed.
  publish          text
);

CREATE TABLE IF NOT EXISTS triage.verdicts (
  id       bigserial PRIMARY KEY,
  run_id   bigint REFERENCES triage.runs (id) ON DELETE SET NULL,
  repo     text NOT NULL,
  pr       integer NOT NULL,
  head_sha text NOT NULL,
  verdict  text NOT NULL,
  reasons  jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- NULL on a carried row: see carried_from.
  checks   jsonb,
  created  timestamptz NOT NULL DEFAULT now(),
  -- r<sha256(rules.js)[:12]>.c<sha256(config.yaml)[:12]>: the rules and config
  -- that produced this verdict. A new ruleset re-triages open PRs.
  ruleset  text,
  -- Set by hand (or, later, by a write mode) to stop re-triage of this head SHA.
  -- A human verdict is inserted with it set.
  finalised_at timestamptz,
  -- A new ruleset gave the same verdict and check results as this full row, so
  -- this row stores no checks.
  carried_from bigint REFERENCES triage.verdicts (id)
);

-- Migration for tables created before rulesets: one verdict per ruleset.
ALTER TABLE triage.runs ADD COLUMN IF NOT EXISTS ruleset text;
ALTER TABLE triage.verdicts ADD COLUMN IF NOT EXISTS ruleset text;
ALTER TABLE triage.verdicts ADD COLUMN IF NOT EXISTS finalised_at timestamptz;
ALTER TABLE triage.verdicts DROP CONSTRAINT IF EXISTS verdicts_repo_pr_head_sha_key;
CREATE UNIQUE INDEX IF NOT EXISTS verdicts_repo_pr_sha_ruleset_key
  ON triage.verdicts (repo, pr, head_sha, ruleset);

-- Migration for carried verdicts and the human verdict. The constraints are
-- dropped and re-added by name, so a fresh table and an old one end up alike.
ALTER TABLE triage.verdicts ADD COLUMN IF NOT EXISTS carried_from bigint REFERENCES triage.verdicts (id);
ALTER TABLE triage.verdicts ALTER COLUMN checks DROP NOT NULL;
-- needs-claude is now deep-review. The CHECK is dropped, the rows and any
-- reason naming the old level move, and the CHECK comes back without the old
-- value. A second run matches no rows. There is no way back: an older CHECK
-- would reject the moved rows.
ALTER TABLE triage.verdicts DROP CONSTRAINT IF EXISTS verdicts_verdict_check;
UPDATE triage.verdicts SET verdict = 'deep-review' WHERE verdict = 'needs-claude';
UPDATE triage.verdicts
SET reasons = (SELECT jsonb_agg(replace(replace(r, 'package needs Claude: ', 'deep-review package: '), 'needs-claude', 'deep-review') ORDER BY n)
               FROM jsonb_array_elements_text(reasons) WITH ORDINALITY AS e (r, n))
WHERE jsonb_typeof(reasons) = 'array' AND jsonb_array_length(reasons) > 0
  AND reasons::text ~ '(needs-claude|needs Claude)';
ALTER TABLE triage.verdicts ADD CONSTRAINT verdicts_verdict_check
  CHECK (verdict IN ('blocked', 'deep-review', 'review', 'low-risk', 'human'));
-- A row has its own checks or names the full row that has them, never both.
ALTER TABLE triage.verdicts DROP CONSTRAINT IF EXISTS verdicts_checks_or_carried;
ALTER TABLE triage.verdicts ADD CONSTRAINT verdicts_checks_or_carried
  CHECK ((checks IS NULL) <> (carried_from IS NULL));

CREATE INDEX IF NOT EXISTS verdicts_created_idx ON triage.verdicts (created DESC);

-- Reseeded from the n8n-secrets Secret on every pod start.
CREATE TABLE IF NOT EXISTS triage.redaction_patterns (
  pattern text PRIMARY KEY
);

-- config.yaml and rules.js, reloaded on every pod start. Workflows read the
-- config from here; the two sha256 values make up the ruleset. The GitHub App's
-- ID and installation ID are loaded here too (seed.sql); they are identifiers,
-- not secrets, and are not part of the ruleset.
CREATE TABLE IF NOT EXISTS triage.config (
  name   text PRIMARY KEY,
  body   text NOT NULL,
  sha256 text NOT NULL,
  loaded timestamptz NOT NULL DEFAULT now()
);

-- write_mode labels: what the GitHub App published, or would publish, on one
-- head SHA. The published columns (verdict to published_at) change only after
-- every planned write read back as sent. planned and outcome are the latest plan,
-- written on every run that read the PR, in every write_mode.
CREATE TABLE IF NOT EXISTS triage.publications (
  repo           text NOT NULL,
  pr             integer NOT NULL,
  head_sha       text NOT NULL,
  verdict        text,
  ruleset        text,
  -- The verdict label the App left applied (NULL under a human override).
  label          text,
  comment_id     bigint,
  status_state   text,
  published_at   timestamptz,
  -- A triage or outcome label added or removed by anyone but the App on this
  -- head SHA. Labels are then left alone until the next head SHA.
  human_override boolean NOT NULL DEFAULT false,
  override_actor text,
  override_label text,
  -- The actions planPublish returned, and when.
  planned        jsonb,
  planned_at     timestamptz,
  run_id         bigint REFERENCES triage.runs (id) ON DELETE SET NULL,
  -- planned-only, publishing, published, failed, redaction-hit, up-to-date or
  -- skipped-<reason>.
  outcome        text,
  PRIMARY KEY (repo, pr, head_sha)
);
ALTER TABLE triage.runs ADD COLUMN IF NOT EXISTS publish text;
ALTER TABLE triage.publications DROP CONSTRAINT IF EXISTS publications_verdict_check;
ALTER TABLE triage.publications ADD CONSTRAINT publications_verdict_check
  CHECK (verdict IN ('blocked', 'deep-review', 'review', 'low-risk', 'human'));
CREATE INDEX IF NOT EXISTS publications_run_idx ON triage.publications (run_id);
-- The pr-triage/automerge-eligible status last read back as sent on this
-- head SHA. A new one is posted only when either changes.
ALTER TABLE triage.publications ADD COLUMN IF NOT EXISTS automerge_state text,
  ADD COLUMN IF NOT EXISTS automerge_description text;
ALTER TABLE triage.publications DROP CONSTRAINT IF EXISTS publications_automerge_state_check;
ALTER TABLE triage.publications ADD CONSTRAINT publications_automerge_state_check
  CHECK (automerge_state IN ('success', 'failure'));

-- Written by the triage-heartbeat workflow.
CREATE TABLE IF NOT EXISTS triage.heartbeat (
  name         text PRIMARY KEY,
  last_success timestamptz,
  checked      timestamptz NOT NULL
);
-- The heartbeat's last ping to Home Assistant: when, and the HTTP status (NULL
-- on a network error).
ALTER TABLE triage.heartbeat ADD COLUMN IF NOT EXISTS last_ping timestamptz, ADD COLUMN IF NOT EXISTS ping_status integer;

-- The Home Assistant webhook URL, reseeded from the Secret on every pod start.
-- Only the TriageAlertV01 sub-workflow reads it.
CREATE TABLE IF NOT EXISTS triage.alert_target (
  name text PRIMARY KEY,
  url  text NOT NULL
);

-- R10: one row per merge commit watched after a merge to the default branch.
-- Additive only: a revert leaves these tables behind, unused.
CREATE TABLE IF NOT EXISTS triage.watches (
  id                 bigserial PRIMARY KEY,
  repo               text NOT NULL,
  pr                 integer NOT NULL,
  merge_sha          text NOT NULL,
  merged_at          timestamptz NOT NULL,
  merged_by          text,
  -- planWatch's targets and notes.
  targets            jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes              jsonb NOT NULL DEFAULT '[]'::jsonb,
  status             text NOT NULL DEFAULT 'pending'
                     CONSTRAINT watches_status_check CHECK (status IN ('pending', 'ok', 'failed', 'timeout')),
  fix_forward        boolean NOT NULL DEFAULT false,
  fix_forward_source text,
  -- Per target, the failing condition and how many checks in a row saw it.
  fail_streak        jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_detail        jsonb,
  -- planWatchPublish's plan, with the write mode it was made under.
  planned_actions    jsonb,
  published          boolean NOT NULL DEFAULT false,
  publish_outcome    text,
  -- The watcher run that last planned its publish.
  run_id             bigint,
  -- The Home Assistant alert on failed or timeout: at most one 2xx per watch.
  alerted_at         timestamptz,
  alert_status       integer,
  alert_attempts     integer NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now(),
  checked_at         timestamptz,
  finished_at        timestamptz,
  CONSTRAINT watches_repo_pr_merge_sha_key UNIQUE (repo, pr, merge_sha)
);
CREATE INDEX IF NOT EXISTS watches_status_idx ON triage.watches (status, finished_at);

-- Per repo: the newest merged_at the watcher has taken in, and the ETag of
-- the closed-PR listing it read.
CREATE TABLE IF NOT EXISTS triage.watch_cursor (
  repo       text PRIMARY KEY,
  merged_at  timestamptz NOT NULL,
  list_etag  text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per watcher run. The heartbeat reads the last ok one.
CREATE TABLE IF NOT EXISTS triage.watch_runs (
  id          bigserial PRIMARY KEY,
  started     timestamptz NOT NULL DEFAULT now(),
  finished    timestamptz,
  ok          boolean,
  new_merges  integer,
  checked     integer,
  published   integer
);

ALTER TABLE triage.heartbeat ADD COLUMN IF NOT EXISTS watch_last_success timestamptz;

-- R10 shared failures: `kustomization <name>@<sha>`, the Kustomization and
-- revision a finished watch failed on. Watches with the same value are one
-- group. Additive: a revert leaves it unused.
ALTER TABLE triage.watches ADD COLUMN IF NOT EXISTS failure_group text;
CREATE INDEX IF NOT EXISTS watches_failure_group_idx ON triage.watches (repo, failure_group) WHERE failure_group IS NOT NULL;

-- R10 targets already failing before the merge (rules.js preexistingFailures):
-- [{id, pr, merge_sha, failure_group, source}]. Additive: a revert leaves it unused.
ALTER TABLE triage.watches ADD COLUMN IF NOT EXISTS preexisting jsonb NOT NULL DEFAULT '[]'::jsonb;

-- R11: rendered-chart diff. The poll queues one request per HelmRelease chart
-- bump; the triage-render CronJob renders the old and new chart and stores
-- both; the poll classifies them. Additive: a revert leaves these unused.
CREATE TABLE IF NOT EXISTS triage.render_requests (
  id            bigserial PRIMARY KEY,
  repo          text NOT NULL,
  pr            integer NOT NULL,
  head_sha      text NOT NULL,
  -- The HelmRelease file, and the release as Flux names it.
  path          text NOT NULL,
  release       text NOT NULL,
  namespace     text NOT NULL,
  chart         text NOT NULL,
  helm_repo_url text,
  old_version   text NOT NULL,
  new_version   text NOT NULL,
  kube_version  text,
  status        text NOT NULL DEFAULT 'pending'
                CONSTRAINT render_requests_status_check CHECK (status IN ('pending', 'done', 'failed', 'unsupported')),
  attempts      integer NOT NULL DEFAULT 0,
  -- An error code, then a short detail. Never a rendered value.
  error         text,
  requested     timestamptz NOT NULL DEFAULT now(),
  finished      timestamptz,
  CONSTRAINT render_requests_key UNIQUE (repo, pr, head_sha, path, release)
);
CREATE INDEX IF NOT EXISTS render_requests_pending_idx ON triage.render_requests (requested) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS render_requests_finished_idx ON triage.render_requests (finished);

-- One render per side. docs is the helm template output as a JSON array.
CREATE TABLE IF NOT EXISTS triage.renders (
  request_id   bigint NOT NULL REFERENCES triage.render_requests (id) ON DELETE CASCADE,
  side         text NOT NULL CONSTRAINT renders_side_check CHECK (side IN ('old', 'new')),
  -- sha256 of the pulled chart .tgz.
  chart_digest text NOT NULL,
  app_version  text,
  docs         jsonb NOT NULL,
  bytes        integer NOT NULL,
  rendered     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT renders_request_side_key UNIQUE (request_id, side)
);

-- Local-model review (P4). The poll queues one job per PR head and payload
-- the rules leave at review; the laptop claims jobs and posts results through
-- the TriageModelHook webhooks. The triage role reaches both tables only
-- through the definer functions below, and reads them. Additive: a revert
-- leaves them unused.
CREATE TABLE IF NOT EXISTS triage.model_jobs (
  id            bigserial PRIMARY KEY,
  repo          text NOT NULL,
  pr            integer NOT NULL,
  head_sha      text NOT NULL,
  -- sha256 of payload: a new body or diff on the same head is a new job.
  payload_sha   text NOT NULL,
  payload       text NOT NULL,
  -- The diff or the body was cut to fit (model_diff_max, model_body_max).
  truncated     boolean NOT NULL,
  status        text NOT NULL DEFAULT 'pending'
                CONSTRAINT model_jobs_status_check CHECK (status IN ('pending', 'claimed', 'done', 'superseded', 'failed')),
  lease_token   text,
  claimed_by    text,
  lease_expires timestamptz,
  attempts      integer NOT NULL DEFAULT 0,
  created       timestamptz NOT NULL DEFAULT now(),
  finished      timestamptz,
  CONSTRAINT model_jobs_key UNIQUE (repo, pr, head_sha, payload_sha)
);
CREATE INDEX IF NOT EXISTS model_jobs_open_idx ON triage.model_jobs (status, created) WHERE status IN ('pending', 'claimed');

-- One row per posted result, rejected ones included. outcome is what a later
-- model path would do; the poll records it on a result that finished its job
-- (valid, or evidence-not-found), and on the row it adds for a failed job.
CREATE TABLE IF NOT EXISTS triage.model_results (
  id            bigserial PRIMARY KEY,
  job_id        bigint REFERENCES triage.model_jobs (id) ON DELETE SET NULL,
  repo          text,
  pr            integer,
  head_sha      text,
  payload_sha   text,
  model         text,
  model_digest  text,
  verdict       text,
  confidence    double precision,
  -- [{code, evidence, kept, why}]: why is elided, too-short or not-found.
  reasons       jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary       text,
  valid         boolean NOT NULL,
  reject_reason text,
  outcome       text CONSTRAINT model_results_outcome_check CHECK (outcome IN ('merge', 'escalate')),
  received      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_results_pending_idx ON triage.model_results (id) WHERE outcome IS NULL;
-- P4c: the result's optional resolve items, [string] (0 to 3, each 1 to 200
-- characters). Shown in the comment in model_mode on; never part of the
-- outcome. Additive: a revert leaves it unused.
ALTER TABLE triage.model_results ADD COLUMN IF NOT EXISTS resolve jsonb;
CREATE INDEX IF NOT EXISTS model_results_received_idx ON triage.model_results (received);

-- The Dependency Dashboard watch: one row per update Renovate is holding, plus
-- one per version cap (key cap:<package>), written by TriageDashboard01. A row
-- that leaves the Dashboard goes to state gone. checks holds each check's
-- result and evidence.
CREATE TABLE IF NOT EXISTS triage.dashboard_items (
  key          text PRIMARY KEY,
  section      text,
  package      text,
  current      text,
  target       text,
  update_type  text,
  state        text CHECK (state IN ('ready', 'wait', 'needs-reading', 'blocked', 'info', 'gone')),
  checks       jsonb,
  links        int[],
  first_seen   timestamptz,
  last_changed timestamptz,
  last_checked timestamptz
);

-- Retention for the run logs: deletes triage.runs and triage.watch_runs rows
-- started more than 90 days ago, R11 render requests (with their renders,
-- by cascade) requested more than 30 days ago, local-model results and jobs
-- more than 30 days old, and dashboard items gone for more than 30 days, and
-- returns the counts. The heartbeat calls it
-- at most once a day. Runs as its owner, so the triage role needs EXECUTE
-- only (roles.sql), and has no DELETE on any table.
-- verdicts.run_id and publications.run_id are ON DELETE SET NULL;
-- watches.run_id has no FK; model_results.job_id is ON DELETE SET NULL.
CREATE OR REPLACE FUNCTION triage.prune_runs() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
DECLARE
  runs_deleted            bigint;
  watch_runs_deleted      bigint;
  render_requests_deleted bigint;
  model_results_deleted   bigint;
  model_jobs_deleted      bigint;
  dashboard_items_deleted bigint;
BEGIN
  DELETE FROM triage.runs WHERE started < now() - interval '90 days';
  GET DIAGNOSTICS runs_deleted = ROW_COUNT;
  DELETE FROM triage.watch_runs WHERE started < now() - interval '90 days';
  GET DIAGNOSTICS watch_runs_deleted = ROW_COUNT;
  DELETE FROM triage.render_requests WHERE requested < now() - interval '30 days';
  GET DIAGNOSTICS render_requests_deleted = ROW_COUNT;
  DELETE FROM triage.model_results WHERE received < now() - interval '30 days';
  GET DIAGNOSTICS model_results_deleted = ROW_COUNT;
  DELETE FROM triage.model_jobs WHERE created < now() - interval '30 days';
  GET DIAGNOSTICS model_jobs_deleted = ROW_COUNT;
  DELETE FROM triage.dashboard_items WHERE state = 'gone' AND last_changed < now() - interval '30 days';
  GET DIAGNOSTICS dashboard_items_deleted = ROW_COUNT;
  RAISE LOG 'triage.prune_runs: deleted % runs, % watch_runs, % render_requests, % model_results, % model_jobs, % dashboard_items',
    runs_deleted, watch_runs_deleted, render_requests_deleted, model_results_deleted, model_jobs_deleted, dashboard_items_deleted;
  RETURN jsonb_build_object('runs', runs_deleted, 'watch_runs', watch_runs_deleted, 'render_requests', render_requests_deleted,
    'model_results', model_results_deleted, 'model_jobs', model_jobs_deleted, 'dashboard_items', dashboard_items_deleted);
END
$$;

-- Rules drift (renovate.json vs config.yaml): each poll run's live check
-- result, and the rules-drift heartbeat row's state (blob SHA, ETag, result,
-- last alert). Additive: a revert leaves both unused.
ALTER TABLE triage.runs ADD COLUMN IF NOT EXISTS drift jsonb;
ALTER TABLE triage.heartbeat ADD COLUMN IF NOT EXISTS detail jsonb;

-- The triage-merge CronJob (merge.js): one row per PR it merged. merged_by
-- is the merger App's login. path: class or approval (on mode), test (a
-- drill PR). Additive: a revert leaves it unused.
CREATE TABLE IF NOT EXISTS triage.merges (
  id        bigserial PRIMARY KEY,
  repo      text NOT NULL,
  pr        integer NOT NULL,
  head_sha  text NOT NULL,
  merge_sha text NOT NULL,
  path      text NOT NULL CONSTRAINT merges_path_check CHECK (path IN ('class', 'approval', 'test')),
  merged_at timestamptz NOT NULL DEFAULT now(),
  merged_by text NOT NULL,
  CONSTRAINT merges_repo_merge_sha_key UNIQUE (repo, merge_sha)
);

-- The merger's heartbeat: upserts the `merger` row of triage.heartbeat and
-- nothing else. last_success moves only on an ok run. Runs as its owner, so
-- the triage_merge role needs EXECUTE only (roles.sql) and can't write the
-- table. A detail over 8 KiB, or not an object, is replaced.
CREATE OR REPLACE FUNCTION triage.merger_beat(ok boolean, detail jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
DECLARE
  d jsonb := detail;
BEGIN
  IF d IS NULL OR jsonb_typeof(d) <> 'object' OR length(d::text) > 8192 THEN
    d := jsonb_build_object('error', 'bad-detail');
  END IF;
  INSERT INTO triage.heartbeat AS h (name, last_success, checked, detail)
  VALUES ('merger', CASE WHEN ok THEN now() END, now(), d)
  ON CONFLICT (name) DO UPDATE
    SET last_success = CASE WHEN ok THEN now() ELSE h.last_success END,
        checked = now(),
        detail = d;
END
$$;

-- Auto-revert (P9d). Additive: a revert leaves these behind, unused, and the
-- merger falls back to gating on every failed watch.
-- How a failed or timed-out watch's failure went away. The watcher sets
-- later-ok (a later watch reports the target ok) and pruned (the object is
-- gone and its Kustomization applied past the merge); the merger sets
-- owner-cleared through merger_resolve(). The rollout:* label stays either way.
ALTER TABLE triage.watches ADD COLUMN IF NOT EXISTS resolved_at timestamptz,
  ADD COLUMN IF NOT EXISTS resolution text;
ALTER TABLE triage.watches DROP CONSTRAINT IF EXISTS watches_resolution_check;
ALTER TABLE triage.watches ADD CONSTRAINT watches_resolution_check
  CHECK ((resolution IS NULL OR resolution IN ('later-ok', 'pruned', 'owner-cleared'))
         AND (resolution IS NULL) = (resolved_at IS NULL));

-- The merger merges its own revert PRs on the revert path, PRs on the package
-- path (automerge_packages), and, in model_mode on, PRs on the model path.
-- Once a 'package' or 'model' row exists, a narrower check no longer
-- validates: a revert of either here is fixed forward.
ALTER TABLE triage.merges DROP CONSTRAINT IF EXISTS merges_path_check;
ALTER TABLE triage.merges ADD CONSTRAINT merges_path_check CHECK (path IN ('class', 'approval', 'test', 'revert', 'package', 'model'));

-- One row per merge the merger tried to revert: at most one revert per merge,
-- ever. revert_pr is the PR it opened; error the last failure's short code;
-- attempts the tries (merge.js stops at two). merged_at and merge_sha_revert
-- are set when the merger merges the revert. The merger reads and writes it
-- only through the definer functions below.
CREATE TABLE IF NOT EXISTS triage.reverts (
  id               bigserial PRIMARY KEY,
  repo             text NOT NULL,
  pr               integer NOT NULL,
  merge_sha        text NOT NULL,
  watch_id         bigint,
  revert_pr        integer,
  error            text,
  attempts         integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  merged_at        timestamptz,
  merge_sha_revert text,
  CONSTRAINT reverts_repo_merge_sha_key UNIQUE (repo, merge_sha)
);

-- The merger's view of reverts, so its role needs no right on the table.
CREATE OR REPLACE FUNCTION triage.merger_reverts() RETURNS SETOF triage.reverts
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$ SELECT * FROM triage.reverts ORDER BY id $$;

-- The owner removed every rollout:* label from a failing watch's PR (merge.js
-- ownerCleared): records owner-cleared on that watch, and nothing else.
CREATE OR REPLACE FUNCTION triage.merger_resolve(watch_id bigint) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
BEGIN
  UPDATE triage.watches w SET resolved_at = now(), resolution = 'owner-cleared'
  WHERE w.id = merger_resolve.watch_id AND w.status IN ('failed', 'timeout') AND w.resolved_at IS NULL;
  RETURN FOUND;
END
$$;

-- One try at a revert: its PR, or its error code. A row that already names a
-- revert PR never changes, so a merge has at most one.
CREATE OR REPLACE FUNCTION triage.merger_revert(repo text, pr integer, merge_sha text, watch_id bigint, revert_pr integer, error text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
BEGIN
  IF merger_revert.merge_sha !~ '^[0-9a-f]{40}$' OR merger_revert.pr IS NULL
     OR (merger_revert.revert_pr IS NULL) = (merger_revert.error IS NULL)
     OR coalesce(merger_revert.error, '') !~ '^[a-z0-9-]{0,64}$' THEN
    RAISE EXCEPTION 'merger_revert: bad input';
  END IF;
  INSERT INTO triage.reverts AS r (repo, pr, merge_sha, watch_id, revert_pr, error, attempts)
  VALUES (merger_revert.repo, merger_revert.pr, merger_revert.merge_sha, merger_revert.watch_id,
          merger_revert.revert_pr, merger_revert.error, 1)
  ON CONFLICT ON CONSTRAINT reverts_repo_merge_sha_key DO UPDATE
    SET revert_pr = excluded.revert_pr, error = excluded.error, attempts = r.attempts + 1,
        watch_id = coalesce(r.watch_id, excluded.watch_id)
    WHERE r.revert_pr IS NULL;
END
$$;

-- The merger merged a revert PR: marks its row.
CREATE OR REPLACE FUNCTION triage.merger_revert_merged(repo text, revert_pr integer, merge_sha text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
BEGIN
  IF merger_revert_merged.merge_sha !~ '^[0-9a-f]{40}$' THEN
    RAISE EXCEPTION 'merger_revert_merged: bad input';
  END IF;
  UPDATE triage.reverts r SET merged_at = now(), merge_sha_revert = merger_revert_merged.merge_sha
  WHERE r.repo = merger_revert_merged.repo AND r.revert_pr = merger_revert_merged.revert_pr AND r.merged_at IS NULL;
  RETURN FOUND;
END
$$;

-- Local-model review: the webhooks' and the poll's only writes to the model
-- tables. The caller passes the config values (rules.js loadModel); each is
-- clamped here as well.

-- Claim: up to p_max jobs, oldest first, that are pending or whose lease ran
-- out with attempts to spare. One statement: SKIP LOCKED keeps two claims off
-- the same job. Every job claimed gets the same new lease token.
CREATE OR REPLACE FUNCTION triage.model_claim(p_device text, p_max integer, p_lease_min integer, p_max_attempts integer)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
DECLARE
  tok text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  lim integer := least(greatest(coalesce(p_max, 0), 0), 10);
  lease integer := least(greatest(coalesce(p_lease_min, 30), 1), 240);
  tries integer := least(greatest(coalesce(p_max_attempts, 3), 1), 10);
  device text := left(coalesce(nullif(regexp_replace(coalesce(p_device, ''), '[^A-Za-z0-9._-]', '', 'g'), ''), 'unknown'), 64);
  out jsonb;
BEGIN
  WITH picked AS (
    SELECT j.id FROM triage.model_jobs j
    WHERE (j.status = 'pending' OR (j.status = 'claimed' AND j.lease_expires < now())) AND j.attempts < tries
    ORDER BY j.created, j.id
    LIMIT lim
    FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE triage.model_jobs j
    SET status = 'claimed', lease_token = tok, claimed_by = device,
        lease_expires = now() + make_interval(mins => lease), attempts = j.attempts + 1
    FROM picked WHERE j.id = picked.id
    RETURNING j.id, j.pr, j.head_sha, j.payload
  )
  SELECT jsonb_build_object(
           'jobs', coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'pr', c.pr, 'head_sha', c.head_sha, 'payload', c.payload) ORDER BY c.id), '[]'::jsonb),
           'lease_token', CASE WHEN count(*) > 0 THEN tok END)
  INTO out FROM claimed c;
  RETURN out;
END
$$;

-- Heartbeat: extends every live lease under the token. ok is false when none
-- is left (expired, superseded, or done).
CREATE OR REPLACE FUNCTION triage.model_heartbeat(p_lease_token text, p_lease_min integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
BEGIN
  UPDATE triage.model_jobs j
  SET lease_expires = now() + make_interval(mins => least(greatest(coalesce(p_lease_min, 30), 1), 240))
  WHERE j.status = 'claimed' AND j.lease_token = p_lease_token AND j.lease_expires >= now();
  RETURN jsonb_build_object('ok', FOUND);
END
$$;

-- Submit: stores one checked result (rules.js validateModelResult). A result
-- that finishes the job (valid, or evidence-not-found) is checked against the
-- lease again under a row lock, so a lease that ran out or moved since the
-- check is stored as rejected instead. Hard rejects leave the job as it is.
-- P4c added p_resolve; the ten-argument version is dropped so only this one
-- exists (roles.sql grants it).
DROP FUNCTION IF EXISTS triage.model_submit(bigint, text, text, text, text, double precision, jsonb, text, boolean, text);
CREATE OR REPLACE FUNCTION triage.model_submit(p_job_id bigint, p_lease_token text, p_model text, p_model_digest text,
  p_verdict text, p_confidence double precision, p_reasons jsonb, p_summary text, p_valid boolean, p_reject_reason text,
  p_resolve jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
DECLARE
  j triage.model_jobs%ROWTYPE;
  ok boolean := coalesce(p_valid, false);
  why text := p_reject_reason;
  finishing boolean;
BEGIN
  IF ok = (why IS NOT NULL) OR coalesce(why, 'x') !~ '^[a-z-]{1,32}$' THEN
    RAISE EXCEPTION 'model_submit: bad input';
  END IF;
  SELECT * INTO j FROM triage.model_jobs WHERE id = p_job_id FOR UPDATE;
  finishing := ok OR why = 'evidence-not-found';
  IF finishing AND (j.id IS NULL OR j.status <> 'claimed' OR j.lease_token IS DISTINCT FROM p_lease_token OR j.lease_expires < now()) THEN
    ok := false;
    why := CASE WHEN j.status = 'superseded' THEN 'superseded' ELSE 'bad-lease' END;
    finishing := false;
  END IF;
  INSERT INTO triage.model_results (job_id, repo, pr, head_sha, payload_sha, model, model_digest, verdict, confidence,
                                    reasons, summary, valid, reject_reason, resolve)
  VALUES (j.id, j.repo, j.pr, j.head_sha, j.payload_sha, left(p_model, 128), left(p_model_digest, 80),
          CASE WHEN p_verdict IN ('low', 'review', 'block') THEN p_verdict END,
          CASE WHEN p_confidence BETWEEN 0 AND 1 THEN p_confidence END,
          CASE WHEN jsonb_typeof(p_reasons) = 'array' AND length(p_reasons::text) <= 16384 THEN p_reasons ELSE '[]'::jsonb END,
          left(p_summary, 600), ok, why,
          CASE WHEN jsonb_typeof(p_resolve) = 'array' AND jsonb_array_length(p_resolve) <= 3 AND length(p_resolve::text) <= 4096
               THEN p_resolve END);
  IF finishing THEN
    UPDATE triage.model_jobs SET status = 'done', finished = now(), lease_token = NULL WHERE id = j.id;
  END IF;
  RETURN jsonb_build_object('accepted', ok, 'reason', why);
END
$$;

-- The poll's queue work (rules.js planModelQueue), in this order:
--   outcomes: [{id, outcome}] recorded on results that have none;
--   supersede: open jobs whose PR left an open list that was read, whose
--     head moved, or whose head is no longer queued with that payload;
--   enqueue: [{repo, pr, head_sha, payload_sha, payload, truncated}], an
--     existing (repo, pr, head_sha, payload_sha) left as it is;
--   fail: a claimed job whose lease ran out with no attempt left, with a
--     result row recording escalate.
-- Returns the counts.
CREATE OR REPLACE FUNCTION triage.model_queue_sync(p_sync jsonb, p_max_attempts integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
DECLARE
  tries integer := least(greatest(coalesce(p_max_attempts, 3), 1), 10);
  n_outcomes bigint;
  n_superseded bigint;
  n_enqueued bigint;
  n_failed bigint;
BEGIN
  IF jsonb_typeof(p_sync) <> 'object' THEN
    RAISE EXCEPTION 'model_queue_sync: bad input';
  END IF;

  UPDATE triage.model_results r SET outcome = o.outcome
  FROM jsonb_to_recordset(coalesce(p_sync -> 'outcomes', '[]'::jsonb)) AS o (id bigint, outcome text)
  WHERE r.id = o.id AND r.outcome IS NULL AND o.outcome IN ('merge', 'escalate');
  GET DIAGNOSTICS n_outcomes = ROW_COUNT;

  UPDATE triage.model_jobs j SET status = 'superseded', finished = now(), lease_token = NULL
  WHERE j.status IN ('pending', 'claimed') AND (
    EXISTS (SELECT 1 FROM jsonb_to_recordset(coalesce(p_sync -> 'listed', '[]'::jsonb)) AS l (repo text, open jsonb)
            WHERE l.repo = j.repo AND jsonb_typeof(l.open) = 'array' AND NOT l.open @> to_jsonb(j.pr))
    OR EXISTS (SELECT 1 FROM jsonb_to_recordset(coalesce(p_sync -> 'seen', '[]'::jsonb))
                 AS s (repo text, pr integer, head_sha text, known boolean, payload_sha text)
               WHERE s.repo = j.repo AND s.pr = j.pr
                 AND (s.head_sha <> j.head_sha OR (s.known AND s.payload_sha IS DISTINCT FROM j.payload_sha))));
  GET DIAGNOSTICS n_superseded = ROW_COUNT;

  INSERT INTO triage.model_jobs (repo, pr, head_sha, payload_sha, payload, truncated)
  SELECT e.repo, e.pr, e.head_sha, e.payload_sha, e.payload, e.truncated
  FROM jsonb_to_recordset(coalesce(p_sync -> 'enqueue', '[]'::jsonb))
    AS e (repo text, pr integer, head_sha text, payload_sha text, payload text, truncated boolean)
  WHERE e.head_sha ~ '^[0-9a-f]{40}$' AND e.payload_sha ~ '^[0-9a-f]{64}$' AND e.payload <> '' AND e.truncated IS NOT NULL
  ON CONFLICT ON CONSTRAINT model_jobs_key DO NOTHING;
  GET DIAGNOSTICS n_enqueued = ROW_COUNT;

  WITH failed AS (
    UPDATE triage.model_jobs j SET status = 'failed', finished = now(), lease_token = NULL
    WHERE j.status = 'claimed' AND j.lease_expires < now() AND j.attempts >= tries
    RETURNING j.id, j.repo, j.pr, j.head_sha, j.payload_sha
  )
  INSERT INTO triage.model_results (job_id, repo, pr, head_sha, payload_sha, valid, reject_reason, outcome)
  SELECT f.id, f.repo, f.pr, f.head_sha, f.payload_sha, false, 'attempts-exhausted', 'escalate' FROM failed f;
  GET DIAGNOSTICS n_failed = ROW_COUNT;

  RETURN jsonb_build_object('outcomes', n_outcomes, 'superseded', n_superseded, 'enqueued', n_enqueued, 'failed', n_failed);
END
$$;

-- Merge stats (P4c), report only: what merged, and how much of it without a
-- person, over the last 7 and 30 days. The heartbeat upserts it into the
-- merge-stats row of triage.heartbeat at most once a day; nothing alerts on it.
--   paths:      merges per path in triage.merges (class, package, model,
--               approval, revert, test);
--   human:      merges the watcher saw (triage.watches) with no triage.merges
--               row, in total and per merged_by;
--   without_human / share_without_human: every path but approval (an owner's
--               merge label: a person decided) over all merges, human ones
--               included;
--   reverts:    revert PRs the merger opened, and merged, in the window;
--   watches:    failed and timed-out watches per path (human for a merge
--               with no triage.merges row).
-- The triage role reads all four tables already, so it runs as the caller.
CREATE OR REPLACE FUNCTION triage.merge_stats_window(p_days integer) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, triage
AS $$
  WITH since AS (SELECT now() - make_interval(days => p_days) AS t),
  paths AS (SELECT unnest(ARRAY['class', 'package', 'model', 'approval', 'revert', 'test']) AS path),
  m AS (SELECT path FROM triage.merges, since WHERE merged_at > since.t),
  hm AS (
    SELECT coalesce(w.merged_by, 'unknown') AS merged_by FROM triage.watches w, since
    WHERE w.merged_at > since.t
      AND NOT EXISTS (SELECT 1 FROM triage.merges x WHERE x.repo = w.repo AND x.merge_sha = w.merge_sha)
  ),
  fw AS (
    SELECT coalesce(x.path, 'human') AS path, w.status FROM triage.watches w
    CROSS JOIN since
    LEFT JOIN triage.merges x ON x.repo = w.repo AND x.merge_sha = w.merge_sha
    WHERE w.merged_at > since.t AND w.status IN ('failed', 'timeout')
  ),
  n AS (
    SELECT (SELECT count(*) FROM m) AS merger, (SELECT count(*) FROM m WHERE path <> 'approval') AS no_person,
           (SELECT count(*) FROM hm) AS human
  )
  SELECT jsonb_build_object(
    'days', p_days,
    'paths', (SELECT jsonb_object_agg(p.path, (SELECT count(*) FROM m WHERE m.path = p.path)) FROM paths p),
    'human', jsonb_build_object('total', n.human,
      'by_merged_by', (SELECT coalesce(jsonb_object_agg(b.merged_by, b.c), '{}'::jsonb)
                       FROM (SELECT merged_by, count(*) AS c FROM hm GROUP BY merged_by) b)),
    'merges', n.merger + n.human,
    'without_human', n.no_person,
    'share_without_human', CASE WHEN n.merger + n.human > 0 THEN round(n.no_person::numeric / (n.merger + n.human), 3) END,
    'reverts', jsonb_build_object(
      'opened', (SELECT count(*) FROM triage.reverts r, since WHERE r.revert_pr IS NOT NULL AND r.created_at > since.t),
      'merged', (SELECT count(*) FROM triage.reverts r, since WHERE r.merged_at > since.t)),
    'watches', (SELECT jsonb_object_agg(p.path, jsonb_build_object(
        'failed', (SELECT count(*) FROM fw WHERE fw.path = p.path AND fw.status = 'failed'),
        'timeout', (SELECT count(*) FROM fw WHERE fw.path = p.path AND fw.status = 'timeout')))
      FROM (SELECT path FROM paths UNION ALL SELECT 'human') p))
  FROM n
$$;

CREATE OR REPLACE FUNCTION triage.merge_stats() RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, triage
AS $$
  SELECT jsonb_build_object('7d', triage.merge_stats_window(7), '30d', triage.merge_stats_window(30))
$$;
