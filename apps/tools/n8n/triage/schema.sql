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

-- Retention for the run logs: deletes triage.runs and triage.watch_runs rows
-- started more than 90 days ago, and R11 render requests (with their renders,
-- by cascade) requested more than 30 days ago, and returns the counts. The
-- heartbeat calls it at most once a day. Runs as its owner, so the triage role
-- needs EXECUTE only (roles.sql), and has no DELETE on any table.
-- verdicts.run_id and publications.run_id are ON DELETE SET NULL;
-- watches.run_id has no FK.
CREATE OR REPLACE FUNCTION triage.prune_runs() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, triage
AS $$
DECLARE
  runs_deleted            bigint;
  watch_runs_deleted      bigint;
  render_requests_deleted bigint;
BEGIN
  DELETE FROM triage.runs WHERE started < now() - interval '90 days';
  GET DIAGNOSTICS runs_deleted = ROW_COUNT;
  DELETE FROM triage.watch_runs WHERE started < now() - interval '90 days';
  GET DIAGNOSTICS watch_runs_deleted = ROW_COUNT;
  DELETE FROM triage.render_requests WHERE requested < now() - interval '30 days';
  GET DIAGNOSTICS render_requests_deleted = ROW_COUNT;
  RAISE LOG 'triage.prune_runs: deleted % runs, % watch_runs, % render_requests', runs_deleted, watch_runs_deleted, render_requests_deleted;
  RETURN jsonb_build_object('runs', runs_deleted, 'watch_runs', watch_runs_deleted, 'render_requests', render_requests_deleted);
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

-- The merger merges its own revert PRs on the revert path, and PRs on the
-- package path (automerge_packages). Once a 'package' row exists, a narrower
-- check no longer validates: a revert of 'package' here is fixed forward.
ALTER TABLE triage.merges DROP CONSTRAINT IF EXISTS merges_path_check;
ALTER TABLE triage.merges ADD CONSTRAINT merges_path_check CHECK (path IN ('class', 'approval', 'test', 'revert', 'package'));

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
