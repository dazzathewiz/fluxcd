# n8n

A self-hosted n8n instance in the `tools` namespace, with its own Postgres. It
runs automated triage of dependency-update PRs. It reads PRs and records a verdict
for each one in Postgres. With `write_mode: "labels"` it also publishes each verdict
on the PR (a label, a comment and a commit status) through a GitHub App. It ships
with `write_mode: "off"`, which records what it would publish and writes nothing to
the source host. See [PR triage](#pr-triage) and [write_mode](#write_mode) below.
After each merge, a watcher checks the change rolled out and alerts if it didn't;
see [R10: post-merge watch](#r10-post-merge-watch). Helm chart bumps also get a
rendered-chart diff; see [R11: rendered-chart diff](#r11-rendered-chart-diff).

## What's deployed

All manifests are in `apps/tools/n8n/`. The top-level `apps` Kustomization picks
them up.

| Object | Purpose |
| --- | --- |
| `Deployment n8n` | One replica, `Recreate`, runs as UID/GID 1000. `/home/node/.n8n` is on PVC `n8n-data` (1Gi). Binary data is on a 16Mi memory-backed `emptyDir`. |
| `Deployment n8n-db` + `Service n8n-db` | Postgres 17, database and user `n8n`, data on PVC `n8n-db` (5Gi). No service-account token mounted. |
| `ConfigMap n8n-env` | Non-secret env only: database coordinates, public URL, proxy hops, timezone, telemetry off, community packages off, env access from nodes blocked, execution pruning after 7 days or 2000 executions. |
| `ConfigMap n8n-workflows-<hash>`, `n8n-workflows-2-<hash>`, `n8n-triage-<hash>`, `n8n-credentials-<hash>` | Generated from `workflows/`, `triage/` and `credentials/`. A change to any file changes the hash, which rolls the pod. See below. |
| `ExternalSecret n8n-secrets` | Every secret value. See below. |
| `Service n8n` + `IngressRoute n8n` | ClusterIP on 5678, routed at `n8n.inf.${PERSONAL_DOMAIN}` on `websecure` with the wildcard `.inf` certificate and the namespace's `default-headers` Middleware. |
| `ServiceAccount n8n` + `ClusterRoleBinding n8n-view` | Read-only cluster identity. See below. |
| `NetworkPolicy n8n`, `NetworkPolicy n8n-db` | Network isolation. See below. |
| `CronJob triage-render` + `ConfigMap triage-render-scripts-<hash>`, `ExternalSecret triage-render-secrets`, `NetworkPolicy triage-render` | The R11 render job. See [R11](#r11-rendered-chart-diff). |

Probes: liveness on `/healthz`, which answers without the database. Startup and
readiness on `/healthz/readiness`, which also waits for the database connection and
migrations.

The pod sets `enableServiceLinks: false`. Without it, the `n8n` Service injects
`N8N_PORT=tcp://...`, which clashes with n8n's own variable.

## Secrets

1Password item **`n8n`**, synced by ESO through `ClusterSecretStore onepassword-k3s`
into Secret `n8n-secrets`:

| 1Password field | Secret key(s) | Used by |
| --- | --- | --- |
| `encryption-key` | `N8N_ENCRYPTION_KEY` | n8n, to encrypt stored credentials |
| `db-password` | `DB_POSTGRESDB_PASSWORD`, `POSTGRES_PASSWORD`, and hashed into `TRIAGE_DB_PASSWORD` | n8n and Postgres (one source, so they can't drift); the workflows' `triage` role |
| `github-token` | `GITHUB_TOKEN`, and inside `CREDENTIALS_OVERWRITE_DATA` | The triage workflow's source-host reads |
| `redaction-patterns` | `REDACTION_PATTERNS` | Seeded into `triage.redaction_patterns` for the R9 hygiene check |
| `github-app-id` | `GITHUB_APP_ID` | Seeded into `triage.config`; the JWT's `iss` |
| `github-app-installation-id` | `GITHUB_APP_INSTALLATION_ID` | Seeded into `triage.config`; the installation token exchange |
| `github-app-private-key-b64` | Only decoded, inside `CREDENTIALS_OVERWRITE_DATA` (`jwtAuth`) | Signs the App JWT in the `PR triage: publish` sub-workflow |
| `ha-heartbeat-url` | `HA_HEARTBEAT_URL` | Seeded into `triage.alert_target`; see [Dead-man](#dead-man) |
| `triage-render-db-password` | `TRIAGE_RENDER_DB_PASSWORD` (also the only key of `triage-render-secrets`) | The `triage_render` role's password, set by the `triage-schema` initContainer; the [R11](#r11-rendered-chart-diff) job's login |
| `triage-model-token` | Only inside `CREDENTIALS_OVERWRITE_DATA` (`httpHeaderAuth`, as `Bearer <token>`) | The bearer token of the [local-model hook](#local-model-review-shadow); random, at least 32 characters |

`n8n-secrets` also takes one field from another item, `triage-merger`:
`db-password` becomes `TRIAGE_MERGE_DB_PASSWORD`, the `triage_merge` role's
password. That item's App key never reaches `n8n-secrets`; see
[Merger](#merger).

All ten fields must exist before the ExternalSecret syncs: a missing one stops
the whole Secret updating. The private key is the App's PEM, base64-encoded onto
one line, because 1Password password fields flatten line breaks. The template
decodes it (`b64dec`) into the `jwtAuth` overwrite, the key's only copy in the
Secret, so n8n gets the multi-line PEM and nothing sees the base64 form. The
`import-workflows` initContainer checks that the key starts with `-----BEGIN` and
parses as an RSA key, without printing it, and fails the pod start if not.

The ExternalSecret uses `mergePolicy: Replace` and templates every key the
Secret holds. Most are passed through unchanged. `CREDENTIALS_OVERWRITE_DATA` is
built from `github-token`, `db-password`, `github-app-private-key-b64` and
`triage-model-token`, and
`TRIAGE_DB_PASSWORD` is derived from `db-password`. The 1Password fields are only
template inputs, so a field that no template names never reaches the Secret.
See [Credential overwrites](#credential-overwrites) and
[The `triage` database role](#the-triage-database-role).

**The encryption key cannot change once credentials are stored.** n8n also writes
it to `/home/node/.n8n/config` on first boot. A key that differs from the one in
that file stops n8n from starting, and credentials encrypted with a lost key are
unrecoverable. Treat the 1Password field as write-once.

## Read-only cluster identity

`ServiceAccount tools/n8n` is bound to the built-in `view` ClusterRole. `view`
excludes Secrets. On this cluster it also aggregates get/list/watch on every Flux
kind, `kustomizations` and `helmreleases` included. So no extra role is needed.

Check it with:

```sh
kubectl auth can-i list secrets -A --as=system:serviceaccount:tools:n8n        # no
kubectl auth can-i list helmreleases.helm.toolkit.fluxcd.io -A --as=system:serviceaccount:tools:n8n  # yes
```

`view` can read every ConfigMap and ExternalSecret spec in the cluster. That is
why secret values must stay in Secrets.

## Network policy

k3s enforces NetworkPolicy through its embedded kube-router controller, because the
servers don't run with `--disable-network-policy`.

- **n8n ingress:** TCP 5678 from Traefik pods in the `traefik` namespace only.
- **n8n egress:**
  - DNS to CoreDNS
  - TCP 5432 to `n8n-db`
  - TCP 6443 to the control-plane VIP and each control-plane node
  - TCP 8123 to the home automation server, for the [dead-man](#dead-man) ping
  - Anything outside `10.0.0.0/8`, `172.16.0.0/12` and `192.168.0.0/16`
- **n8n-db:** ingress on 5432 from `n8n`, from the nightly dump (`app:
  db-backup`, see [db-backup.md](db-backup.md)) and from the R11 render job
  (`app: triage-render`) and the merger (`app: triage-merge`). Egress is DNS
  only.
- **triage-render** and **triage-merge:** no ingress. Egress to CoreDNS,
  `n8n-db:5432`, and TCP 443 outside the three private ranges.

So n8n can reach the internet, the k3s API and that one port, and it can't reach
anything else on the LAN or in the cluster.

**The API addresses are literal IPs.** No cluster var holds them. The home
automation server's address is outside the cluster, so it comes from the SOPS var
`HOST_HOMEASSISTANT` in `global-secrets`. Rebuilding or re-addressing a
control-plane node means updating this policy, and re-addressing the home
automation server means updating that var. The symptom of a stale entry is
requests from n8n timing out.

## First run

**The first visitor to the UI creates the owner account.** Open
`https://n8n.inf.<domain>` and claim it straight after the first rollout. Check
that the served certificate is the wildcard one, not Traefik's default.

## DNS

Not declarative. `n8n.inf.${PERSONAL_DOMAIN}` needs an A record pointing at
`LB_TRAEFIK`, added by hand on both local DNS resolvers.

## Storage, backup and restore

Both PVCs use `longhorn-diskencrypt-global`, RWO. They're backed up by the default
Longhorn recurring-job group with no label. The backing PVs are reclaimed with
`Delete`, so pruning a PVC deletes its volume.

- `n8n-db` holds workflows, credentials (encrypted), users and execution history.
  A nightly `pg_dump`, checked with `pg_amcheck`, also goes to its own volume;
  see [db-backup.md](db-backup.md).
- **Execution history is kept short.** n8n prunes executions older than 7 days,
  and keeps at most 2000 (`EXECUTIONS_DATA_MAX_AGE`, `EXECUTIONS_DATA_PRUNE_MAX_COUNT`).
  The watcher and the heartbeat save failed executions only. Their successful runs
  are already in `triage.watch_runs` and `triage.heartbeat`. The poll still saves
  every run.
- **The triage run logs are kept 90 days.** Once a day, the heartbeat's `Retention`
  step deletes `triage.runs` and `triage.watch_runs` rows that started more than 90 days ago
  (`triage.prune_runs()`). `watches`, `verdicts` and `publications` are kept, and
  a pruned run's `run_id` becomes NULL in them. The gate is the `retention` row in
  `triage.heartbeat`, and the counts go to the `n8n-db` log.
- **R11 renders are kept 30 days.** The same `prune_runs()` deletes
  `triage.render_requests` requested more than 30 days ago, and their renders
  with them (`ON DELETE CASCADE`).
- `n8n-data` holds n8n's local config, including the copy of the encryption key.
  Binary data is not on it: it lives in a memory-backed `emptyDir`. See
  [Cluster version](#cluster-version).

To restore:

1. Scale both Deployments to 0 through a Git change, or suspend the `apps`
   Kustomization.
2. Restore both volumes from the same Longhorn backup point, onto the existing
   PVC names.
3. Make sure the `encryption-key` field in 1Password is the key that was in use at
   that backup point.
4. Bring the Deployments back. `n8n-db` must be Ready before n8n can pass
   readiness.

**Revert-safety:** reverting this app is safe until an owner account or workflows
exist. After that, a `git revert` that prunes the PVCs destroys them with no
Released volume to recover from. Roll back with a Longhorn restore instead, and fix
forward.

## Workflows from Git

The workflows live in `apps/tools/n8n/workflows/`, one JSON file each, with a fixed
`id`. On every pod start the `import-workflows` initContainer runs:

1. `n8n import:credentials --separate` for the four credential records in
   `credentials/`
2. `n8n import:workflow --separate` for every workflow file
3. `n8n publish:workflow --id=<id>` for each workflow

Import unpublishes every workflow it overwrites (`--activeState` defaults to
`false`), so the publish step is what turns them back on.

**Git wins. Edits made in the UI are overwritten on the next restart**, and so is
anything that changes the ConfigMap hash. To change a workflow:

1. Edit it in the UI if that's easier, then export it (Download in the editor).
2. Replace the file in `workflows/`. Keep the `id` and credential IDs as they are,
   and check the export holds no secret or resolved value.
3. If a Code node changed, see the next section.
4. Open a PR. The merge rolls the pod and re-imports.

A workflow added in the UI and never committed survives restarts, because import
only touches the IDs in Git. Don't rely on that: it isn't backed by Git, only by the
volume backups.

The workflows are split over two ConfigMaps, `n8n-workflows` and
`n8n-workflows-2`, because four of them carry a copy of `rules.js` and one
ConfigMap holds 1 MiB. The Deployment mounts both at one path, and
`dashboard.test.js` checks each one's size and that every file is in one of them.

The ConfigMaps that hold JavaScript (those two and `n8n-triage`) carry
`kustomize.toolkit.fluxcd.io/substitute: disabled`. Without it, Flux postBuild
substitution turns every JS template literal `${...}` into an empty string.

### Triage rules code

The check logic is one plain JS module, `triage/rules.js`: pure functions, no n8n
APIs, with network access passed in. The poll workflow's `Triage` Code node, the
watcher's `Watch`, the model hook's `Model hook` and the Dashboard watch's
`Dashboard` each carry a verbatim copy between
`BEGIN rules.js` / `END rules.js` markers, followed by a short driver. The other
Code nodes only build URLs or reshape items; none decides a verdict or a write. Before
pushing a change to either:

```sh
node --test apps/tools/n8n/triage/                     # fixtures and rule tests
node apps/tools/n8n/triage/sync-code-nodes.js --write  # copy rules.js into the Code nodes
node apps/tools/n8n/triage/sync-code-nodes.js          # check: exits 1 on drift
```

The check also fails if a workflow carries more than one copy, and it enforces the
write allowlist (see [Where the writes are](#where-the-writes-are)). It prints
every write and where it sits. The tests include drift
checks of `triage/config.yaml` against `renovate.json` and against the
HelmRepositories in this repo, so a change to either needs the config updated in the
same PR.

## Credential overwrites

The workflows use four stored credentials, a `githubApi`, a `postgres`, a
`jwtAuth` (PEM key, RS256) and an `httpHeaderAuth` (the local-model hook's
token), imported from `credentials/` with every secret field empty. n8n fills empty fields at run
time from `CREDENTIALS_OVERWRITE_DATA`, a JSON object keyed by credential type that
the ExternalSecret templates from 1Password. So the credential records in the
database hold no secret, and rotating the token is a 1Password change plus a pod
restart.

In this n8n version, overwrites apply to any credential type, not just OAuth ones.
They fill a field only when the stored value is empty, so a token typed into the
credential in the UI would win over the overwrite.

`N8N_BLOCK_ENV_ACCESS_IN_NODE=true` stays on. `$env` in expressions returns nothing,
and Code nodes run in a task-runner child process that gets a fixed allowlist of
variables, which doesn't include the overwrite data or any other Secret key.

### The `triage` database role

The `postgres` credential connects as `triage`, not as the `n8n` superuser that
n8n itself uses. So a workflow can't read or change n8n's own tables: users,
credentials and execution history. `triage/roles.sql` runs in the `triage-schema`
initContainer on every start. It creates the role if it's missing, sets its
password, revokes everything and grants back exactly:

| Object | Privileges | Used by |
| --- | --- | --- |
| schema `triage` | `USAGE` | every query |
| `triage.runs` | `SELECT`, `INSERT`, `UPDATE` | Start run, Finish run, heartbeat |
| `triage.verdicts` | `SELECT`, `INSERT` | the seen-SHA read, Insert verdict |
| `triage.config`, `triage.redaction_patterns` | `SELECT` | Start run |
| `triage.publications` | `SELECT`, `INSERT`, `UPDATE` | Start run, Record plan, Record publish, Finish run |
| `triage.heartbeat` | `SELECT`, `INSERT`, `UPDATE` | heartbeat upsert |
| `triage.alert_target` | `SELECT` | `TriageAlertV01` |
| `triage.watches`, `triage.watch_cursor`, `triage.watch_runs` | `SELECT`, `INSERT`, `UPDATE` | the [watcher](#r10-post-merge-watch) |
| `triage.dashboard_items` | `SELECT`, `INSERT`, `UPDATE` | the [Dashboard watch](#dependency-dashboard-watch-shadow) |
| `triage.render_requests` | `SELECT`, `INSERT` | [R11](#r11-rendered-chart-diff): Queue render, Renders |
| `triage.renders` | `SELECT` | R11: Renders |
| the five `id` sequences | `USAGE` | inserts |
| function `triage.prune_runs()` | `EXECUTE` | heartbeat Retention |

No `DELETE`: the one delete is `prune_runs()`, a `SECURITY DEFINER` function with a
pinned `search_path` and fixed cutoffs, run as its owner. No DDL, and nothing in `public`, where n8n's tables live and where
`PUBLIC` has no table privileges. The role is `NOSUPERUSER NOCREATEDB
NOCREATEROLE NOINHERIT` with a 10-connection limit. A manual grant is reset on the
next pod start. Admin work, such as finalising a verdict (see
[Rulesets and re-triage](#rulesets-and-re-triage)), still goes through
`kubectl exec` as `n8n`. Without `UPDATE` on `triage.verdicts`, the workflows
can't finalise anything themselves.

The role's password is `TRIAGE_DB_PASSWORD`. The ExternalSecret templates it as
`sha256("n8n-triage-db:" + db-password)`, and the overwrite uses the same
expression. So it needs no extra 1Password field, rotates with `db-password`, and
can't be turned back into the superuser password. The initContainer refuses to run
`roles.sql` if the value is missing or shorter than 32 characters.

To check the role from outside:

```sh
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "select rolsuper, rolcreaterole, rolcanlogin, rolconnlimit from pg_roles where rolname = 'triage';" -c \
  "select table_name, string_agg(privilege_type, ', ' order by privilege_type) from information_schema.role_table_grants where grantee = 'triage' group by 1 order by 1;"
```

## PR triage

`PR triage: poll` runs every 15 minutes:

1. **Start run** works out the [ruleset](#rulesets-and-re-triage), inserts a
   `triage.runs` row, and reads the config, the redaction patterns, the PR-list
   ETags stored under this ruleset and the PRs already triaged under it. It lists the
   repos from the one-line `repos: [...]` in `config.yaml`.
2. **Get dashboard** reads the Dependency Dashboard issue, and **Repo labels** the
   repository's labels.
3. **List PRs** sends `If-None-Match`. A `304` means nothing changed.
4. **One item per PR**, **Get PR** and **Get files** read each open PR, its labels
   included. **PR read URLs** works out the per-PR reads below. **Label events**
   reads the PR's issue events, every page (it follows `Link`; a last page that
   still has a next link counts as unread). **Stored comment** reads the triage
   comment whose ID `triage.publications` holds, directly. Only when that isn't the
   App's comment for this head SHA does **PR comments** read every page of the PR's
   comments. When the list is unchanged or empty, one placeholder item goes through
   instead and the reads hit `/rate_limit`, which costs no quota. These reads carry
   the read-only source-host credential, and only to `api.github.com`.
5. **Cluster version** calls the `PR triage: cluster version` sub-workflow once,
   which returns the live `/version` response. See
   [Cluster version](#cluster-version).
6. **Triage** parses the config and checks it lists the same
   repos, and runs the negative control against that response. It keeps PRs whose
   `head_sha` has no verdict under this ruleset and no finalised one, oldest first, up to `per_run_cap`. Then it fetches
   the Helm index and registry manifests and runs R1–R9, and R11 from what
   **Renders** read. **Queue render** inserts R11's render requests.
   Then it plans the publish for every open PR it read (`planPublish` in
   `rules.js`). Planning only reads.
7. Three branches follow, top to bottom (n8n's v1 execution order runs one
   branch to the end before the next):
   - **Insert verdict**.
   - **Record plan** upserts `triage.publications.planned`. **One item per action**
     splits each plan into its writes, then the **Write gate**. Only its true
     output (`write_mode` is `labels`, and the run is healthy) leads to
     **Publish**, which runs the `PR triage: publish` sub-workflow once per write.
     **Publish results** and **Record publish** record the outcome.
   - **Finish run** records the PR count, the negative-control result, the ETags
     and `runs.publish`.

So when the PR list changes, every open PR's detail and files are read, and only
the new head SHAs are triaged. A failed read of a PR being triaged fails the run;
the run stays unfinished, no ETag is stored, and the next run retries.

`PR triage: heartbeat` runs every 30 minutes, writes the last successful run times
of the poll and the watcher to `triage.heartbeat`, and pings Home Assistant; see
[Dead-man](#dead-man). A second branch prunes the run logs once a day; see
[Storage, backup and restore](#storage-backup-and-restore).

### Dead-man

Every heartbeat run POSTs one JSON object to a Home Assistant webhook:

```json
{"source": "pr-triage", "last_success": "<ISO-8601 UTC or null>", "watch_last_success": "<ISO-8601 UTC or null>", "stale": false, "rules_drift": false, "merger_last_success": "<ISO-8601 UTC or null>", "merger_stale": false, "checked": "<ISO-8601 UTC>"}
```

`stale` is true when no poll run has succeeded in 2 hours, or no watcher run in
`watch_stale_min` minutes (30), or no [Dashboard
watch](#dependency-dashboard-watch-shadow) run in 26 hours while `dashboard_mode`
isn't `off`. Before the watcher's or the Dashboard watch's first run, that clock
starts when the pod loaded the config. Home Assistant alerts on two
things: a ping that says `stale`, and no ping at all for longer than a couple of
intervals, which means n8n itself is down. The receiver, the watchdog and the phone
notification live in Home Assistant, outside this repo. `rules_drift` is the
last [rules drift](#rules-drift) result (true, false, or null for no result),
for visibility only: nothing alerts on it here. `merger_last_success` is the
[merger](#merger)'s last ok run, and `merger_stale` is true when it has none in
30 minutes (the clock starts when the pod loaded the config). `merger_stale` is
not part of `stale`; the Home Assistant side doesn't act on either yet.

- **The URL is a secret.** The webhook ID is in it. It comes from the 1Password
  field `ha-heartbeat-url`, and the `triage-schema` initContainer seeds it into
  `triage.alert_target` on every pod start (a missing field leaves the table
  empty). No credential type can carry a request URL, so a credential overwrite
  doesn't fit.
- **Only `PR triage: alert (unsaved)` (`TriageAlertV01`) reads it.** The heartbeat
  calls it once per run with the eight keys above, the watcher once per failed
  watch or shared-failure group (see [R10](#r10-post-merge-watch)), and the
  poll once per [rules drift](#rules-drift) change. It reads the URL, POSTs with a 10 s
  timeout and one retry on a network error, and returns only the HTTP status. It
  saves no executions, and its caller policy admits only those three. The tests
  check that no other workflow names the table.
- **The heartbeat records the result** in `triage.heartbeat.last_ping` and
  `ping_status` (the status, or NULL on a network error). A status outside 2xx
  then fails that heartbeat execution. The poll and `triage.runs` are untouched.

### Cluster version

R4 and the negative control compare charts against the live cluster version, and
the [watcher](#r10-post-merge-watch) reads Flux and workload status.
The apiserver runs with anonymous auth off, so an unauthenticated `GET /version`
gets `401`. The call uses the pod's own projected service-account token instead.
No Secret holds a token, and kubelet rotates the file.

- **RBAC:** none added. `system:discovery` grants `/version` to every
  authenticated identity. Check:
  `kubectl auth can-i get /version --as=system:serviceaccount:tools:n8n` → `yes`.
- **File access:** `N8N_RESTRICT_FILE_ACCESS_TO` in `n8n-env` adds the token
  directory to `~/.n8n-files`. It's listed twice, as `/var/run/...` and `/run/...`.
  n8n checks a file's real path against the list without resolving the list
  itself, and in the n8n image `/var/run` links to `/run`. The setting is
  instance-wide, so any workflow the owner builds can read the token.
- **The token never reaches saved data.** n8n's execution redaction only hides
  data when the API or UI loads it: the execution is still stored in full. The
  pod's token is issued with `expirationSeconds: 3607`, which the apiserver
  extends to about a year, so a saved copy would outlive the hourly rotation. So
  the token is read only in the sub-workflow `PR triage: cluster read`
  (`workflows/triage-cluster-version.json`, `TriageClusterV01`). It reads the
  token file, turns it into text and sends one `GET` with `Authorization: Bearer`.
  It saves no executions, successful, failed or manual. Its last node is the HTTP
  request, whose output holds only the status and body, or on a rejected path a
  Code node that returns a new object. That matters because n8n copies a
  sub-workflow's last-node binary data into the caller.
- **An allowlist of paths, checked first.** A caller that passes no
  `cluster_path` gets `GET /version` (the poll). Otherwise the path must be one
  of these, with `{ns}` and `{name}` DNS labels, or the token isn't read and no
  request is made:

  | Path | Read by |
  | --- | --- |
  | `/version` | the poll (R4) |
  | `/apis/kustomize.toolkit.fluxcd.io/v1/namespaces/flux-system/kustomizations/{name}` | the watcher |
  | `/apis/helm.toolkit.fluxcd.io/v2/namespaces/{ns}/helmreleases/{name}` | the watcher |
  | `/apis/apps/v1/namespaces/{ns}/deployments/{name}` | the watcher |
  | `/apis/apps/v1/namespaces/{ns}/statefulsets/{name}` | the watcher |

  `view` already covers all of them; no RBAC was added.
- **The Read node's binary copy of the token is RAM-only.** With pruning on, n8n
  doesn't delete an unsaved execution in flight. It soft-deletes it, and the next
  prune batch, every 15 minutes, hard-deletes it together with its binary data. The
  database row it keeps until then is a stub with no node output. But the binary
  copy of the token would otherwise sit in `~/.n8n/storage` on the backed-up
  `n8n-data` PVC for up to 15 minutes of every 15, so Longhorn snapshots could
  capture it. `N8N_BINARY_DATA_STORAGE_PATH=/n8n-binary-data` on the main container
  points binary data at a memory-backed `emptyDir` (`medium: Memory`,
  `sizeLimit: 16Mi`, counted against the container's memory limit). The
  initContainers don't mount it. No workflow here saves binary data, so losing the
  store on restart costs nothing. Don't also set `N8N_STORAGE_PATH`: n8n refuses to
  start if it differs from `N8N_BINARY_DATA_STORAGE_PATH`.
- **Copies written before the move are dead.** From the deployment of the
  cluster-version sub-workflow until binary data moved to tmpfs, token copies were
  written to `~/.n8n/storage` on the PVC, and some may be in Longhorn snapshots and
  backups. The projected token is bound to its pod, so the apiserver rejects it once
  that pod is deleted. The rollout that moved binary data to tmpfs replaced the pod,
  which invalidated every one of those copies, on the PVC and in backups alike. The
  `import-workflows` initContainer also deletes the sub-workflow's old binary
  directory on every start, because prune now looks only at the new path and can't
  reach it.
- **Fallback:** the poll calls the sub-workflow with `continueRegularOutput`. If the
  token read or the call fails, R4 and the negative control are `not_run`, and the
  run still finishes with `ok = false`.

`sync-code-nodes.js` fails if a workflow that reads the token has any execution
saving turned on. A **manual** test run of the sub-workflow from the editor is
still kept until the hard-delete buffer passes, so test it through the poll
instead.

### Checks and verdicts

Each check records `{id, result, evidence: {source_url, etag_or_sha, compared}}`.
`result` is `pass`, `flag`, `fail` or `not_run`. **A check with no evidence is
`not_run`, never `pass`.** Sources that send no ETag are recorded by a SHA-256 of
what was read.

| Check | Reads | Fails or flags when |
| --- | --- | --- |
| R1 update type | PR files, Renovate's PR table | The diff and the table disagree |
| R2 change shape | PR files | More than one version line, or outside `apps/` |
| R3 gated package | `config.yaml` (mirrors `renovate.json`), Dependency Dashboard | The package needs Dashboard approval |
| R4 chart `kubeVersion` | Helm repository `index.yaml`, live cluster version | The cluster doesn't satisfy it |
| R5 pins and caps | `config.yaml` | A cap, one-minor rule or group is broken, or a removed package reappears |
| R6 release notes | Release notes in the PR body | A keyword appears |
| R7 mergeability, age | PR detail | Informational only |
| R8 amd64 image | Registry manifest | No `linux/amd64` |
| R9 hygiene (non-Renovate PRs) | Added lines, PR text, redaction patterns | A pattern matches. Only counts and file paths are recorded, never the pattern |
| R11 rendered chart | The old and new chart, rendered with the repo's values | Not required. Shown, and used only with `r11_mode: "on"`; see [R11](#r11-rendered-chart-diff) |

The first matching verdict wins:

1. **blocked**: R4, R5, R8 or R9 failed.
2. **deep-review**: R3 flagged, the package is in `deep_review_packages`, the
   change touches CRDs, it touches `clusters/` or `gotk-components`, it moves a
   manifest's `apiVersion`, or a `deep-review` floor applies. This verdict was
   called `needs-claude` until the labels PR; `schema.sql` moved the stored rows
   and reasons, and `needs_claude_packages` is now an unknown key.
3. **review**: R1, R2 or R6 flagged, a required check didn't run, or a `review`
   floor applies.
4. **low-risk**: only when R1 is digest, patch or minor on an `apps/` image or an
   ungated chart, R2 is one version line, R3 and R5 are clear, R4 and R8 pass where
   they apply, and R6 has no hits.

**Path-class overrides.** `path_class_overrides` lets named updates pass R2
outside `apps/`. An entry names a package, its datasource, the path class
(`infrastructure` or `other`, never `clusters/` or `gotk-components`) and the
update types (never `major`). It lifts only R2's path reason: the change must
still be one version line in one file, and every other check applies as usual.
The Tailscale operator chart's patch and minor bumps are the one override today.
Its majors stay gated by the Helm-major rule in R3. R2's evidence records the
override it used.

**Floors.** A floor caps how good a verdict can be. `review_floor_packages` never
come out better than `review` (n8n today, whose majors still go to
`deep-review` through R3). A dependant can carry its own floor. A floor joins the
reasons at its own level, so it can make a verdict worse, never better.

**Dependants.** `dependants` lists things outside the repo that depend on a
package. Each entry has an `id`, `where` it lives, what to `check`, and an
optional `floor`. Every matching entry goes into the verdict's reasons, as
`dependant <id> (<where>): <check>`, so the review knows what to look at. The
names are generic, because this repo is public. Details of what depends on what
stay in the private records.

**Non-Renovate PRs** (author not in `renovate_logins`) are triaged by hand. Only
R9 runs, and the others are `not_run`, not required. The verdict is **human**,
inserted with `finalised_at` set, so no later ruleset re-triages it. An R9 hit
makes it **blocked**, not finalised. If R9 couldn't run (for example, no redaction
patterns loaded), the verdict is still `human` but left unfinalised, so a later
ruleset checks it again.

`human` means **needs a person**: no automation merges it, and only a person
moves it on. `nonrenovate_verdict` in `config.yaml` names the verdict a
non-Renovate PR gets, and is `human`; any other verdict name is accepted by
validation, but nothing changes it today. A later phase stops non-Renovate PRs
defaulting to `human`.

`config.yaml` is validated on load. An unknown key, an invalid package name, an
override naming a chart with no `helm_index` entry, or a floor that isn't
`review` or `deep-review` fails the run. A test checks that every package these
keys name is an image or chart in the repo.

**API-version changes.** Renovate's `kubernetes-api` updates move a manifest from
one API version to another, such as `notification.toolkit.fluxcd.io/v1beta3` to
`v1`. Its table calls that a patch, but no package version changes, and a schema
can drop or rename fields between versions. R1 classifies the change as
`api-version` and passes when the table names the same move. The verdict is
deep-review, with the API group and versions in the reasons.

Release notes come from the section Renovate writes into the PR body. If Renovate
found none, R6 records that and passes.

**Negative control.** Every run checks R4 against a synthetic chart requiring
`kubeVersion >=99`. It must come back `fail`. If it doesn't, the run is recorded with
`ok = false`, and the heartbeat ignores it.

### write_mode

`triage/config.yaml` has `write_mode: off | labels`, default `off`. It's a reviewed
value: changing it is a PR.

- **off** (shipped): every run plans what it would publish and stores it in
  `triage.publications.planned`, then sets `runs.publish = 'planned-only'`. No
  node calls a source-host write endpoint, and the App's key is never used.
- **labels**: the planned writes run, through the GitHub App.

#### What each open PR gets

One `triage:<verdict>` label, one triage comment, and one `pr-triage/verdict`
commit status on the head commit. The App writes all three. These are the only
labels it ever adds or removes:

| Verdict label | Meaning | Status | Next move |
| --- | --- | --- | --- |
| `triage:low-risk` | The merge signal | `success` | A person merges |
| `triage:review` | Needs a review | `pending` | Merge, or escalate to deep-review |
| `triage:deep-review` | Needs a deep review | `pending` | Merge, or hand to a person; never back to review |
| `triage:human` | A person decides | `pending` | A person merges or applies a merge label |
| `triage:blocked` | Blocked | `failure` | No further action on this commit |

Outcome labels: `merge` and `merge-watched`. The App never adds them; it removes
them when the verdict changes or the head SHA moves. Closing a PR is valid from
every state. n8n never merges or closes anything. In `model_mode: "on"` the App
also manages `triage:model-reviewed` (see [Local model
review](#local-model-review-shadow)). `rules.js` pins all eight names, so a config
edit can't point a write at another label.

**Automation only escalates.** On one head SHA the order is low-risk, review,
deep-review, human, blocked. When a new ruleset gives a less severe verdict than
the one published, the published one stays, and the comment says it was held.

#### Identities

| Identity | Does |
| --- | --- |
| The read-only token (`github-token`) | Every read in the poll and the watcher |
| The GitHub App's installation token | Every write: labels, comments, statuses. Nothing else writes |
| The bot account | Nothing here. It opens PRs in this repo, and applies no labels. The watcher reads its login (`GET /user` with the read-only token) only to accept its fix-forward marker |

The App's slug is `app_slug` in `triage/config.yaml`, and its actor login is
`<app_slug>[bot]`. Label events name only the actor, so that login is how the
App's own label events are told apart from a person's, in every `write_mode`:
`off` already plans with it, so the plan is right before the App has ever
written. A comment is the App's when its author is that login and
`performed_via_github_app.slug` is `app_slug`. Nothing learns the login from a
write response, and the database doesn't store it.

#### Human override

A triage or outcome label added or removed by anyone but the App, as the PR's
label events show, is an override **for that head SHA**. From then on n8n doesn't
add, remove or change triage labels on that SHA, and sets no `pr-triage/verdict`
status (it still sets `pr-triage/automerge-eligible`). A ruleset
change only edits the comment. `triage.publications.human_override` is set, with
the actor and label as evidence. The actor stays in the database, never in the
comment. A new head SHA ends the override.

Events belong to a head SHA from the later of the last time the poll saw another
head SHA of the PR and the latest force push. Earlier events belong to an earlier
commit.

#### `pr-triage/automerge-eligible`

A second commit status the App sets on each head SHA, from the run after that
SHA's verdict is first published. Nothing is posted while a head SHA is
untriaged (except on the revert path, below). It's `success` on one of five
paths and `failure` otherwise, with the first reason that failed as a fixed
description:

- **Class:** the App published `low-risk` on this SHA under the current ruleset,
  with no human override. Every change is a container image update (digest,
  patch or minor; not a Helm chart), every changed file is under
  `automerge_paths`, and the author is in `renovate_logins`.
- **Package:** see [Package path](#package-path) below.
- **Approval:** `merge` or `merge-watched` is on the PR, and its last `labeled`
  event is by the repository owner (read from the repo API on each run, never
  from config). That event must be later than the time n8n first recorded the
  head SHA, and later than any force push. The verdict isn't `blocked`, and no
  changed file is under `approval_excluded_paths`.
- **Model** (`model_mode: "on"` only): a Renovate PR the App published at
  `review` on this SHA, with a `merge` model outcome for the head's current
  payload (see [Local model review](#local-model-review-shadow)), no human
  override, not a draft, no `no-automerge`, the current ruleset, and no R11
  render pending. Description `eligible: model review`.
- **Revert:** the merger's own revert of a failed merge (see
  [Auto-revert](#auto-revert)). All of these hold:
  - the author is `<merger_app_slug>[bot]`;
  - the body has exactly one marker `<!-- merger-revert: pr=<n> merge=<sha> -->`;
  - PR `n` was merged at `sha` by the merger: a `triage.merges` row, or
    GitHub's `merged_by`;
  - PR `n` isn't itself a revert;
  - its latest watch is `failed` or `timeout`, unresolved, with action
    `revert`;
  - every file of both PRs is listed, and the revert's changes are exactly the
    inverse of the merge's: the same files, each status and rename swapped,
    and each patch's hunks inverted line for line;
  - no `no-automerge`.

  A revert PR gets no verdict, label or comment: R1–R11 are skipped for it and
  only this status is posted. The description is generic and names no PR.

##### Package path

`automerge_packages` in `config.yaml` lists updates that may merge outside
`automerge_paths`. Each entry names one package, its datasource, the update
types allowed (`digest`, `patch` or `minor`; never `major`, which the config
load rejects) and the exact files the PR may change. Today it holds one: the
`tailscale-operator` chart, `minor` and `patch`, in
`infrastructure/tailscale/helmrelease.yaml`. A failure there affects only remote
access, the post-merge watch covers the rollout, and auto-revert undoes it.

`success` (`eligible: allowed package update`) when all of these hold:

- the author is in `renovate_logins`, and there's no `no-automerge`;
- the PR is exactly one version change: one changed line, of a package and
  datasource an entry names, and the Renovate table has one row for that
  package with the same update type;
- that update type is in the entry's `update_types`;
- every changed file, old paths included, is in the entry's `files`, modified in
  place;
- the verdict was triaged under the current ruleset and isn't `blocked`, and the
  PR isn't a draft;
- R11 has finished for the head SHA: rendered at any level, deep-review
  included, or not run because the render failed. While R11 is pending,
  **nothing is posted**, as for an untriaged SHA. So the R11 line is on the PR
  before it can merge.

The verdict is otherwise ignored. A `review` or `deep-review` verdict, from R11
or anything else, doesn't hold the merge back.

**Accepted risk:** the operator has cluster-wide write on Services, Ingresses
and ValidatingAdmissionPolicies, and with no release age and no human look a
bad or compromised chart release gets those rights. This is accepted, as is
the decision to set no release age.

`no-automerge` (`no_automerge_label`) on a PR makes it `failure` on every path.
It's a person's label: the App never adds or removes it, and it isn't an
override. A new head SHA clears the approval, because the App removes the outcome
labels when it triages the new commit.

It's posted only when its state or description changes for that SHA. The last
one read back as sent is in `triage.publications.automerge_state` and
`automerge_description`. The readback checks state, description and that the
App is the status's creator, as it does for `pr-triage/verdict`. The
`require-triage` ruleset requires it on the default branch, pinned to the triage
App, and the [merger](#merger) merges on it.

#### Re-triage and the commit binding

Everything is keyed to `(repo, pr, head_sha)`. The comment starts with
`<!-- pr-triage:v1 sha=<head> ruleset=<rs> verdict=<v> -->`, and the status is set
on that commit, so a verdict never outlives the commit it judged. A re-triage
happens on a new head SHA or a new ruleset:

- **Changed verdict:** swap the label, remove `merge` and `merge-watched`, post a
  new comment, set the status.
- **Same verdict:** edit the existing comment in place and re-set the status. No
  label change.
- **New head SHA:** remove the verdict and outcome labels, then triage fresh. The
  override ends.

An unchanged PR under unchanged rules makes no write at all.

The comment is built from fixed templates only. A reason that fits none shows as
`other reason (see triage.verdicts)`, and PR references are written without `#`.
The comment and status text go through the redaction patterns, and a hit
publishes nothing for that PR.

**Fail safe.** A run publishes nothing when the negative control isn't `fail`,
the cluster version couldn't be read (so R4 can't run), or no redaction patterns
loaded. A PR whose label events or comments couldn't all be read is skipped. A
failed write is recorded, never retried in the same run, and never blocks a PR.
The run clears its ETags, so the next run reads every PR again and plans from
what was last published. The published columns change only once every write of a
plan read back as sent.

#### Where the writes are

All writes live in the sub-workflow `PR triage: publish`
(`workflows/triage-publish.json`, ID `TriagePublishV01`). It saves no executions of
any kind, and only the poll and the watcher may call it
(`callerPolicy: workflowsFromAList`), each only through its own `Write gate`. Each
call carries one write. It signs a JWT with n8n's JWT node (RS256, the key from the
`jwtAuth` credential overwrite) and calls `GET /app` with it. If that App's `slug`
isn't `app_slug`, it stops there: no token, no write, and the PR's outcome is
`failed`, so the run is `ok = false`. Otherwise it exchanges the JWT for an
installation token scoped to this repository, makes the write, reads it back and
returns only statuses and IDs. The token never leaves it.

`sync-code-nodes.js` enforces the allowlist. Each write must match its template
exactly: method, URL, body and headers.

| Write | Node |
| --- | --- |
| `POST /app/installations/{id}/access_tokens` | Installation token |
| `POST /repos/{r}/labels` | Create label |
| `POST /repos/{r}/issues/{n}/labels` | Add label |
| `DELETE /repos/{r}/issues/{n}/labels/{name}` | Remove label (rule-1 names only) |
| `POST /repos/{r}/issues/{n}/comments` | Create comment |
| `PATCH /repos/{r}/issues/comments/{id}` | Edit comment (body only) |
| `POST /repos/{r}/statuses/{sha}` | Set status (`status_context` only) |
| `POST /repos/{r}/statuses/{sha}` | Set automerge status (`automerge_context` only) |
| `POST /repos/{r}/labels` | Create watch label (R10's three `rollout:` labels only) |
| `POST /repos/{r}/issues/{n}/labels` | Add watch label (R10's three `rollout:` labels only) |

It refuses any other non-GET request in the sub-workflow, any GitHub write
outside it, a call into it that doesn't come through a `Write gate` true output,
a Code node there that could make a request, and any execution saving there.

#### `runs.publish`

| Value | Meaning |
| --- | --- |
| `planned-only` | `write_mode` is `off`. The plans are in `triage.publications` |
| `skipped-unhealthy` | Fail safe: nothing published |
| `no-op` | Nothing to write |
| `published` | Every planned write read back as sent |
| `redaction-hit` | At least one PR's comment hit a pattern and was not published |
| `failed` | A write or its readback failed, or `GET /app` named a different App. The run is `ok = false` |

Per PR, `triage.publications.outcome` is `planned-only`, `publishing`, `published`,
`failed`, `up-to-date`, `redaction-hit` or `skipped-<reason>`.

#### The GitHub App

Created by hand under the owner's account, installed on this repository only. No
webhook, no events. Permissions, checked against GitHub's
"Permissions required for GitHub Apps":

- **Pull requests: write**, for labels (create, add, remove) and comments on PRs.
  The issues endpoints accept Pull requests or Issues, so Issues: write also
  works and isn't needed besides.
- **Commit statuses: write**, for `POST /repos/{r}/statuses/{sha}` and the
  readback.
- **Metadata: read**, which every App has.

The installation token asks for issues, pull requests and statuses (write) and
metadata (read), scoped to this one repository.

Three fields in the 1Password item `n8n`: `github-app-id`,
`github-app-installation-id` and `github-app-private-key-b64` (see
[Secrets](#secrets)). Rotating the key is a 1Password change plus a pod restart.
The App's slug is `app_slug` in `triage/config.yaml`; renaming the App needs a PR
changing it, or every write fails at the `GET /app` check.

#### Turning it on, and off

On: a one-line PR setting `write_mode: "labels"` in `triage/config.yaml`. That
changes the ruleset, so the next run re-triages and publishes every open PR. Each
gets one label, one comment and one status. The run after that makes no writes.

Off: a one-line PR setting `write_mode: "off"`. Labels, comments and statuses
already written stay. This is fix-forward. Don't revert the labels PR: its
migration moved the stored verdicts.

### Reading verdicts

```sh
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "select pr, verdict, reasons, ruleset, finalised_at, created from triage.verdicts order by created desc limit 20;"
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "select id, started, finished, pr_count, negative_control, ok, publish, ruleset from triage.runs order by id desc limit 10;"
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "select pr, left(head_sha, 12), verdict, label, status_state, human_override, outcome, planned_at from triage.publications order by planned_at desc limit 20;"
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "select c->>'id' as check, c->>'result' as result, c->'evidence'->>'source_url' as source, c->'evidence'->>'etag_or_sha' as etag
     from triage.verdicts v, jsonb_array_elements(v.checks) c where v.pr = <number> order by v.created desc limit 9;"
```

A run with `finished` empty failed partway. Its execution is in the n8n UI under
Executions.

### Rulesets and re-triage

Each verdict records the ruleset that produced it:
`r<sha256(rules.js)[:12]>.c<sha256(config.yaml)[:12]>`. The `triage-schema`
initContainer loads both files into `triage.config` with their hashes, and Start
run builds the ruleset from them. `sync-code-nodes.js` keeps the Triage node's copy
of `rules.js` identical to the file, so the hash names the code that ran.

Verdicts are keyed by `(repo, pr, head_sha, ruleset)`. A head SHA counts as done
when it has a verdict under the current ruleset, or a finalised verdict under any
ruleset. So:

- A Renovate rebase gets a new verdict.
- An unchanged PR under unchanged rules is never re-triaged.
- A merged change to `rules.js` or `config.yaml` re-triages every open PR on the
  next run after the pod restarts, `per_run_cap` at a time. PR-list ETags are
  stored per ruleset, so a `304` from the old one can't hold that back.
- Older verdicts stay as history. Rows from before rulesets have an empty
  `ruleset`.

**Carried rows.** When a new ruleset gives the same verdict and the same result
for every check as the latest row for that head SHA, the new row is *carried*: it
stores the verdict and reasons, `checks` is NULL, and `carried_from` names the full
row that holds the checks. A carried row's `carried_from` is always a full row,
never another carried row. Any changed result is recorded in full. Start run reads
the latest row per head SHA for the comparison. A carried row still counts as a
verdict under its ruleset, so each PR is evaluated once per ruleset.

```sh
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "select v.pr, v.verdict, v.ruleset, v.carried_from, coalesce(v.checks, src.checks) is not null as has_checks
     from triage.verdicts v left join triage.verdicts src on src.id = v.carried_from
     order by v.created desc limit 15;"
```

With `write_mode: "labels"`, a new ruleset that gives the same verdict edits the
comment in place and re-sets the status, and never changes a label. See
[Re-triage and the commit binding](#re-triage-and-the-commit-binding).

To stop a head SHA being re-triaged, finalise its verdict:

```sh
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "update triage.verdicts set finalised_at = now() where pr = <number> and head_sha = '<sha>' and finalised_at is null;"
```

To re-triage a PR under the current ruleset, delete its verdict rows for that
ruleset. A full row that a carried row names can't be deleted until the carried
row is.

### Redaction patterns

`REDACTION_PATTERNS` holds one pattern per line. Blank lines and lines starting with
`#` are skipped. A line written `/.../` is a case-insensitive regular expression, and
anything else is a case-insensitive substring. The `triage-schema` initContainer
replaces the table contents on every pod start, so after changing the 1Password
field, restart the pod. The patterns appear in the poll workflow's execution data,
which n8n users can see.

## R10: post-merge watch

`PR triage: post-merge watch` (`TriageWatch00001`) runs every 5 minutes. It
labels, comments and alerts; it never reverts anything itself. The merger
reverts its own failed merges (see [Auto-revert](#auto-revert)).

**What's watched.** Every merge to the default branch, whoever merged it. The
watcher lists closed PRs (`sort=updated`, with an ETag) and takes merges newer than
`triage.watch_cursor`. Its first run starts an hour back. For each merge, using the
merge commit SHA, `planWatch` reads the changed files (at the merge commit) and
picks targets:

- the Flux Kustomization that applies each changed path, from
  `watch_kustomizations` in `config.yaml` (longest prefix wins; a test checks it
  against every Flux Kustomization in the repo);
- each changed HelmRelease, at its new chart version;
- each Deployment or StatefulSet whose `image:` changed. An image change in any
  other kind gets only the Kustomization check, and a note.

A merge with no target (docs only, say) is `ok` at once.

**Pass, fail, timeout.** Each run checks each pending watch through
`TriageClusterV01`:

| Target | ok when |
| --- | --- |
| Kustomization | `lastAppliedRevision` is the merge SHA or a later commit that includes it (compare API `identical` or `ahead`), and `Ready` isn't `False` |
| HelmRelease | `history[0]` is the new chart version, `deployed`; `Ready` isn't `False`; `observedGeneration` current |
| Deployment, StatefulSet | generation observed, every replica updated and ready, the new image in the spec |

`failed` needs the same failing condition on two checks in a row: a Kustomization
`Ready=False` (not `Progressing` or `DependencyNotReady`) at a revision with the
merge, a HelmRelease install or upgrade failure on the new version, a Deployment
past its progress deadline, or a target that's gone. `timeout` is
`watch_timeout_min` (30) after the merge. Rows are in `triage.watches`.

`Ready=Unknown` with the revision already applied is a pass. Flux sets it for
the few seconds each reconcile takes, and the watcher and Flux both run every 5
minutes, so a check can land in that window every time.

**Fix forward.** A failure is fix-forward, and its comment says "Fix forward —
no revert", when the change is one-way, or the PR says so:

- a line `rollback: fix-forward` (case-insensitive, its own line, not in a code
  block or a quote) in the PR description, a review or a comment, written by the
  App, the bot (the read-only token's own login) or the repository owner. Logins
  are read at run time; none is in Git;
- a change to a YAML manifest (not docs, code, or YAML under `fixtures/`) that
  is one-way: an `image:` line for a `fix_forward_packages` package (InvenTree)
  added or removed, or a changed `tag:` under its `repository:`; a Postgres image
  whose major changes; a changed `spec.version` in a k3s Plan; a changed chart
  version in the Longhorn HelmRelease; or a removed `kind: PersistentVolumeClaim`
  document. Naming a package anywhere else doesn't count.

**Shared failures.** A Kustomization failing at revision R fails every pending
watch whose merge R includes, so one failure can't be pinned on one of them. When
a watch finishes (`failed` or `timeout`) and another watch fails on the same
Kustomization at the same revision in that run, they finish together, as one
group: `triage.watches.failure_group` holds `kustomization <name>@<sha>` for each.
A watch failing only on its own HelmRelease or workload has no group. A group of
one is attributed like any other failure.

**Already failing.** A merge whose failing target was already failing from an earlier merge (`triage.watches.preexisting`) joins that failure's group as `rollout:investigate` (fix-forward still wins), and its comment names the earlier PR.

**What it publishes.** Nothing on `ok`: no label and no comment. The row still
records `ok`. On `failed` or `timeout`, exactly one of these labels:

| Label | When | What to do |
| --- | --- | --- |
| `rollout:revert` | attributed to this merge, not fix-forward | If the merger made the merge, it opens and merges the revert; otherwise revert by hand |
| `rollout:fix-forward` | attributed to this merge, fix-forward | Fix forward; never revert |
| `rollout:investigate` | a shared failure (a group of two or more) | Find which merge broke it; a fix-forward member still isn't reverted |

The watcher creates them if missing (`b60205`, `d93f0b`, `fbca04`). Each failed PR
also gets one App comment marked
`<!-- pr-triage-watch:v1 sha=<merge> status=<status> -->`, listing what didn't
roll out. For a shared failure it lists every PR in the group with its merge SHA,
and the failing Kustomization, revision and condition.

One Home Assistant alert goes through `TriageAlertV01` per attributed failure, and
one per group (sent for its lowest watch id):

```json
{"source": "pr-watch", "pr": 287, "prs": [287], "status": "failed", "action": "revert", "fix_forward": false, "auto_revert": false, "checked": "<ISO-8601 UTC>"}
```

`action` is `revert`, `fix-forward` or `investigate`. `prs` lists the PR numbers,
one for an attributed failure; `pr` is the first of them. `fix_forward` is true
if any PR in it is. `auto_revert` is true when the merger will attempt a revert:
`action` is `revert`, `merge_mode` isn't `off`, the merge was the merger's
(`triage.merges` or `merged_by`), and it isn't itself a revert. The comment
then says the merger opens a revert PR instead of "Revert by hand". No URL, name
or cluster detail goes in the alert.

There is never a second comment for one merge SHA, and never an alert on `ok`.
The watcher only reads the fix-forward marker; the triage comment doesn't mention
it. The old `triage:post-merge-*` labels stay on the PRs that have them; the
watcher no longer writes them.

**Resolution.** A `failed` or `timeout` watch stays a failure until it
resolves. Each run re-reads the failing targets of every unresolved failure
(at most 50) through `TriageClusterV01`, and sets `triage.watches.resolved_at`
and `resolution` when every failing target (each one not `ok` in its last
detail) is one of:

- **`later-ok`**: a later merge's watch finished `ok` on that target;
- **`pruned`**: a Deployment, StatefulSet or HelmRelease that now reads 404,
  while every Kustomization target of the watch has applied a revision past the
  failed merge (compare API `ahead`) and isn't `Ready=False`. A 404 while the
  Kustomization is `Ready=False`, or still at the merge, isn't pruned.

`resolution` is `pruned` if any target was pruned, else `later-ok`. The third
value, `owner-cleared`, is set by the merger (see [Merger](#merger)). A
resolution never changes the `rollout:*` label or the comment: they stay as the
record. A run with an unresolved failure isn't idle.

**`watch_write_mode`** in `config.yaml` is `labels` (on since the R10 shadow run) or `off`. `off`
records each plan in `triage.watches.planned_actions` and writes nothing, sends no
alert, and doesn't revisit the watch. `labels` writes and alerts, and needs
`write_mode: "labels"` too. Turning it on is a one-line PR; watches planned under
`off` stay as they are. Like any `config.yaml` change, it re-triages open PRs (see
[Rulesets and re-triage](#rulesets-and-re-triage)).

**Idle runs are cheap.** With no new merge and nothing pending or to publish, a run
makes one request, the listing, usually a `304`. Each run is a row in
`triage.watch_runs`, and the heartbeat reports the last ok one.

```sh
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "select pr, left(merge_sha, 12), status, fix_forward, failure_group, targets, planned_actions->>'rollout_action', publish_outcome, alert_status from triage.watches order by created_at desc limit 10;"
```

## R11: rendered-chart diff

`flux diff` sees a HelmRelease's version line, not what the chart renders. R11
renders the old and the new chart with the repo's values, and classifies the
difference. The poll queues, a CronJob renders, `rules.js` classifies.

**Queue.** When the poll triages a PR whose R1 change is a HelmRelease chart
version, it reads the HelmRelease file at the head commit (public raw URL) and
inserts one `triage.render_requests` row per release (`Queue render`,
`ON CONFLICT DO NOTHING` on `(repo, pr, head_sha, path, release)`). The row
holds the chart, both versions, the repository URL from `helm_index`, the
cluster version R4 read, and the release and namespace resolved the way Flux
does: `releaseName`, else `<targetNamespace>-<name>`, else the name; the
namespace is `targetNamespace`, else the Flux Kustomization's, else the
object's. A chart with no `helm_index` entry or an OCI source is inserted as
`unsupported`. A file that can't be read, or no cluster version, inserts
nothing, and R11 says why.

**Render.** `CronJob triage-render` (every 5 minutes, one at a time, 10-minute
deadline) runs `triage/render.sh` in the Postgres image, with static `helm` and
`yq` copied in by two initContainers. It logs in as `triage_render`, claims up
to 3 pending requests (`FOR UPDATE SKIP LOCKED`, `attempts + 1`) and for each:

1. fetches the HelmRelease at the head commit and finds the matching document;
2. stops at `valuesFrom` or `postRenderers` (`unsupported`);
3. takes `spec.values` and replaces every `${VAR}` with `subst-<var>`, so no
   resolved value enters the job or the database;
4. pulls each chart version, records the `.tgz` SHA-256 and `appVersion`, and
   runs `helm template --include-crds --skip-tests --kube-version <cluster>`;
5. stores both renders as JSON arrays in `triage.renders` (over 8 MiB is
   `failed`) and marks the request `done`.

An error marks it `failed` with an error code. A fetch or pull error is
retried until 3 attempts. The new chart failing to render where the old one
rendered keeps the old render: that is a finding, not a miss. The job logs one
line per request, never values. It mounts no service-account token, runs
non-root on a read-only root filesystem, and has no cluster credentials.

`triage_render` is a login role with the same hardening as `triage`, limited
to 2 connections. It has `SELECT, UPDATE` on `render_requests` and `INSERT` on
`renders`, and nothing else: no `DELETE`, no other table.

**Classify.** The poll's `Renders` node reads each open PR's requests and
renders. `classifyRender` keys objects by `apiVersion/kind/namespace/name` and
drops noise: the `helm.sh/chart`, `app.kubernetes.io/version` and `chart`
labels, `checksum/*` annotations, and an image tag that moves exactly from the
old `appVersion` to the new one. Any label or annotation, on an object or its
pod template, whose value moves exactly from the old `appVersion` to the new
one (with or without a leading `v`) is noise too, whatever its key. Any other
change to that key counts. Then:

| Difference | Level |
| --- | --- |
| A CRD added, removed, or with a changed spec | `deep-review` |
| A Service's type, ports (port, targetPort, protocol, nodePort) or selector | `deep-review` |
| A kind added or removed, a new image, another pod-template change, the new chart failing to render, or any other change | `review` |
| Nothing left | `clean` |

Findings name kinds and counts only, never a rendered value, because they
reach a public comment. The `R11` check records the request ids, both chart
digests and the classification. Pending, `failed` and `unsupported` are
`not_run` with the reason.

**In the comment.** The triage comment gets one line, built from fixed
templates and checked by the redaction filter with the rest of the comment:
`R11: <level> — <findings>` (`R11 (shadow, not used): …` in shadow mode), or `not run yet` / `not run`
with a reason. A render usually finishes after the PR was triaged, so the line
is worked out on every run that reads the PR, and the comment is edited in
place when it changes. A render that finished since the last run makes the next
run skip the PR-list ETag, so it reads every PR. The plan stores the result
(`publications.planned.r11`), and `Renders` sends the rendered objects only
while no plan holds the result under the current ruleset, so each render is
read about once.

**`r11_mode`** in `config.yaml`:

- `shadow`: the line is shown, and the verdict is computed exactly as
  without R11.
- `on` (shipped): a `review` or `deep-review` result raises the verdict to that level,
  never lowers it. A render that finishes after triage raises the published
  verdict on the next run, like any escalation. Not run changes nothing.

It ran in shadow until every open chart PR's shadow result was reviewed, and
is now `on`. Changing the mode is a one-line PR, and re-triages open PRs like
any `config.yaml` change.

**Testing a render locally.** `RENDER_DRY_RUN=1 RENDER_REQUESTS=<file> sh
triage/render.sh` takes one request per line as JSON, skips the database, and
prints each result (status, digests, `appVersion`s and both renders) as one JSON
line, ready for `classifyRender`. It needs `helm`, `yq` and `wget`, and no
database.

**Rollback** is `git revert`. Reverting the commit that switched it on puts
R11 back into shadow mode. Reverting R11 itself prunes the CronJob, its Secret
and its network policy. The tables and the role stay behind, unused.

## Rules drift

`config.yaml` mirrors `renovate.json` by hand: `gated` mirrors
`dependencyDashboardApproval`, `caps` mirrors `allowedVersions` (`<X` only), and
so does `dashboard_caps`, which adds what clears each cap,
`one_minor_per_pr` mirrors `separateMultipleMinor`, and `groups` mirrors
`groupName` (name and packages; the branch is config's own). A Renovate rule
added without its mirror would leave R3 and R5 judging against stale rules.
`deriveRenovateRules` in `rules.js` maps `renovate.json` to the config's shape,
and `compareRules` compares the two per section, as sets. Each difference is
`missing-in-config`, `missing-in-renovate`, or `unmappable`: an option or
matcher the mapping can't express (a regex package name, another
`allowedVersions` form, an unknown option or top-level key). Nothing is dropped
silently. Drift is advisory: no verdict reads it.

**`drift_ignore`** in `config.yaml` lists what has no mirror on purpose, each
with a one-line reason. An entry names a packageRule by its `match*` keys and
values (not its position or description), optionally narrowed to some of its
options with `keys`, or a top-level key with `top_level`. An entry that matches
nothing is reported as stale. Changing a rule's matchers makes it a new rule,
so its ignore stops matching and the drift shows.

It is checked in three places:

- **Tests.** `rules.test.js` compares the repo's two files and fails on any
  item or stale ignore. A Renovate rule change needs its mirror, or a
  `drift_ignore` entry, in the same PR.
- **The PR comment.** For an open PR whose changed files include either file,
  the poll reads both at the head commit (public raw URLs) and adds one line
  to the triage comment: `Rules drift: none`, `Rules drift: <n> item(s) —
  <first 3>…`, or `not checked` with a reason. Fixed templates, through the
  redaction filter with the rest of the comment. Other PRs get no line.
- **Live, on the default branch.** Once per poll run, `Get renovate.json` reads
  the file through the contents API, conditional on the last ETag, so it is
  usually a 304. The ETag is sent only while the loaded config is the one it
  was last compared with. A new blob, or a new loaded config, is compared with
  the **loaded** config (`triage.config`, not the file in Git). The run records
  the result in `triage.runs.drift`, and the `rules-drift` row of
  `triage.heartbeat` keeps the blob SHA, ETag, result and last alert in
  `detail`. A drifting result for a new (blob, config) pair calls
  `TriageAlertV01` once with `{source: "rules-drift", drift: true, items,
  keys (first 5), sha (short)}`. A later clean result sends one `drift: false`
  recovery. The alert counts as sent only on a 2xx, so a failed one is sent
  again on the next run. A failed read records `drift: null`, keeps no ETag,
  never alerts and never fails the run. The Home Assistant receiver for
  `rules-drift` lives outside this repo.

**Rollback** is `git revert`: `runs.drift` and `heartbeat.detail` (and the
`rules-drift` row) stay behind, unused.

## Merger

The `triage-merge` CronJob (`triage-merge.yaml`, `triage/merge.js`,
`triage/merge-db.sh`) merges PRs as a second GitHub App, `merger_app_slug` in
`config.yaml`. It runs every 5 minutes, `concurrencyPolicy: Forbid`, and merges
**at most one PR per run**, squashed, on the head SHA it checked.

**Its key never reaches n8n.** n8n credential overwrites apply per credential
type, so any workflow could use a key n8n held. The merger's App ID,
installation ID, key and database password are in the 1Password item
`triage-merger`, synced into `triage-merge-secrets` (the key base64 on one line,
decoded by the template). `n8n-secrets` takes only that item's `db-password`, so
the `triage-schema` initContainer can set the role's password. A test pins that.

**One pod, three containers**, so only one of them holds the key:

1. `read` (`postgres`, as `triage_merge`): writes every watch (its targets as
   ids, resolution and action), the last week's merges plus any a failing watch
   names, and the reverts to `gate.json` on a shared `emptyDir`.
2. `merge` (`node`, built-ins only, no database login): does the GitHub work
   below and writes `result.json`. It catches its own errors, so a failed run
   still leaves a not-ok result. It logs PR numbers and reason codes, never a
   token or a response body.
3. `record` (`postgres`, as `triage_merge`), in one transaction: inserts the
   merge into `triage.merges`, if there is one; records an owner-cleared
   resolution, a revert try and a merged revert through the definer functions;
   and beats through `triage.merger_beat(ok, detail)`. No result, or a failed
   write, beats not-ok.

`MERGER_DRY_RUN=1` on `merge` reads everything and writes nothing to GitHub.

### Modes

`merge_mode` in `config.yaml`, quoted:

- **`off`**: beats ok with `{mode: off}` and stops. No token is requested.
- **`test`**: merges only the bot's drill PRs. The head branch starts with
  `drill_branch_prefix` in this repo (not a fork), the author is the repo's bot
  account (the owner's login plus `-bot`), and every changed file, old path
  included, is under `drill_paths`. The approval path below must hold as well.
- **`on`** (shipped): merges PRs that pass the class, package or approval path.

### Each run

1. **Token.** The App JWT (RS256, 9 minutes) is signed in the container. `GET
   /app` must return `merger_app_slug`. The installation token is down-scoped to
   the configured repos and `contents: write`, `pull_requests: write`,
   `issues: read`, `statuses: read`, `metadata: read`. A reply granting
   anything more stops the run. The token lives in memory only.
2. **Rails gate**, from the watches ([R10](#r10-post-merge-watch)):
   - A watch still `pending`, or a merge in `triage.merges` with no watch yet,
     stops the run as `in-flight`. So each merge is watched before the next.
   - A `failed` or `timeout` watch with no `resolved_at` stops the run as
     `rollout-failed`. The watcher resolves it (`later-ok` or `pruned`, see
     [R10](#r10-post-merge-watch)); the merger computes nothing itself.
   - The manual escape: the repo owner removes every `rollout:*` label from the
     failing PR after the failure. Each label's last event must be the owner's
     `unlabeled`, and none may be left on it. The owner is read from the repo
     API on each run. A removal by anyone else changes nothing. The merger then
     records `owner-cleared` through `triage.merger_resolve(watch_id)`.
   - While `rollout-failed`, the run tries [auto-revert](#auto-revert), and
     considers only the merger's own revert PRs as candidates
     (`gate-revert-only` for the rest).
3. **Candidates:** open PRs, oldest first. The latest
   `pr-triage/automerge-eligible` status on the head SHA **created by the triage
   App** must be `success`. A same-context status from anyone else is ignored.
   Then every check is made again, independently of the status:
   - not a draft, and `mergeable` is `true` on a fresh read;
   - no `no-automerge` label;
   - every changed file listed;
   - **class** (`on`): a `renovate_logins` author, every file under
     `automerge_paths` and modified in place, and every changed line in each
     patch an `image:`, `tag:`, `newTag:` or `digest:` line; and the head
     carries `triage:low-risk`, last labeled by the triage App, with no human
     override on the head (a model-approved `review` PR takes the model path);
   - **package** (`on`): re-derived from the PR body and files read here, the
     same shape as the [package path](#package-path): one `automerge_packages`
     entry's package, an allowed update type, only that entry's files. On top
     of that, exactly one file, modified in place, whose patch changes one
     line, a `version:` line. No `triage:blocked`. R11 isn't read again: the
     triage App's `success` on the head SHA is the proof it finished;
   - **model** (`on`, and `model_mode: "on"`): see [Model
     path](#model-path) below;
   - **approval** (`on`, or `test` with the drill filter): `merge` or
     `merge-watched` is on the PR and its last `labeled` event is by the owner,
     no `triage:blocked`, and no file under `approval_excluded_paths`.
4. **Merge** the first one that passes: `PUT /pulls/{n}/merge` with the head SHA
   and `squash`. A 405 or 409 is recorded and the run moves to the next
   candidate. Any other failure stops the run, not ok.
5. **Beat:** `{mode, gate, considered, merged, merged_pr, skipped, refusals,
   drills}`, plus `model_shadow: {would_merge, refused}` in `model_mode:
   "shadow"`. PR numbers and reason codes only.

### Model path

Active only when `model_mode` is `"on"`. In `"shadow"` the merger logs one line
per candidate, `PR n: model path -> would-merge` or `-> refuse <reason>`, from
every check below except the eligible status (shadow never sets it), and
merges nothing on it. A head with no model job reads nothing more from GitHub.

The App's `success` status is necessary, not enough. The merger trusts no
stored verdict or flag, and re-derives each condition itself:

- a `renovate_logins` author, not a draft, `mergeable` on a fresh read, no
  `no-automerge`;
- `triage:review` on the PR, its last `labeled` event by the triage App, and no
  human override on the head SHA (the same rule as the publish);
- the App's triage comment for the head SHA has verdict `review` and no R11
  render pending;
- the App's `pr-triage/automerge-eligible` `success` on the head SHA;
- the head's **latest** model job (`gate.json` carries jobs and results; the
  role has `SELECT` on the two tables) is `done` and not truncated, with
  exactly one result row for that job's payload that wasn't rejected;
- that row's verdict is `low`, its confidence at least
  `model_merge_min_confidence`, and its model name and digest a
  `model_allowed` entry;
- the row's evidence matched again against the job's payload (`normMd`, the
  elision and length rules) with at least one reason kept. The stored `valid`
  and `kept` flags are never read;
- the payload rebuilt from the PR's title, body, files and diff, read from
  GitHub on this run, equals the job's payload and its sha256.

It merges squash on the head SHA and records path `model`. The rails gate, one
merge per run and the watch apply as on every path.

### Auto-revert

For each unresolved failed watch, oldest first, the merger opens a revert PR
only when **all** of these hold:

- the watcher's action (`planned_actions.rollout_action`) is `revert`. Never
  `fix-forward` or `investigate`;
- the merge was the merger's: a `triage.merges` row, or GitHub's
  `merged_by.login` is `<merger_app_slug>[bot]` (covers a merge whose `record`
  step failed). The PR must read as merged at that SHA;
- no revert exists for it: no `triage.reverts` row, and no PR (open or closed,
  since the merge) whose body marker names it;
- the merged PR isn't itself a revert (path `revert`, a `triage.reverts` row, or
  a marker in its body);
- `merge_mode` is `on`, or `test` and the merge was a drill (path `test`, or a
  drill branch).

It calls GraphQL `revertPullRequest` as the merger App, with GitHub's title
convention (`Revert "<title>"`) and a body carrying `rollback: revert` and the
hidden marker `<!-- merger-revert: pr=<n> merge=<sha> -->`. The try goes in
`triage.reverts` (one row per merge, unique on repo and merge SHA): the revert
PR, or an error code (`graphql-<type>`, `github-<status>`). An error keeps
merging stopped and puts `revert-failed` in the beat's `detail.revert`. It's
tried at most twice per merge, then left. One revert per run.

The revert merges on a **later** run, through the candidate loop, once n8n has
posted `pr-triage/automerge-eligible` success on it (the [revert
path](#pr-triageautomerge-eligible)). The merger re-checks the same conditions
itself: author, a single marker naming a failing watch, its own record or
`merged_by`, not a revert of a revert, the exact inverse diff, no
`no-automerge`, and in `test` mode a drill merge with files under
`drill_paths`. It merges squash on the head SHA and records path `revert`, and
`merged_at` on the `triage.reverts` row. Expect one n8n poll plus one merger
run, 15 to 30 minutes, while merging is already stopped.

**Stop rules.**

- After a revert merges, its own merge is watched like any other: the gate is
  `in-flight` until that watch finishes. Merging resumes only once the original
  failure resolves (`later-ok` or `pruned`).
- A revert whose own watch fails gets **no further auto-action**: the gate stays
  `rollout-failed` and `detail.revert` is `revert-failed`. A person takes over.
- `detail.revert` is `none`, `revert-opened`, `revert-open`, `revert-merged` or
  `revert-failed`. The dry run (`MERGER_DRY_RUN=1`) opens nothing.

### `triage_merge` role and tables

| Object | Privileges |
| --- | --- |
| `triage.watches` | `SELECT` |
| `triage.merges` | `SELECT`, `INSERT` |
| `triage.merges_id_seq` | `USAGE` |
| `triage.model_jobs`, `triage.model_results` | `SELECT` (the [model path](#model-path)) |
| function `triage.merger_beat(boolean, jsonb)` | `EXECUTE` |
| functions `triage.merger_reverts()`, `merger_revert(...)`, `merger_revert_merged(...)`, `merger_resolve(bigint)` | `EXECUTE` |

Nothing else, and no `UPDATE` or `DELETE` on any table: `triage.reverts` and the
watch resolution are written only through the definers. Each is `SECURITY
DEFINER` with a pinned `search_path`, and `PUBLIC` can't execute it:

- `merger_beat` upserts only the `merger` row of `triage.heartbeat`, and moves
  `last_success` only on an ok run;
- `merger_reverts` returns the `triage.reverts` rows;
- `merger_revert` validates its input and upserts one `triage.reverts` row;
- `merger_revert_merged` sets `merged_at` and the revert's merge SHA;
- `merger_resolve` sets `owner-cleared` on an unresolved failed watch only.

`triage.merges` has one row per merge: repo, PR, head SHA, merge SHA, path
(`class`, `package`, `model`, `approval`, `test` or `revert`), when, and
`merged_by`, the merger App's login. Once a `package` or `model` row exists, a
schema without that path in the check fails the `triage-schema` initContainer,
so a revert of either path is fixed forward on that line.

**`merge-stats`.** Once a day the heartbeat workflow writes a `merge-stats`
row in `triage.heartbeat` from `triage.merge_stats()`: for the last 7 and 30
days, merges per path, human merges (watched merges with no `triage.merges`
row, counted by `merged_by`), the share merged without a person (every merger
path except `approval`, over all merges), reverts opened and merged, and
failed and timed-out watches per path (and `human`). It is a report only:
nothing alerts on it or reads it back. The functions are read-only, run as the
caller, and only the `triage` role can execute them. The workflows' `triage` role can read `triage.merges` and
`triage.reverts`, for the revert path and the alert's `auto_revert`.

### Kill switches

- **Suspend the merger App's installation** in GitHub. The next run gets no
  token, beats not-ok, and `merger_stale` follows after 30 minutes. This is the
  fast off, and needs no deploy.
- **`merge_mode: "off"`** in `config.yaml`, through a PR.
- **`no-automerge`** on a PR keeps that one PR out.

### Live-fire aids

In `test` mode only, on a drill branch only, and only when the repo owner applied
the label (its last `labeled` event):

- **`drill:force-attempt`**: calls the merge API **skipping the merger's own
  checks**, to prove GitHub refuses on its own. The response code is recorded in
  the beat's `drills`, and not retried within the run. A merge GitHub accepts is
  recorded as a real one.
- **`drill:push-attempt`**: `PUT /contents/apps/tools/drill/push-attempt.txt` on
  the default branch with the merger's token. Expected: refused, since the App
  bypasses branch protection for pull requests only.

Both run every 5 minutes while the label is on; remove it after reading the
result. Both are ignored in `on` mode. The labels themselves are created by
hand.

**Rollback** is `git revert`: the CronJob, its NetworkPolicy and ExternalSecret
prune. `triage.merges`, `merger_beat()` and the role stay behind, unused.
Reverting P9d leaves `triage.reverts`, the resolution columns and the new
functions unused, and the merger goes back to computing later-ok itself.

## Local model review (shadow)

A local model on the laptop reviews the Renovate PRs the rules leave at
`review`. n8n queues the work, the laptop pulls it over three webhooks, and n8n
checks every result against what it sent. In `model_mode: "shadow"` (as
shipped) the results and what a model path *would* do go to the database only,
and the merger only logs its model path. **Nothing public changes**: every
GitHub action planned in shadow is byte for byte what mode `off` plans.
`model_mode: "on"` turns on the outputs below.

**The queue.** Each poll run (shadow only; `off` does none of it) passes the
open PRs it read to `planModelQueue` in `rules.js`, and one call to
`triage.model_queue_sync` does the database work:

- **Enqueue** a job for each open, non-draft PR by a `renovate_logins` author
  whose current verdict for its head is `review` and whose body still has
  release-note text. The job holds the payload, its sha256 and whether a cut
  shortened it; `(repo, pr, head_sha, payload_sha)` is unique, so a repeat
  changes nothing. The payload is the benchmark packet, built the same way:
  title, changed paths, the diff (`PR diff` reads it as `gh pr diff` would)
  cut at `model_diff_max`, and the body cut at Renovate's Configuration
  section, without HTML comments, cut at `model_body_max`, then without
  Renovate's update table. A package with `dependants` gets their checks
  appended under `DEPENDANTS:`.
- **Caps:** diff 15,000 and body 30,000 characters (the benchmark's were 6,000 and 12,000; `loadModel` allows 60,000 together); the larger caps are tested in shadow.
- **Catch up** on an open `review` head with no pending, claimed or done job: its diff is read in what `per_run_cap` leaves after the new heads, oldest first (`modelReads`); its plan is what a run with the model off plans, and a head the cap leaves over clears its repo's list ETag. Each run's counts go in the `model-queue` heartbeat row.
- **Supersede** an open job whose PR left an open list that was read, whose
  head moved, or whose head is no longer queued with that payload (new verdict,
  new body).
- **Fail** a claimed job whose lease ran out with no attempt left
  (`model_max_attempts`). It gets a result row with `attempts-exhausted` and
  outcome `escalate`.
- **Outcome**: each result that finished its job gets `merge` or `escalate`
  (`modelOutcome`). `merge` needs a valid `low` at or above
  `model_merge_min_confidence`, an uncut payload, no pending R11 render for the
  head, and a rules verdict that is still `review`. Anything else escalates.

**The endpoints.** Workflow `TriageModelHook1` (`PR triage: local-model hook`)
answers three `POST`s under `/webhook/` on the n8n host:

| Path | Body | Response |
| --- | --- | --- |
| `triage/claim` | `{device, max}` | `{jobs: [{id, pr, head_sha, payload}], lease_token}`: up to `model_claim_max` jobs, oldest first, leased for `model_lease_min` minutes. In mode `off`, no jobs. |
| `triage/heartbeat` | `{lease_token}` | `{ok}`: extends every live lease under the token |
| `triage/result` | `{job_id, lease_token, head_sha, model, model_digest, verdict, confidence, reasons: [{code, evidence}], summary, resolve?}` | `{accepted, reason}` |

Each needs `Authorization: Bearer <triage-model-token>` (a Header Auth
credential filled by the overwrite); without it n8n refuses the request. The
workflow saves no execution, success or error, because the request headers
carry the token, and it isn't offered to MCP. The `import-workflows`
initContainer publishes it only when the overwrite holds a token of at least
32 characters; otherwise it stays unpublished and no webhook answers.

Claiming is one statement in `triage.model_claim` (`FOR UPDATE SKIP LOCKED`),
so two claims never get the same job. A lease that runs out is claimed again,
and each claim counts an attempt. The three webhooks, and the poll, write the
model tables only through definer functions with a pinned `search_path`
(`model_claim`, `model_heartbeat`, `model_submit`, `model_queue_sync`). The
`triage` role has `EXECUTE` on those and `SELECT` on the two tables, nothing
more.

**Validation** (`validateModelResult`). Every result is stored, in
`triage.model_results`. Hard rejects leave the job as it is:
`bad-lease` (no such claimed job, another token, or the lease ran out),
`superseded`, `stale-head` (not the job's head), `model-not-allowed` (name and
digest must match a `model_allowed` entry), and `bad-schema` (verdict
`low`/`review`/`block`, confidence 0 to 1, one to three reasons with a
kebab-case `code` of at most 40 characters and a string `evidence`, a
`summary` of at most 600 characters, and an optional `resolve`: zero to three
strings, each 1 to 200 characters once trimmed). `resolve` is stored, trimmed,
in `model_results.resolve`; it never changes an outcome. Each reason is then checked: evidence
that elides (`...` or `…`), is under 12 characters once normalised, or isn't in
the payload is marked `kept: false`. Both sides are normalised first (`normMd`:
zero-width spaces, link targets, markdown punctuation and arrows removed,
whitespace collapsed, lower case), so a quote that differs only in markdown
still counts. With no reason kept the result is `evidence-not-found`: stored
invalid, and it finishes the job. `model_submit` checks the lease again under a
row lock before it finishes a job.

**What shadow records.** `triage.model_jobs` (the queue, with status, lease
holder and attempts) and `triage.model_results` (each result, why it was
rejected, which reasons were kept, and the outcome). The heartbeat's
`triage-poll` row carries `detail.model`: pending, claimed and failed job
counts and the last result's time. Nothing alerts on it: the laptop sleeping is
normal. `prune_runs` removes jobs and results after 30 days.

**The current payload.** A head's model outcome comes only from its latest
job (the highest id for repo, PR and head SHA) and a result for that job's
payload: its latest valid result, else the `evidence-not-found` row that
finished it. A failed job is an outcome too (`escalate`). A result for an
older payload of the same head (say, before the PR body was edited) is never
used to publish or merge: while the newer job is pending there is no model
outcome, and the PR stays at `review`. The poll's `Start run` reads this per
head (`model_heads`); `modelForHead` in `rules.js` turns it into the outcome.

**`model_mode: "on"`.** The publish, for a head with a model outcome and no
human override:

- a `Model review:` line in the triage comment: outcome, verdict, confidence,
  the kept reason codes, the summary, and up to three `resolve` items. The free
  text is reduced to plain text and checked against the redaction patterns;
  any hit drops all of it (summary and resolve), keeping the codes and outcome;
- the `triage:model-reviewed` label, added while the head's current payload
  has an outcome, removed when it has none;
- **merge**: the verdict stays `review` (`triage:review` kept), and
  `pr-triage/automerge-eligible` is `success`, `eligible: model review`, on
  the [model path](#model-path). A draft, `no-automerge`, a stale ruleset, an
  R11 render pending or a review label not set by the App fails it;
- **escalate**, a failed job included: `deep-review`, with the usual reset (a
  new comment, `merge` and `merge-watched` removed), and the comment shows the
  reasons and resolve items. Only a `review` verdict is raised, and automation only escalates, so it stays
  on that head.

Under a human override the comment shows the line and nothing else changes.
A person adding or removing `triage:model-reviewed` is itself an override.
A new model result clears the repo's list ETag in mode `on`, so the next poll
publishes it.

**Off switch.** `model_mode: "shadow"` stops every GitHub output and the merger
model path; `"off"` also stops the queue: the poll queues and records nothing,
and a claim returns no jobs. Removing the token unpublishes the hook on the
next pod start.

**Rollback** is `git revert`: the two tables and the four functions stay
behind, unused, and so does the `triage-model-token` field.

## Dependency Dashboard watch (shadow)

Renovate holds some updates on its Dependency Dashboard issue: those that need
approval, those waiting for their schedule and those whose PR was closed. The
version caps in `renovate.json` hold others, with no line anywhere. Workflow
`TriageDashboard01` (`PR triage: Dependency Dashboard watch`) looks at each one,
works out whether it could go ahead, and stores the answer with its evidence in
`triage.dashboard_items`.

**Shadow writes to the database only.** No issue, comment, label, checkbox or
Home Assistant call: every GitHub request is a GET, and `dashboard.test.js` fails
on any node that could write. `dashboard_mode` is `off` or `shadow`; `on` is
rejected until there is something for it to publish.

**When it runs.** Daily at 21:40 UTC, and when the poll sees the issue's ETag
change. The poll's part is one conditional GET per run. It stores the new ETag
(heartbeat row `dashboard-etag`) before it calls the watch, so a change starts one
run, not one every 15 minutes.

**What it reads.** The issue, found by title and Renovate's login; `renovate.json`
and the files that pin a held update, on the default branch; each source
repository's releases and security advisories (the newest 100 of each); the Helm
indexes; the endoflife.date API; and the cluster's `/version`, through
`TriageClusterV01`. `DASHBOARD_SOURCES` in `rules.js` maps a package to its source
repository and EOL product.

**The checks.** Each gives a result and a list of `{source, etag_or_sha, value}`.
With no evidence the result is `not-run`, never a pass.

| Check | Looks at |
| --- | --- |
| `age` | Days since the target's release, against `dashboard_min_age_days`. A `.0` minor or major waits for its first patch, or for `dashboard_first_patch_grace_days`. |
| `support` | Whether the target's release line is supported, and advisories. One that covers the current version sets `priority` and changes nothing else; one that covers the target needs reading. |
| `breaking` | Breaking-change markers in every release after the current version up to the target, and which of the fields they name appear in the repo's files. |
| `prereqs` | A chart's `kubeVersion` against the cluster. For k3s, no skipped minor, and every pinned chart's `kubeVersion` against the **target** version. The packages in `one_minor_per_pr` move one minor at a time. |

**The states**, worst first:

| State | Meaning |
| --- | --- |
| `blocked` | A prerequisite isn't met, or a cap still holds. `checks.reason` says what it needs. |
| `needs-reading` | A person reads the notes: there are markers, or a check couldn't run. No EOL source alone doesn't count. |
| `wait` | Only time is missing. |
| `ready` | All checks passed. That is a prompt to look, not an approval. |
| `info` | Waiting for its schedule, its PR was closed, or nothing is released above the cap. |
| `gone` | No longer on the Dashboard. `prune_runs()` deletes it after 30 days. |

**Caps.** Each `allowedVersions` cap gets a row, key `cap:<package>`.
`dashboard_caps` says what clears it: `cluster_minor_gte`, or `manual`, which never
clears by itself. A cap with no entry is [rules drift](#rules-drift), and so is an
entry with no cap. A cleared cap goes through the same four checks; lifting it is
still a change to `renovate.json`. `dashboard_links` names the issues that track an
update.

**Each run checks itself.** A synthetic update with `BREAKING CHANGE` in its notes
must come out `needs-reading`, and a synthetic cap whose condition is true must
clear. If either is wrong, or the issue or `renovate.json` can't be read, the run
is broken: it leaves every item as it was, doesn't move `last_success`, and fails
its execution. The [dead-man](#dead-man) reports it after 26 hours.

The `dashboard-watch` row of `triage.heartbeat` holds the last run: the count per
state, the controls, the error if any, and `would_publish`, whether the list
differs from the previous run's.

```sh
kubectl -n tools exec deploy/n8n-db -- psql -U n8n -d n8n -c \
  "select key, current, target, state, links, checks ->> 'reason' as reason from triage.dashboard_items order by state, key;"
```

**Rollback** is `git revert`; the table and the two heartbeat rows stay behind,
unused. `dashboard_mode: "off"` stops it without a revert.

## Upgrades

- The n8n image is pinned to an exact version, and Renovate bumps it after a 7-day
  release age, in a weekly window. n8n runs its own database migrations on start.
- n8n majors are held for approval on the Dependency Dashboard, and the triage
  config mirrors that gate.
- The `import-workflows` initContainer uses the same image as n8n, so both bump in
  one PR.
- Postgres majors are held for approval on the Dependency Dashboard. A major needs
  a dump and restore; [db-backup.md](db-backup.md) has the dump and the restore.

## Not declarative

- The owner account: datastore state, protected by the volume backups.
- Workflows or credentials created in the UI and not committed (see
  [Workflows from Git](#workflows-from-git)).
- The verdict and run history in the `triage` schema. It's a working record, and
  re-polling rebuilds it for open PRs. A `finalised_at` set by hand isn't rebuilt;
  the volume backups hold it.
- The DNS record on both local DNS resolvers.
- The Home Assistant side of the [dead-man](#dead-man): the webhook receiver,
  the watchdog and the notification, built by hand in Home Assistant.
- The GitHub App, its permissions and its installation: created by hand. Its
  identifiers and key are in 1Password, and its slug is in `config.yaml`.
- `triage.publications`. Like the verdicts, a working record: the labels,
  comments and statuses on GitHub are the visible state, and the next run plans
  from what it reads there.
- `triage.watches`, `triage.watch_cursor` and `triage.watch_runs`: the watcher's
  working record. A lost cursor restarts the watch an hour back.
- `triage.render_requests` and `triage.renders`: R11's working record. A lost
  request is queued again the next time the PR is triaged.
- `triage.model_jobs` and `triage.model_results`: the local-model queue's
  working record. Open PRs are queued again on the next poll that reads them;
  past results are kept only by the volume backups.
- `triage.dashboard_items`: the Dashboard watch's working record. The next run
  rebuilds it, except `first_seen` and `last_changed`.
- The laptop side of the [local-model review](#local-model-review-shadow): the
  model runtime and the client that claims jobs and posts results. A private
  record of how it's set up exists outside this repo.
- `triage.merges`: what the merger merged. Not rebuilt by any run; the volume
  backups hold it. The merges themselves are in the repo's history.
- The merger App, its installation, the `require-triage` and `protect-main`
  rulesets (the App is `protect-main`'s bypass actor for pull requests only),
  and the `drill:*` labels: set by hand in GitHub. The App's identifiers and key
  are in the 1Password item `triage-merger`.
