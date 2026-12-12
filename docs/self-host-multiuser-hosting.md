# Hosting several people on one deployment

`RAKAZO_MULTIUSER_HOSTING=true` is an opt-in, fail-closed profile for a deployment that serves
more than one person. It validates configuration before the API and worker start. It does **not**
create namespaces, Pods, roles, network policies, TLS certificates, backups or quotas; use the
[Kubernetes guide](./self-host-kubernetes.md) for the cluster itself.

## Required configuration

```env
RAKAZO_MULTIUSER_HOSTING=true
COMPUTER_DEFAULT_MODE=dedicated
SANDBOX_PROVIDER=kubernetes
COMPUTER_SETTINGS_ENABLED=false
USER_DEVICES_ENABLED=false
SIGNUPS_ENABLED=false
MESSAGING_OPEN_SIGNUP=false
OIDC_ALLOW_SIGNUP_BYPASS=false
WEB_ORIGIN=https://app.example.com
BETTER_AUTH_URL=https://app.example.com
```

`KUBERNETES_SANDBOX_NAMESPACE`, the computer image and cluster setup stay in the
[Kubernetes guide](./self-host-kubernetes.md). The profile refuses:

- `COMPUTER_DEFAULT_MODE` other than `dedicated`, and explicit Team computer requests.
- Any `SANDBOX_PROVIDER` other than `kubernetes`, including `none`, `fake`, `desktop`,
  `local-vm`, `docker`, remote providers, unknown names, and a provider that falls back to `none`.
- `COMPUTER_SETTINGS_ENABLED=true`, `USER_DEVICES_ENABLED` unset or true, and
  `SANDBOX_HOST_URL`/`SANDBOX_HOST_TOKEN`.
- Open, unset or messaging signup, OIDC signup bypass, and `RAKAZO_DESKTOP_STACK_TOKEN`.
- Non-HTTPS `WEB_ORIGIN` or `BETTER_AUTH_URL`.

Set the same computer variables on the API and worker.

## Moving an existing machine

The laptop appliance is a single-user, trusted-network install with open signup and host-run
computers. Do not enable this profile there and assume it isolates existing teammates. Back up
first, stand up a new Kubernetes deployment, then move whole Spaces with the supported transfer
flow. Export/import is lossy: credentials, routines and files over 8 MiB are not preserved
([backups](./self-host-backups.md)).

Existing Team computers and stored computer settings are not converted by this flag. The API and
worker refuse to boot, attach, execute or replace a stored computer that is Team, non-Kubernetes,
account-connected or carries a legacy provider reference, so those machines stay unusable until
they are migrated to dedicated Kubernetes computers. This profile does not delete or migrate them.

## What is still shared

The profile is a configuration guard, not a hypervisor. All tenants still share PostgreSQL, the
secret store, session domain, backups, logs, the API/worker processes, and the operator's
Kubernetes credentials. Application authorization bugs, a compromised computer Pod, a compromised
provider account, or a cluster administrator can cross the boundary. There are no built-in
per-user CPU, memory or disk quotas beyond the Kubernetes limits you set. Treat backups, logs and
model providers as containing every tenant's content.
