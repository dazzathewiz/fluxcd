# Central logging (Loki + Alloy)

Collects pod logs and Kubernetes events so that a wedged Flux chain, a failed
Helm release or an API rejection posts to Slack, and so that a dead log shipper
is noticed.

## Architecture

```text
pod logs ──┐
           ├─ Alloy (DaemonSet) ── mask, drop debug ──► Loki ◄── Grafana rules ──► Slack
events ────┘                                      (tenant cloud)
```

| Piece | Where |
| --- | --- |
| Flux Kustomization `logging` | `clusters/home/logging.yaml` |
| Loki and Alloy HelmReleases | `infrastructure/logging/` |
| StorageClass `longhorn-diskencrypt-2r` | `infrastructure/configs/longhorn.yaml` |
| Datasources, contact point, alert rules | `apps/monitoring/grafana/app/provisioning/` |

- **Loki** runs as a single binary on a worker with filesystem storage on a
  30 Gi volume. Retention is 30 days, enforced by the compactor. Retention is by
  age only: nothing trims by size, so watch the volume if ingestion grows.
- **Alloy** runs on every node, control plane included, and reads
  `/var/log/pods`. Read positions are kept in `/var/lib/alloy` on the host, so a
  restarted pod resumes where it stopped. Events come from the API and are
  written by one clustered instance. Events from before Alloy started are not
  collected.
- Every stream has a static label `source`, either `pods` or `events`.

## Fail-open rules

- `logging` is its own Kustomization with `wait: false`. **Nothing may
  `dependsOn` it**, and it stays out of `infra-controllers`, `infra-configs` and
  `apps`. If Loki or Alloy breaks, nothing else is blocked.
- Hosts and containers log locally first. Shipping is a side effect: no workload
  may need Loki to start or to run.
- `logging` has no `postBuild`. Flux substitution would rewrite the `$1`
  references in the Alloy config. The Grafana provisioning ConfigMaps opt out
  with the `kustomize.toolkit.fluxcd.io/substitute: disabled` annotation.

Grafana is the exception to keep in mind: an invalid provisioning file, or a
missing Slack secret, stops Grafana starting. It doesn't block Flux, because the
`grafana` Kustomization has `wait: false`.

## Tenants

Loki requires an `X-Scope-OrgID` header on every request. The header separates
tenants; it isn't authentication. Anything that can reach the Loki Service can
choose any tenant, and the Service is ClusterIP only.

| Tenant | Contents | In Grafana |
| --- | --- | --- |
| `cloud` | Cluster pod logs and events. Masked before they are stored. | Datasource `cloud` |
| `local` | Logs that must not be shown to anonymous viewers. Nothing writes here yet. | **No, deliberately** |
| `replay` | Fixtures for testing rules. Accepts old timestamps. | Datasource `replay` |

Grafana allows anonymous Viewer access, and open-source Grafana can't restrict a
datasource per user. Anyone who can open Grafana can query every datasource in
it, so `local` has none. Treat `cloud` as readable by anyone on the network.

## Masking

Alloy masks these before a line leaves the node: `Authorization` values, bearer
and basic credentials, media-server tokens, API keys, AWS-style access and secret
keys, and private-key blocks. Lines at `debug` level are dropped.

It is pattern matching, so it's a safety net and not a guarantee. A multi-line
private key arrives as one entry per line: full-width body lines are masked, but
a short last line isn't.

## Alert rules

Folder `Logging`, evaluated every minute against `cloud`. Each rule names the
`homelab-critical` contact point itself, so the notification policy tree in the
Grafana UI is left alone.

| Rule | Fires when | Severity |
| --- | --- | --- |
| R1 Flux chain blocked | 3 or more health-check failures for one Kustomization in 30 min | critical |
| R2 Helm release failed | An `InstallFailed`, `UpgradeFailed` or `RollbackFailed` event for a HelmRelease in 30 min | critical |
| R3 Stale HelmRelease condition | helm-controller calls a release in sync (15 min) after an R2-type failure (30 min) | critical |
| R4 API rejection | A validation, CEL, `Invalid value` or `kubeVersion` error in events or Flux controller logs in 30 min | critical |
| R8 Log pipeline heartbeat | A `source` is silent for 15 min, or Loki can't be queried, for 3 min | warning |

Known limits:

- **R1 needs a retry cycle under about 15 minutes.** A Kustomization whose
  `timeout` plus retry interval is longer fails fewer than 3 times in the
  window. Today that applies to `tailscale-operator` and
  `cluster-orchestration`. R2 still catches a failed Helm release behind one.
- **R3 also fires after a genuine recovery.** A release that failed and was then
  fixed matches for up to 30 minutes. Check the HelmRelease's `Ready` condition:
  if it is `True`, there is nothing to do.
- **Only R8 alerts when Loki is down.** R1 to R4 keep their last state when a
  query fails, so an outage neither fires nor resolves them.
- **R4 reads only the Flux controllers' pod logs.** Loki and Grafana log the
  query text, which contains the patterns, and would match themselves.

Alerts resolve when the matching lines leave the window, not when the fault is
fixed.

## Slack webhook

The URL is in 1Password, item `homelab-critical-slackalerts`, field `address`.
External Secrets copies it to a Secret that Grafana mounts as a file. Grafana
reads it only at startup, so restart the Grafana pod after rotating it.

## Storage and backup

Logs are disposable, so the volume has 2 replicas and is left out of the
Longhorn recurring jobs, both snapshots and S3 backups. Longhorn adds any volume
with no recurring-job label to its `default` group. The PVC carries these labels
so that it has one:

- `recurring-job.longhorn.io/source: enabled` makes Longhorn copy the PVC's
  recurring-job labels to the volume.
- `recurring-job-group.longhorn.io/none: enabled` is the placeholder. No
  RecurringJob uses the group `none`; don't create one that does.

A StatefulSet's volume claim template can't be changed in place. To change the
size, class or labels later, the StatefulSet has to be recreated.

## Replaying a fixture

Use `replay` to test a rule's query against a recorded incident. Shift the
timestamps so that the last line is now; the rules look back 30 minutes. Give
every run its own `run` label, because Loki rejects lines much older than the
newest in the same stream.

Save the fixture as one JSON object per line, `{"ts": <unix seconds>, "line": "..."}`,
oldest first. Then port-forward Loki:

```bash
kubectl -n logging port-forward svc/loki 3100:3100
```

Push the fixture, with the stream labels that the rule selects on:

```bash
jq -s --arg run "$(date +%s)" '
  (now - (map(.ts) | max)) as $shift
  | {streams: [{
      stream: {source: "pods", namespace: "flux-system", app: "kustomize-controller", run: $run},
      values: map([((.ts + $shift) | floor | tostring) + "000000000", .line])
    }]}' fixture.jsonl |
curl -sS -H 'X-Scope-OrgID: replay' -H 'Content-Type: application/json' \
  --data-binary @- http://localhost:3100/loki/api/v1/push
```

Run the rule's query in Grafana → Explore with the `replay` datasource. The
rules themselves only read `cloud`, so a replay never posts to Slack. Redact a
fixture before it goes in this repo.
