# AGENTS.md

Guidance for AI agents (and future humans) working in this repo. Written after the
changedetection.io deployment (PR #164) surfaced how much of this was discoverable in
the repo and the live cluster but not written down anywhere.

## Purpose and scope

This repo is the Flux GitOps state for a k3s cluster: Traefik, Longhorn, cert-manager,
1Password/External Secrets, Prometheus/Grafana, NUT, and the apps running on top of
all that. It has a sibling repo, `dazzathewiz/infrastructure` (Ansible, host/VM-level
config — the docker VM, Pi-holes, etc. that this cluster's apps sometimes need to talk
to). Changes that span both — e.g. a new app that needs a DNS record or a firewall
rule on the host side — should be treated as one piece of work, not committed as if
the other half doesn't exist.

## Read before you build

Model new work on the closest existing app rather than generic Kubernetes patterns.
Three good references:
- `apps/media/tautulli/` — a simple raw-manifest app (PVC + Deployment + Service),
  picked up directly by the top-level `apps` Kustomization.
- `apps/tools/inventory/` — the same raw-manifest shape for an app that brings its
  own database (a colocated Postgres Deployment + PVC) and runs several containers
  in one pod to share an RWO volume. `docs/inventory.md` explains why each choice
  was made; copy the reasoning, not just the YAML.
- `apps/monitoring/grafana/app/` — a per-app Flux `Kustomization` (its own `app.yaml`
  with `postBuild.substitute`), used when an app needs its own variable substitution
  (e.g. a templated PV claim name). Most apps don't need this — default to the
  `tautulli` shape unless there's a concrete reason not to.

## Repo layout

`apps/`, `cluster-config/`, `clusters/`, `docs/`, `global/`,
`infrastructure/`, `orchestration/`. Simple apps live at `apps/<group>/<app>/` and are
picked up by the single top-level `apps` Kustomization
([orchestration/apps.yaml](orchestration/apps.yaml)) — no per-app Flux Kustomization
needed unless you actually need per-app `postBuild.substitute` values.

### The Flux Kustomization chain

```text
cluster-config (wait) → infra-controllers (wait) → infra-configs → apps (wait), cluster-orchestration (wait)
```

`infra-configs` has no `wait`. A Kustomization in the `dependsOn` of any of these,
or in the tree `apps` renders, can hold every app back if it never becomes Ready.

**Anything that can fail on its own goes in a side branch.** That means anything
that needs an outside service to come up, or a CRD from a chart outside the
chain. It gets its own Flux Kustomization in `clusters/home/`, depending on the
end of the chain, with **nothing depending on it**. Reference:
[clusters/home/tailscale.yaml](clusters/home/tailscale.yaml)
(`tailscale-operator` → `tailscale-connector`, both after `infra-configs`). Two
rules follow from it:

- **Side-branch manifests live outside `apps/`.** The Tailscale Connectors are
  in `infrastructure/tailscale-connectors/`, each applied by its own
  Kustomization. Their CRD comes from the Tailscale operator, and an unknown
  kind in the `apps` render fails every app. Don't put one under `apps/`, even
  unlisted: one edit adding it to a `kustomization.yaml` wedges every app.
- **The side branch's Flux Kustomization lives in `clusters/home/`, never in
  `apps/`.** The grafana `app.yaml` shape works only for things that can't fail
  independently. `apps` has `wait: true` and would wait on a child Kustomization
  that depends on something outside the chain.

`docs/tailscale.md` walks through the cold-rebuild order for the Tailscale Kustomizations.
There are two Connectors, `app-zone-route` (`tag:k3s`) and `inf-zone-route`
(`tag:k3s-inf`); never merge their tags, since route approval is scoped per tag.

## No CI

There are no GitHub Actions workflows in this repo. The PR is the only review gate.
Validation is local and manual — see below.

## Deploy and rollback — no manual apply, ever

- There is no staging cluster. `kubectl`/`flux` from a dev machine point at
  production.
- Pre-push validation: `kubectl kustomize apps/<group>` (pure local render, touches
  nothing) and `flux diff kustomization apps --path ./apps` (read-only server-side
  dry run against the live cluster — queries, doesn't apply). **The diff is the
  review gate, not a running pod.** Run the diff on a branch rebased onto current
  `main`; otherwise anything merged since shows up as a spurious revert.
- `clusters/home/` has no `kustomization.yaml` (Flux generates one), so
  `kubectl kustomize` can't build it. Use
  `flux build kustomization flux-system --path ./clusters/home --kustomization-file ./clusters/home/flux-system/gotk-sync.yaml --dry-run`.
  Without `--kustomization-file`, dry-run mode fails.
- Then: push → PR → merge → the `apps` Kustomization polls every 5 minutes
  (`interval: 5m`, `orchestration/apps.yaml`) and picks it up on its own.
- **Who merges:** the repo owner, or the merger App `dtw-pr-merger` (the
  `triage-merge` CronJob, squash, one PR per run) for a PR whose
  `pr-triage/automerge-eligible` status is `success`. See `docs/n8n.md`,
  "Merger".
- **A bad deploy is fixed by `git revert`, never by `kubectl apply -k` or
  `kubectl delete` used as a repair tool.** `prune: true` is set on the `apps`
  Kustomization, so a revert genuinely removes the objects Flux owns. A manual
  apply/delete creates or removes state Flux doesn't know about — the exact drift
  this cluster exists to avoid.
- Revert the commit, not the repo.
- **Two upgrades are the exception: don't `git revert` them.**
  - **A k3s version bump.** These change `spec.version` in the
    system-upgrade-controller Plans and arrive as Renovate PRs held on the
    Dependency Dashboard. Reverting one installs the older k3s binary over an
    etcd datastore the newer apiserver has already written, which is an
    unsupported downgrade.
  - **A Longhorn chart upgrade.** Longhorn can't downgrade either.

  Fix either one forward. If that fails, restore from an etcd snapshot or a
  Longhorn backup. The procedure, the pre-step checks and the watch-it-run
  requirement are in [docs/k3s-upgrade.md](docs/k3s-upgrade.md).
- **Moving objects between Flux Kustomizations is the one approved manual step.**
  For example, graduating an experiment. When a Kustomization is deleted, it
  garbage-collects whatever still carries its owner labels, and that races the
  new owner adopting the same objects. It can delete a namespace, or uninstall a
  release, that the new Kustomization is about to take over. The accepted
  procedure, an approved exception to the `kubectl delete` rule above:
  1. Before merging, `flux suspend kustomization <old>...`. A suspended
     Kustomization skips garbage collection when it's deleted (checked in
     kustomize-controller's finalizer).
  2. Merge. The new Kustomizations adopt the objects. `flux-system` prunes the
     suspended ones without collecting anything.
  3. `kubectl delete` exactly the objects that were in the old inventory but not
     the new one. Nothing owns them now, so this is cleanup, not repair. Name
     them in the PR before merging.

  First used in PR #193 (the `hairpin-probe` Job and Secret). This doesn't extend
  to deleting objects Flux still owns. Those are still fixed by `git revert`.
- **Every commit on a PR branch lands on `main` as-is.** PRs merge with merge
  commits, not squashes, so each commit must build on its own
  (`kubectl kustomize apps`) and its message must describe what it actually
  contains. Tidy the branch before merging, not after. The bot identity can't
  force-push, so rewriting a pushed branch is a step for a human.
- **A build failure in one app fails the whole `apps` Kustomization's reconcile**:
  `kustomize build` renders the entire tree in one shot, so if any single manifest
  fails to build, nothing in that Kustomization gets applied or pruned until it's
  fixed — already-running workloads keep running, but every app under `apps/` stops
  receiving updates. This is standard Flux/kustomize behavior, not something tested
  by deliberately breaking prod; it's the reason the local build check matters.
- `flux` on PATH may be InfluxData's Flux (a homebrew formula name collision, hit
  2026-09-10). The real CLI is `brew install fluxcd/tap/flux`; if that collides,
  download the binary directly and invoke it by full path rather than fighting
  homebrew over the `flux` name.

## PVC reclaim policy: the manifests say `Retain`, the cluster does `Delete`

Every PVC manifest in this repo (`tautulli-config`, `organizr-data`,
`changedetection-data`, etc.) sets `persistentVolumeReclaimPolicy: Retain` directly on
the PVC spec. **This field does nothing.** `persistentVolumeReclaimPolicy` is not part
of `PersistentVolumeClaimSpec` in the Kubernetes API — it's silently accepted and
ignored. Confirmed live on 2026-09-10: every PV backing these PVCs actually has
`reclaimPolicy: Delete`, inherited from the `longhorn-diskencrypt-global` StorageClass
default, regardless of what the PVC manifest says.

Practical consequence: if a `git revert` (or any change) causes Flux to prune a PVC,
the underlying PV and Longhorn volume are deleted immediately — there is no
"Released" PV left over to recover from.

**This is acceptable, not a bug to rush and fix.** For a new app that fails and gets
reverted, the PVC only ever held that app's own fresh data — losing it on revert is
the desired outcome (fix the problem, redeploy clean, don't carry forward a half-baked
volume). For an app removed and cleaned up deliberately, Longhorn's recurring backup
retention already covers it. The reclaim policy written in the manifest doesn't do
anything, but the actual behavior it implies isn't needed for either of those cases.

**"Fresh data" has a shelf life.** That reasoning holds only until the app holds
data someone entered by hand. From that point a revert that prunes the PVC deletes
real records with no Released PV to fall back on, so the rollback path for a
stateful app becomes a Longhorn restore, not a `git revert`. Say so in the app's
`docs/<app>.md` (see `docs/inventory.md`), and fix forward rather than reverting
the whole app once it's in use.

**The genuine caveat is data migration**: if a PVC is ever seeded with pre-existing
data being migrated in (not just freshly generated by the app itself), a revert before
that data is captured by a Longhorn backup cycle would delete it with no recovery
path. Take an explicit Longhorn snapshot/backup before a migration, or otherwise treat
that PVC as unsafe to revert-away-from until a backup exists — don't rely on the
manifest's `Retain` line, since it isn't doing anything. Don't copy
`persistentVolumeReclaimPolicy: Retain` into a new PVC assuming it protects anything;
it's cargo-culted from the existing apps.

## This repo is public

- A `git revert` does not remove anything from GitHub history — redaction has to be
  right *before* the first push, not fixed after.
- Redact **external** resources: personal names, third-party retailer/product names
  and URLs, and any resolved value of a SOPS-encrypted var.
- Internal `10.10.x` addressing is knowingly left public — that's a deliberate
  decision made for this repo, not an oversight to "fix."
- Grep the branch diff for the above before every push, not just once at the end.

## Exposure — HTTP apps share Traefik's two zone IPs

- Traefik serves two zones, each on its own address: `.inf` on `websecure`
  (`LB_TRAEFIK`) and `.app` on `appsecure` (`LB_TRAEFIK_APP`). Confirmed live:
  `grafana.inf`, `influxdb.inf`, `longhorn.inf`, `nginx.inf`, and `portainer.inf`
  all resolve to the same address — Traefik's, not each app's own.
- **Default to `.inf`.** Use `.app` only for an app that must be reachable by a
  client deliberately confined to that address — see
  [docs/app-zone.md](docs/app-zone.md) for why the zone exists, how an app joins
  it, and its silent failure modes.
- Every HTTP UI is a Traefik **`IngressRoute` CRD** (`traefik.io/v1alpha1`, not
  `networking.k8s.io/Ingress`, not Gateway API), host
  `<app>.inf.${PERSONAL_DOMAIN}`, entrypoint `websecure`, TLS from the wildcard
  secret `inf-personal-domain-tls` (or the `.app` equivalents: `appsecure`,
  `app-personal-domain-tls`), plus a per-namespace `default-headers`
  Middleware. Define that Middleware once per namespace, not inside one app's
  directory (e.g. `apps/tools/middleware.yaml`), so removing an app can't take
  it away from the others.
- **Always name the entrypoint.** A route with no `entryPoints` joins every
  entrypoint, `appsecure` included, and answers on the `.app` address.
- **A new web app needs a ClusterIP Service only.** Don't allocate a new `LB_<NS>`
  var or a MetalLB Service for it — that pattern is reserved for non-HTTP / raw-TCP
  services (e.g. InfluxDB v1, MQTT), which do get their own dedicated LB IP because
  there's no Traefik layer in front of them.
- The wildcard TLS secret must be reflected into the app's namespace before its
  IngressRoute will get real TLS — see
  [infrastructure/configs/certificates/inf-personal-domain.yaml](infrastructure/configs/certificates/inf-personal-domain.yaml)'s
  (or `app-personal-domain.yaml`'s, for `.app`)
  `reflection-allowed-namespaces` annotation. Skipping this is a **silent** failure:
  Traefik falls back to its own default cert rather than erroring loudly, and the
  page still loads — check with `kubectl -n <ns> get secret inf-personal-domain-tls`
  (or `app-personal-domain-tls`) and/or an `openssl s_client` check of the actual served cert's issuer, not just
  "does the page load."

## DNS is manual, on both Pi-holes

- Traefik cannot route until DNS delivers the packet to it. Every new `*.inf`
  hostname needs its own Pi-hole A record pointing at Traefik's IP; every new
  `*.app` hostname points at the `.app` address instead. Take the value from
  `LB_TRAEFIK` / `LB_TRAEFIK_APP` in `cluster-config/cluster-config.yaml`, not
  from a PR description or doc that may have gone stale.
- **No wildcard** covers `*.inf.${PERSONAL_DOMAIN}` — `influxdbv1.inf` points at a
  different, dedicated IP, so a `*.inf` wildcard would be wrong. This was considered
  and rejected 2026-09-10; don't re-propose it without a new reason.
- Local DNS records don't replicate between the two Pi-holes automatically. Add the
  record on **both** and verify both — a missing secondary record is invisible until
  the primary Pi-hole is down.

## Storage and backup

- StorageClass in use: `longhorn-diskencrypt-global` (encrypted, cluster default),
  `ReadWriteOnce`.
- Use `strategy: Recreate` with an RWO PVC — `RollingUpdate` deadlocks trying to
  mount the same volume from two pods at once.
- See the reclaim-policy warning above before assuming `Retain` in a PVC manifest
  means anything.
- **Longhorn recurring jobs need no per-volume label.** The RecurringJobs
  ([infrastructure/configs/longhorn.yaml](infrastructure/configs/longhorn.yaml))
  target `groups: [default]`, and the implicit `default` group covers any volume
  that doesn't explicitly opt out. A new PVC is backed up automatically — don't
  invent a labelling scheme. Given the reclaim-policy gap above, these backups are
  the actual safety net against data loss, not the PVC spec.
- **Every node needs a multipath blacklist, and it isn't in Git.** Longhorn
  attaches volumes as iSCSI `sd*` disks. Without a blacklist in
  `/etc/multipath.conf`, `multipathd` claims them, and a pod stuck in
  `ContainerCreating` with a `luksOpen` "in use" error is the symptom. It's set
  by hand on each node today. A missing blacklist shows up only when a volume
  first attaches to that node, for example during the cordon-and-reschedule
  check under Verification. Diagnosis and fix:
  [docs/k3s-upgrade.md](docs/k3s-upgrade.md), "Recovering a stuck volume".

## Secrets

- App secrets: **1Password + External Secrets Operator**
  (`ClusterSecretStore onepassword-k3s`).
- **No ExternalSecret under `infrastructure/controllers/`.** `infra-configs`
  creates the store and depends on `infra-controllers`, which has `wait: true`.
  A controller that needs an ExternalSecret would wait on a credential that only
  arrives after it is healthy, which deadlocks a rebuild from an empty cluster. A
  controller that needs a credential goes in a side branch after `infra-configs`
  (see the Flux Kustomization chain above). Example: `infrastructure/tailscale/`.
- **SOPS is only for the `cluster-config/` and `global/` var files.** Editing those
  needs the age key and has cluster-wide blast radius — every Kustomization that
  reads them via `postBuild.substituteFrom`.
- **Only add a `HOST_*`/`*_IP` SOPS var when a manifest actually consumes it.** Flux
  doesn't substitute vars into markdown, so a `${VAR}` placeholder in `docs/` is a
  dead reference and the SOPS edit buys nothing — describe the host in prose instead.
- Never commit a resolved SOPS value. Manifests and docs use `${VAR}` template
  syntax only; resolved values belong in throwaway shell commands, never a file.
- **A substituted secret var goes in a `Secret`, never a ConfigMap.** Flux writes the
  resolved value into whatever object holds the `${VAR}`. The read-only `view`
  identities (e.g. `claude-mcp-view`) can read ConfigMaps and ExternalSecret specs
  but not Secrets (confirmed with `kubectl auth can-i`, 2026-09-27). So a `global-secrets`/`cluster-secrets`
  value an app needs goes in a small plain `Secret` with
  `stringData: {KEY: "${VAR}"}`, consumed by `envFrom`, not a line in the app's env
  ConfigMap or an ExternalSecret `template`. See
  `apps/tools/inventory/secret-admin-email.yaml`.
- **basicAuth pattern** (used for longhorn/traefik/changedetection dashboards): the
  ExternalSecret copies a pre-hashed `users` field **verbatim** from 1Password
  (generate it with `htpasswd -nB <username>`). Don't template the hash with a
  `htpasswd(...)` sprig function in the ExternalSecret — bcrypt salts randomly on
  every evaluation, so templating rewrites the Secret on every refresh interval for
  a credential that never actually changes.

## Image tags

- Use a **readable semver tag** (e.g. `grafana/grafana:13.2.1`). Never `:latest` for
  a new app.
- **Pin to the most specific version the image publishes**, not a floating major or
  minor: `postgres:17.11-alpine`, not `postgres:17-alpine`; `caddy:2.10.2-alpine`,
  not `caddy:2.10-alpine`. A floating tag changes whenever a node re-pulls, and
  leaves Renovate nothing to bump.
- **A major bump that needs a migration gets a Renovate `packageRules` entry**, not
  just a comment. `renovate.json` holds Postgres majors for Dependency Dashboard
  approval because the data directory needs a dump and restore. Add a rule
  alongside it for any other image with the same property.
- Digest pinning (`image@sha256:...`) is **not** the repo convention —
  `linuxserver/tautulli` is the one outlier, pinned by digest only because Renovate
  couldn't detect a version scheme for that image. Don't generalize from it.
- Renovate needs no per-image annotation for a standard tag — its generic
  `kubernetes` manager autodetects `image:` fields in any `*.yaml` under scope.
- **Pin every HelmRelease to an exact chart version** (`version: 1.2.3`, never a
  range like `1.*` or `>=1.0.0`). A range upgrades the chart on its own the next
  time the repository index changes, with no PR and no review. The `flux`
  manager's `managerFilePatterns` in `renovate.json` cover `infrastructure/`,
  `apps/` and `clusters/home/helm-repositories/`, so a pinned chart in any of
  them gets Renovate PRs. Its HelmRepository must be in one of those paths too.
  The default pattern (`/cluster/.+\.ya?ml$/`) matched none of them. Chart
  majors wait on the Dependency Dashboard, and Traefik is held below 24 (v3)
  until its migration. Check what Renovate actually extracts with a local
  `renovate --platform=local --dry-run=extract` (needs Node 24; the report is
  written even when it warns about the Node version).

## Documentation

- `docs/<app>.md` describes mechanism, generically, given this repo is public —
  see `docs/changedetection.md` for the shape: what's declarative vs. not, access/
  auth, storage/backup, notification wiring, DNS, all without naming third-party
  specifics that belong to the deployment rather than the pattern.
- Anything that can't be public, and anything that isn't in Git at all (Pi-hole DNS
  records, UniFi firewall rules, app state held only in a datastore), gets a note in
  `docs/` that a private record exists — not what's in it.
- **Name the IaC gaps rather than hiding them.** If something can't be declarative,
  write down that it isn't, and what actually protects it instead (a backup job, a
  manual DNS entry, whatever it is).
- **Describe the hosting environment by role, not by name.** The manifests here
  don't name a node, and the repo should outlive today's hosts. This applies to
  docs, AGENTS.md, commit messages and PR bodies. Write "a worker", "a
  control-plane node", "every node" or "the hypervisor", not node hostnames, VM
  IDs or hypervisor names. That holds for runbooks, rules and follow-ups, and
  for a dated account of an incident too: "one worker had no blacklist" carries
  the lesson, and a hostname only ages. A fact that does depend on one node,
  such as hardware passed through to it, is stated as the property ("the node
  with the passthrough device"), so it stays true after a rebuild.

## Verification

- Run the checks and report real output — "should work" is not verification.
- Be explicit about verified vs. assumed vs. handed off to a human.
- For anything with a PVC, the non-disruptive proof is expected, not optional:
  cordon the pod's node, delete the pod, confirm it reschedules elsewhere and the
  volume detaches/reattaches with data intact (check the Longhorn volume's node and
  robustness, not just that the pod came back), then uncordon.
