#!/bin/sh
# The triage-merge CronJob's database steps, as the triage_merge role, on
# either side of merge.js (triage-merge.yaml):
#   read    writes $WORK/gate.json: every watch (targets as ids) and the
#           last week's merges, for merge.js's rails gate.
#   record  reads $WORK/result.json: inserts its merge, if any, and beats
#           through triage.merger_beat(). No result, or a failed insert,
#           beats not-ok.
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
      'merged_at', w.merged_at, 'finished_at', w.finished_at) ORDER BY w.merged_at, w.id), '[]'::json)
    FROM triage.watches w),
  'merges', (SELECT coalesce(json_agg(json_build_object(
      'repo', m.repo, 'pr', m.pr, 'merge_sha', m.merge_sha, 'merged_at', m.merged_at) ORDER BY m.id), '[]'::json)
    FROM triage.merges m WHERE m.merged_at > now() - interval '7 days'));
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
