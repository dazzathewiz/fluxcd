#!/bin/sh
# The triage-merge CronJob's database steps, as the triage_merge role, on
# either side of merge.js (triage-merge.yaml):
#   read    writes $WORK/gate.json: every watch (targets as ids, the
#           watcher's resolution and action), the last week's merges plus
#           any a failing watch names, and the reverts, for merge.js's rails
#           gate and auto-revert; and, for its model path, each head's latest
#           local-model job (with its payload once done) and that job's
#           result rows. Never the results' valid flag: merge.js re-checks.
#   record  reads $WORK/result.json: inserts its merge, if any; records an
#           owner-cleared resolution, a revert try and a merged revert
#           through the definer functions; and beats through
#           triage.merger_beat(). No result, or a failed write, beats not-ok.
# Logs a summary line, never a value from the Secret.
set -eu
umask 077

WORK=${WORK:-/work}
export WORK

log() { printf '%s\n' "$*" >&2; }
q() { psql -X -q -A -t -v ON_ERROR_STOP=1 "$@"; }

beat_failed() { # error code
  q -v err="$1" <<'SQL' || log "merge: heartbeat not recorded"
SELECT triage.merger_beat(false, jsonb_build_object('error', :'err')) \g /dev/null
SQL
}

case ${1:-} in
read)
  until pg_isready -q; do log "waiting for n8n-db"; sleep 2; done
  q >"$WORK/gate.json.tmp" <<'SQL'
SELECT json_build_object(
  'watches', (SELECT coalesce(json_agg(json_build_object(
      'id', w.id, 'repo', w.repo, 'pr', w.pr, 'merge_sha', w.merge_sha, 'status', w.status,
      'targets', jsonb_path_query_array(w.targets, '$[*].id'),
      'merged_at', w.merged_at, 'finished_at', w.finished_at,
      'resolved_at', w.resolved_at, 'resolution', w.resolution,
      'action', w.planned_actions ->> 'rollout_action') ORDER BY w.merged_at, w.id), '[]'::json)
    FROM triage.watches w),
  'merges', (SELECT coalesce(json_agg(json_build_object(
      'repo', m.repo, 'pr', m.pr, 'merge_sha', m.merge_sha, 'merged_at', m.merged_at, 'path', m.path) ORDER BY m.id), '[]'::json)
    FROM triage.merges m WHERE m.merged_at > now() - interval '7 days'
      OR EXISTS (SELECT 1 FROM triage.watches w WHERE w.repo = m.repo AND w.merge_sha = m.merge_sha
                 AND w.status IN ('failed', 'timeout') AND w.resolved_at IS NULL)),
  'reverts', (SELECT coalesce(json_agg(json_build_object(
      'repo', r.repo, 'pr', r.pr, 'merge_sha', r.merge_sha, 'watch_id', r.watch_id, 'revert_pr', r.revert_pr,
      'error', r.error, 'attempts', r.attempts, 'merged_at', r.merged_at) ORDER BY r.id), '[]'::json)
    FROM triage.merger_reverts() r),
  'model_jobs', (SELECT coalesce(json_agg(json_build_object(
      'id', j.id, 'repo', j.repo, 'pr', j.pr, 'head_sha', j.head_sha, 'payload_sha', j.payload_sha,
      'truncated', j.truncated, 'status', j.status,
      'payload', CASE WHEN j.status = 'done' THEN j.payload END) ORDER BY j.id), '[]'::json)
    FROM (SELECT DISTINCT ON (repo, pr, head_sha) * FROM triage.model_jobs
          WHERE created > now() - interval '30 days' ORDER BY repo, pr, head_sha, id DESC) j),
  'model_results', (SELECT coalesce(json_agg(json_build_object(
      'id', r.id, 'job_id', r.job_id, 'payload_sha', r.payload_sha, 'verdict', r.verdict, 'confidence', r.confidence,
      'reasons', r.reasons, 'model', r.model, 'model_digest', r.model_digest, 'reject_reason', r.reject_reason) ORDER BY r.id), '[]'::json)
    FROM triage.model_results r
    WHERE r.job_id IN (SELECT DISTINCT ON (repo, pr, head_sha) id FROM triage.model_jobs
                       WHERE created > now() - interval '30 days' ORDER BY repo, pr, head_sha, id DESC)));
SQL
  mv "$WORK/gate.json.tmp" "$WORK/gate.json"
  log "merge: gate rows read"
  ;;
record)
  until pg_isready -q; do log "waiting for n8n-db"; sleep 2; done
  if [ ! -s "$WORK/result.json" ]; then
    beat_failed no-result
    log "merge: no result to record"
    exit 1
  fi
  if ! q <<'SQL'; then
\set result `cat "$WORK/result.json"`
BEGIN;
INSERT INTO triage.merges (repo, pr, head_sha, merge_sha, path, merged_by)
SELECT m.repo, m.pr, m.head_sha, m.merge_sha, m.path, m.merged_by
FROM jsonb_to_record(:'result'::jsonb -> 'merge') AS m (repo text, pr integer, head_sha text, merge_sha text, path text, merged_by text)
WHERE jsonb_typeof(:'result'::jsonb -> 'merge') = 'object'
ON CONFLICT (repo, merge_sha) DO NOTHING;
SELECT triage.merger_revert_merged(m.repo, m.pr, m.merge_sha)
FROM jsonb_to_record(:'result'::jsonb -> 'merge') AS m (repo text, pr integer, merge_sha text, path text)
WHERE jsonb_typeof(:'result'::jsonb -> 'merge') = 'object' AND m.path = 'revert' \g /dev/null
SELECT triage.merger_resolve(id::bigint)
FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(:'result'::jsonb -> 'resolved') = 'array'
                                    THEN :'result'::jsonb -> 'resolved' ELSE '[]'::jsonb END) AS id \g /dev/null
SELECT triage.merger_revert(v.repo, v.pr, v.merge_sha, v.watch_id, v.revert_pr, v.error)
FROM jsonb_to_record(:'result'::jsonb -> 'revert') AS v (repo text, pr integer, merge_sha text, watch_id bigint, revert_pr integer, error text)
WHERE jsonb_typeof(:'result'::jsonb -> 'revert') = 'object' \g /dev/null
SELECT triage.merger_beat((:'result'::jsonb ->> 'ok')::boolean IS TRUE, :'result'::jsonb -> 'detail') \g /dev/null
COMMIT;
SELECT format('merge: recorded ok=%s, mode %s, gate %s, considered %s, merged %s%s',
  (:'result'::jsonb ->> 'ok'), d ->> 'mode', coalesce(d #>> '{gate,state}', '-'),
  coalesce(d ->> 'considered', '0'), coalesce(d ->> 'merged', '0'), coalesce(', error ' || (d ->> 'error'), ''))
FROM (SELECT :'result'::jsonb -> 'detail' AS d) x;
SQL
    beat_failed record-failed
    log "merge: result not recorded"
    exit 1
  fi
  ;;
*)
  log "usage: merge-db.sh read|record"
  exit 2
  ;;
esac
