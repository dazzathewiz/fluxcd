This issue lists Renovate updates and detected dependencies. Read the [Dependency Dashboard](https://docs.renovatebot.com/key-concepts/dashboard/) docs to learn more.<br>[View this repository on the Mend.io Web Portal](https://developer.mend.io/github/owner/repo).

## Pending Approval

The following branches are pending approval. To create them, click on a checkbox below.

 - [ ] <!-- approve-branch=renovate/k3s-io-k3s-1.x -->chore(deps): update dependency k3s-io/k3s to v1.35.12+k3s1
 - [ ] <!-- approve-branch=renovate/k3s-io-k3s-1.36.x -->chore(deps): update dependency k3s-io/k3s to v1.36.8+k3s1
 - [ ] <!-- approve-branch=renovate/k3s-io-k3s-1.37.x -->chore(deps): update dependency k3s-io/k3s to v1.37.4+k3s1
 - [ ] <!-- approve-branch=renovate/external-secrets-3.x -->chore(deps): update helm release external-secrets to v3
 - [ ] <!-- approve-branch=renovate/nico640-docker-unms-3.x -->chore(deps): update nico640/docker-unms docker tag to v3
 - [ ] <!-- approve-branch=renovate/postgres-19.x -->chore(deps): update postgres docker tag to v19
 - [ ] <!-- approve-all-pending-prs -->🔐 **Create all pending approval PRs at once** 🔐

## Awaiting Schedule

The following updates are awaiting their schedule. To get an update now, click on a checkbox below.

 - [ ] <!-- unschedule-branch=renovate/n8nio-n8n-2.x -->chore(deps): update n8nio/n8n docker tag to v2.50.19

## PR Closed (Blocked)

The following updates are blocked by an existing closed PR. To recreate the PR, click on a checkbox below.

 - [ ] <!-- recreate-branch=renovate/alert-1.x -->[chore(deps): update dependency alert to notification.toolkit.fluxcd.io/v1](../pull/272)
 - [ ] <!-- recreate-branch=renovate/provider-1.x -->[chore(deps): update dependency provider to notification.toolkit.fluxcd.io/v1](../pull/274)
 - [ ] <!-- recreate-branch=renovate/n8nio-n8n-3.x -->[chore(deps): update n8nio/n8n docker tag to v3](../pull/267)

## Detected Dependencies

<details><summary>flux (15)</summary>
<blockquote>

<details><summary>apps/databases/influxdb/app/influx-v1-helmrelease.yaml (1)</summary>

 - `influxdb 4.12.5`

</details>

<details><summary>apps/databases/influxdb/app/influx-v2-helmrelease.yaml (1)</summary>

 - `influxdb2 2.1.2`

</details>

<details><summary>apps/infrastructure/portainer/app/helmrelease-portainer.yaml (1)</summary>

 - `portainer 245.6.0`

</details>

<details><summary>clusters/home/flux-system/gotk-components.yaml (1)</summary>

 - `fluxcd/flux2 v2.9.6`

</details>

<details><summary>infrastructure/configs/intel.yaml (2)</summary>

 - `intel-device-plugins-gpu 0.37.3`
 - `intel-device-plugins-operator 0.37.3`

</details>

<details><summary>infrastructure/configs/rancher.yaml (1)</summary>

 - `rancher 2.16.0`

</details>

<details><summary>infrastructure/configs/reloader-helmrelease.yaml (1)</summary>

 - `reloader 2.2.21`

</details>

<details><summary>infrastructure/controllers/1password-connect.yaml (1)</summary>

 - `connect 2.4.4`

</details>

<details><summary>infrastructure/controllers/cert-manager.yaml (1)</summary>

 - `cert-manager v1.22.0`

</details>

<details><summary>infrastructure/controllers/emberstack.yaml (1)</summary>

 - `reflector 10.0.81`

</details>

<details><summary>infrastructure/controllers/external-secrets.yaml (1)</summary>

 - `external-secrets 2.15.0` → [Updates: `3.0.0`]

</details>

<details><summary>infrastructure/controllers/longhorn.yaml (1)</summary>

 - `longhorn 1.13.1`

</details>

<details><summary>infrastructure/controllers/node-feature-discovery.yaml (1)</summary>

 - `node-feature-discovery 0.20.1`

</details>

<details><summary>infrastructure/controllers/traefik.yaml (1)</summary>

 - `traefik 23.2.0`

</details>

<details><summary>infrastructure/tailscale/helmrelease.yaml (1)</summary>

 - `tailscale-operator 1.106.6`

</details>

</blockquote>
</details>

<details><summary>kubernetes (69)</summary>
<blockquote>

<details><summary>apps/databases/influxdb/app.yaml (1)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>apps/databases/influxdb/app/influx-v1-helmrelease.yaml (1)</summary>

 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>apps/databases/influxdb/app/influx-v2-helmrelease.yaml (1)</summary>

 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>apps/databases/influxdb/app/influxdb-user-secret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/databases/influxdb/app/influxdb-v2-user-secret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/home-automation/mosquitto/deployment.yaml (2)</summary>

 - `eclipse-mosquitto 2`
 - `Deployment apps/v1`

</details>

<details><summary>apps/home-automation/mosquitto/externalsecret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/home-automation/nut-influxdb-exporter/deployment.yaml (5)</summary>

 - `Deployment apps/v1`
 - `Deployment apps/v1`
 - `Deployment apps/v1`
 - `Deployment apps/v1`
 - `Deployment apps/v1`

</details>

<details><summary>apps/home-automation/nut-influxdb-exporter/externalsecret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/home-automation/solar-iot/configSecret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/home-automation/solar-iot/deployment.yaml (1)</summary>

 - `Deployment apps/v1`

</details>

<details><summary>apps/infrastructure/portainer/app.yaml (1)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>apps/infrastructure/portainer/app/helmrelease-portainer.yaml (1)</summary>

 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>apps/infrastructure/ubiquiti-uisp/deployment.yaml (2)</summary>

 - `nico640/docker-unms 2.4.220` → [Updates: `3.1.73`]
 - `Deployment apps/v1`

</details>

<details><summary>apps/infrastructure/unifi-controller/deployment.yaml (1)</summary>

 - `Deployment apps/v1`

</details>

<details><summary>apps/media/tautulli/deployment.yaml (2)</summary>

 - `linuxserver/tautulli sha256:c8a800191a2d221642d436673f3bf3d08d39797dc71414e728499f8482cb3ef7`
 - `Deployment apps/v1`

</details>

<details><summary>apps/monitoring/grafana/app.yaml (1)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>apps/monitoring/grafana/app/deployment.yaml (2)</summary>

 - `grafana/grafana 13.4.1`
 - `Deployment apps/v1`

</details>

<details><summary>apps/monitoring/grafana/app/externalsecret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/nginx.yaml (1)</summary>

 - `Deployment apps/v1`

</details>

<details><summary>apps/tools/changedetection/deployment.yaml (2)</summary>

 - `dgtlmoon/changedetection.io 0.71.5`
 - `Deployment apps/v1`

</details>

<details><summary>apps/tools/changedetection/externalsecret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/tools/db-backup/cronjob.yaml (2)</summary>

 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `CronJob batch/v1`

</details>

<details><summary>apps/tools/db-backup/externalsecret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/tools/db-backup/networkpolicy.yaml (3)</summary>

 - `NetworkPolicy networking.k8s.io/v1`
 - `NetworkPolicy networking.k8s.io/v1`
 - `NetworkPolicy networking.k8s.io/v1`

</details>

<details><summary>apps/tools/db-backup/restore-test.yaml (2)</summary>

 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `CronJob batch/v1`

</details>

<details><summary>apps/tools/db-backup/volume-restore-test.yaml (2)</summary>

 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `CronJob batch/v1`

</details>

<details><summary>apps/tools/inventory/deployment.yaml (7)</summary>

 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `inventree/inventree 1.8.0`
 - `inventree/inventree 1.8.0`
 - `inventree/inventree 1.8.0`
 - `inventree/inventree 1.8.0`
 - `caddy 2.11.9-alpine`
 - `Deployment apps/v1`

</details>

<details><summary>apps/tools/inventory/externalsecret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/tools/inventory/postgres.yaml (2)</summary>

 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `Deployment apps/v1`

</details>

<details><summary>apps/tools/n8n/deployment.yaml (4)</summary>

 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `n8nio/n8n 2.50.16` → [Updates: `2.50.19`, `3.8.1`]
 - `n8nio/n8n 2.50.16` → [Updates: `2.50.19`, `3.8.1`]
 - `Deployment apps/v1`

</details>

<details><summary>apps/tools/n8n/externalsecret.yaml (3)</summary>

 - `ExternalSecret external-secrets.io/v1`
 - `ExternalSecret external-secrets.io/v1`
 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>apps/tools/n8n/networkpolicy.yaml (4)</summary>

 - `NetworkPolicy networking.k8s.io/v1`
 - `NetworkPolicy networking.k8s.io/v1`
 - `NetworkPolicy networking.k8s.io/v1`
 - `NetworkPolicy networking.k8s.io/v1`

</details>

<details><summary>apps/tools/n8n/postgres.yaml (2)</summary>

 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `Deployment apps/v1`

</details>

<details><summary>apps/tools/n8n/rbac.yaml (1)</summary>

 - `ClusterRoleBinding rbac.authorization.k8s.io/v1`

</details>

<details><summary>apps/tools/n8n/triage-merge.yaml (4)</summary>

 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `node 26.15.1-alpine3.24`
 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `CronJob batch/v1`

</details>

<details><summary>apps/tools/n8n/triage-render.yaml (4)</summary>

 - `alpine/helm 4.3.3`
 - `mikefarah/yq 4.55.1`
 - `postgres 17.12-alpine` → [Updates: `19.0-alpine`]
 - `CronJob batch/v1`

</details>

<details><summary>apps/tools/system-upgrade-controller/app.yaml (2)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`
 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>apps/web/organizr/deployment.yaml (1)</summary>

 - `Deployment apps/v1`

</details>

<details><summary>clusters/home/config-vars.yaml (1)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>clusters/home/flux-system/gotk-sync.yaml (2)</summary>

 - `GitRepository source.toolkit.fluxcd.io/v1`
 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>clusters/home/helm-repositories/influxdata-charts.yaml (1)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`

</details>

<details><summary>clusters/home/helm-repositories/portainer-charts.yaml (1)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`

</details>

<details><summary>clusters/home/helm-repositories/skater-charts.yaml (1)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`

</details>

<details><summary>clusters/home/infrastructure.yml (2)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`
 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>clusters/home/orchestration.yaml (1)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>clusters/home/tailscale.yaml (3)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`
 - `Kustomization kustomize.toolkit.fluxcd.io/v1`
 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

<details><summary>infrastructure/configs/cert-manager.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>infrastructure/configs/claude-mcp-view.yaml (3)</summary>

 - `ClusterRoleBinding rbac.authorization.k8s.io/v1`
 - `ClusterRole rbac.authorization.k8s.io/v1`
 - `ClusterRoleBinding rbac.authorization.k8s.io/v1`

</details>

<details><summary>infrastructure/configs/intel.yaml (2)</summary>

 - `HelmRelease helm.toolkit.fluxcd.io/v2`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/configs/longhorn.yaml (4)</summary>

 - `ExternalSecret external-secrets.io/v1`
 - `ExternalSecret external-secrets.io/v1`
 - `ExternalSecret external-secrets.io/v1`
 - `StorageClass storage.k8s.io/v1`

</details>

<details><summary>infrastructure/configs/notify-slack.yaml (3)</summary>

 - `ExternalSecret external-secrets.io/v1`
 - `Provider notification.toolkit.fluxcd.io/v1beta3` → [Updates: `notification.toolkit.fluxcd.io/v1`]
 - `Alert notification.toolkit.fluxcd.io/v1beta3` → [Updates: `notification.toolkit.fluxcd.io/v1`]

</details>

<details><summary>infrastructure/configs/op-secretstore.yaml (1)</summary>

 - `ClusterSecretStore external-secrets.io/v1`

</details>

<details><summary>infrastructure/configs/rancher.yaml (1)</summary>

 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/configs/reloader-helmrelease.yaml (1)</summary>

 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/configs/traefik.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>infrastructure/controllers/1password-connect.yaml (2)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/controllers/cert-manager.yaml (2)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/controllers/emberstack.yaml (2)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/controllers/external-secrets.yaml (2)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/controllers/intel.yaml (1)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`

</details>

<details><summary>infrastructure/controllers/longhorn.yaml (2)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/controllers/node-feature-discovery.yaml (2)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/controllers/portainer-agent-k8s-lb.yaml (3)</summary>

 - `portainer/agent 2.45.6`
 - `ClusterRoleBinding rbac.authorization.k8s.io/v1`
 - `Deployment apps/v1`

</details>

<details><summary>infrastructure/controllers/rancher.yaml (1)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`

</details>

<details><summary>infrastructure/controllers/traefik.yaml (2)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>infrastructure/tailscale/externalsecret.yaml (1)</summary>

 - `ExternalSecret external-secrets.io/v1`

</details>

<details><summary>infrastructure/tailscale/helmrelease.yaml (2)</summary>

 - `HelmRepository source.toolkit.fluxcd.io/v1`
 - `HelmRelease helm.toolkit.fluxcd.io/v2`

</details>

<details><summary>orchestration/apps.yaml (1)</summary>

 - `Kustomization kustomize.toolkit.fluxcd.io/v1`

</details>

</blockquote>
</details>

<details><summary>kustomize (1)</summary>
<blockquote>

<details><summary>apps/tools/system-upgrade-controller/app/kustomization.yaml (2)</summary>

 - `rancher/system-upgrade-controller v0.21.1`
 - `rancher/system-upgrade-controller v0.21.1`

</details>

</blockquote>
</details>

<details><summary>regex (3)</summary>
<blockquote>

<details><summary>apps/tools/system-upgrade-controller/app/kustomization.yaml (1)</summary>

 - `rancher/system-upgrade-controller v0.21.1`

</details>

<details><summary>apps/tools/system-upgrade-controller/plans/agent.yaml (1)</summary>

 - `k3s-io/k3s v1.35.11+k3s1` → [Updates: `v1.35.12+k3s1`, `v1.36.8+k3s1`, `v1.37.4+k3s1`]

</details>

<details><summary>apps/tools/system-upgrade-controller/plans/server.yaml (1)</summary>

 - `k3s-io/k3s v1.35.11+k3s1` → [Updates: `v1.35.12+k3s1`, `v1.36.8+k3s1`, `v1.37.4+k3s1`]

</details>

</blockquote>
</details>

---

- [ ] <!-- manual job -->Check this box to trigger a request for Renovate to run again on this repository
> [!IMPORTANT]
Mend-hosted Renovate will be moving to a proxy for Maven Central in early 2027.
>
>Learn more [about why we're making the change, and the dates we're currently targeting in the announcement thread](https://redirect.github.com/renovatebot/renovate/discussions/48599).
<hr>
