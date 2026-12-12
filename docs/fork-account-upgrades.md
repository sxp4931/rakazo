# Fork account upgrades: upstream merge regression guide

This fork adds account email changes, a single stable admin id, registration invitations, bot
profile history, admin credit caps, a fail-closed multiuser profile, and bot-template search. When
merging upstream, re-test these touchpoints; a conflict-free merge can still silently drop a fork
feature. This guide does not cover deployment.

## Merge-sensitive touchpoints

| Area                     | Primary files                                                                                                                                                                                                               | Re-test                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Account email change     | `packages/contracts/src/account/email-change.ts`, `apps/api/src/auth/account-email.ts`, `packages/auth/src/email.tsx`, `apps/web/src/components/settings/EmailChangeSettings.tsx`, `apps/web/src/lib/auth/account-email.ts` | Capability, password reauth, code delivery/expiry/replay, collision, allowlist, admin block, session revocation |
| Admin identity           | `apps/api/src/auth/admins.ts`, `apps/api/src/env.ts`, `apps/api/src/routes/shared.ts`, `packages/contracts/src/account/me.ts`                                                                                               | Stable id wins over email list; unverified/missing id leaves no admin; template sharing flag follows            |
| Registration invitations | `apps/api/src/auth/registration-invitations.ts`, `apps/web/src/pages/auth/RegisterInvite.tsx`, `apps/web/src/pages/auth/RegistrationInvitationsSection.tsx`                                                                 | Closed signup, admin-only issue/revoke, emailed code, expiry, replay, reserved admin addresses, no role grant   |
| Bot profile history      | `packages/db/src/bots/bot-config-history.ts`, `packages/db/src/bots/bot-update.ts`, `apps/api/src/routes/bots.ts`, `apps/web/src/pages/shell/bots/config-history.tsx`                                                       | Snapshot fields, 20-version cap, conflict restore, authorization, no secrets/permissions/chat state             |
| Hosted credit cap        | `apps/api/src/routes/model-credit-cap.ts`, `packages/contracts/src/billing/model-credit-cap-rpc.ts`, `apps/web/src/pages/auth/AdminModelCreditCapPage.tsx`                                                                  | Admin-only read/set/clear, account lookup, hosted-credit scope, payment separation                              |
| Multiuser hosting        | `packages/core/src/account/multiuser-hosting.ts`, `apps/api/src/env.ts`, `apps/worker/src/index.ts`, `packages/adapters/src/computers/bot-computer-switch.ts`                                                               | Refusal matrix at API and worker boot; Team mode refused per request                                            |
| Bot-template marketplace | `packages/core/src/bots/bot-template-search.ts`, `apps/web/src/components/bot-templates/bot-templates-dialog.tsx`, `apps/mobile/app/(settings)/bot-templates.tsx`, `apps/api/src/bots/bot-templates.ts`                     | Search/highlights, approved-only listing, independent installs, paused routines, no remote assets               |

## Admin id migration and invitations

`RAKAZO_ADMIN_USER_ID` is the stable account id; when set it is authoritative and
`RAKAZO_ADMIN_EMAILS` is ignored for authorization and admin notices. The account must have a
verified email. If the id matches no account or is unverified, the server has no admin by design.
Do not add the address to the legacy list to work around this.

Migrate an existing deployment in this order:

1. Read the intended account's id from a read-only database snapshot.
2. Set `RAKAZO_ADMIN_USER_ID` in the API and worker environment and restart both.
3. Sign in as that account and confirm `/admin` actions work.
4. Remove `RAKAZO_ADMIN_EMAILS` only after confirmation. A stale released mailbox in that list is a
   takeover risk.

An email change keeps the same user id, so set the stable id before the admin changes address.
After the change, remove the old address from the legacy admin list, signup allowlist, access
grants, and pending invitations. Admin notices follow the new verified address automatically.

Registration invitations exist only for closed signup (`SIGNUPS_ENABLED=false`). An admin issues
one from `/admin`; the server mails a random code to the invited address. The invited person
opens `/register-invite`, enters email, name, password, and code. The code is single-use, expires
after 24 hours, is stored hashed, and is replaced when the same address is invited again. Issue and
redeem both refuse reserved admin addresses, messaging-only addresses, and allowlist violations.
Redemption creates a verified account through `bootstrapUserSpace`; it never grants admin. There is
no generic invite link and no first-account attestation. Invitations require configured email
delivery.

## Bot profile history and additive migration

The migration `packages/db/prisma/migrations/20270131000000_bot_config_history/migration.sql` adds:

```sql
ALTER TABLE "bots" ADD COLUMN "configHistory" JSONB NOT NULL DEFAULT '[]';
```

It is additive: the previous release ignores the column, so it can run alongside during a deploy.
No backfill is needed; versions start with the first new save. The snapshot holds only `name`,
`description`, `notifyOnFinish`, and `autoSpeak`; it never holds credentials, tools, permissions,
sandbox settings, conversation visibility, or model routing. History is capped at 20 versions and
is omitted from roster reads. Restore requires the client's `expectedConfigRevision` (SHA-256 of the
current safe profile) and returns a conflict, not a server error, when the settings changed. Chat
tool updates record a version too.

## Hosted credits

The admin credit cap is an operator ceiling on recorded hosted model-credit spend for one account.
It is not a payment, invoice, subscription, or provider-key limit. It reads and writes the existing
per-user `modelCreditCapMicros` value: `null` means no cap, `0` means zero spend, and the maximum is
$10,000. The database enforces the cap against attributed credit deltas with a billable call id;
legacy baselines cannot be assigned. The `/admin/credits` UI is admin-only and looks up an exact
email first, then a single case-insensitive match. Keep payments and credits visually and
conceptually separate.

## Fail-closed isolation is not pod provisioning

`RAKAZO_MULTIUSER_HOSTING=true` is an opt-in configuration guard, not a scheduler. It refuses
unsafe settings before the API and worker start:

- `COMPUTER_DEFAULT_MODE=dedicated`; explicit Team computer requests are refused per request.
- `SANDBOX_PROVIDER=kubernetes`, with no fallback to `none` or another provider.
- `COMPUTER_SETTINGS_ENABLED=false`, `USER_DEVICES_ENABLED=false`, and no host sandbox URL/token.
- Closed signup, no messaging open signup, no OIDC signup bypass, and no desktop stack token.
- HTTPS `WEB_ORIGIN` and `BETTER_AUTH_URL`.

Only Kubernetes is admitted by the profile today; Docker and remote providers are not. The flag
does **not** create namespaces, Pods, roles, network policies, TLS certificates, backups, or
quotas. Use `docs/self-host-kubernetes.md` for the cluster. Existing Team computers and stored
computer settings are not converted; back up, stand up a new deployment, and move Spaces with the
supported transfer flow. Tenants still share PostgreSQL, the secret store, session domain, backups,
logs, processes, and the operator's cluster credentials. There are no per-user CPU, memory, or disk
quotas beyond the Kubernetes limits you set. Authorization bugs, a compromised Pod, a provider
account, or a cluster administrator can cross the boundary.

## Email requirements and marketplace

Email change, registration invitations, and admin notices need a transactional email provider
(Resend API or SMTP with TLS). Without one, the account email row is read-only and requests return
`MAIL_NOT_CONFIGURED`; invitations return a delivery-unavailable error. The development emulator is
loopback-only and disabled in production. Email change also requires a password credential;
SSO/directory-managed accounts are refused with guidance. Changing away from an email-keyed admin
address, or into the legacy admin list, is blocked until the stable id is set. A nonempty signup
allowlist still applies to the new address.

The bot-template marketplace is server-only and requires a signed-in account. It lists only
admin-approved shared templates and keeps the existing admin review. Search runs locally over
name, summary, description, instructions, skills, and routines, returning plain-text snippets and
React-escaped highlights; queries never become markup, regular expressions, or remote image URLs.
Installing creates an independent copy with paused routines and no connections, so later edits to
the source listing or approval of a new version do not rewrite bots already created. If no admin is
configured, template sharing is unavailable and the UI hides it.

Other surfaces degrade safely: mobile shows the account email as read-only with web guidance and
supports template search, but admin invitation and credit screens remain web-only.

## Commands to run

Run the focused suites before the broader gates. From the repository root:

```sh
pnpm exec vitest run \
  apps/api/src/auth/admins.test.ts \
  apps/api/src/auth/account-email.test.ts \
  apps/api/src/auth/registration-invitations.test.ts \
  apps/api/src/env-multiuser-hosting.test.ts \
  apps/api/src/routes/model-credit-cap.test.ts \
  packages/core/src/account/multiuser-hosting.test.ts \
  packages/core/src/bots/bot-template-search.test.ts \
  packages/db/src/bots/bot-config-history.test.ts \
  packages/auth/src/email.test.ts
```

(9 files, 112 tests passed. When `pnpm` is unavailable, `./node_modules/.bin/vitest run` accepts
the same paths.)

```sh
pnpm exec vitest run \
  apps/web/src/components/settings/EmailChangeSettings.test.tsx \
  apps/web/src/lib/auth/account-email.test.ts \
  apps/web/src/pages/auth/RegisterInvite.test.tsx \
  apps/web/src/pages/auth/RegistrationInvitationsSection.test.tsx \
  apps/web/src/pages/auth/AdminModelCreditCapPage.test.tsx \
  apps/web/src/pages/shell/bots/config-history.test.tsx \
  apps/web/src/components/bot-templates/bot-templates-dialog.test.tsx
```

(7 files, 51 tests passed.)

```sh
pnpm exec vitest run \
  apps/api/src/bots/bot-templates.test.ts \
  apps/api/src/bots/bot-template-shares.test.ts \
  packages/db/src/bots/bot-update.test.ts \
  packages/db/src/bots/bot-config-history.test.ts
```

(4 files, 42 tests passed.)

Type checks passed for `apps/api`, `apps/web`, `apps/worker`, `packages/core`, `packages/db`,
`packages/auth`, `packages/contracts`, and `packages/adapters` using each package's `check`
script. Before release, also run `pnpm checks`, `pnpm lint`, and `pnpm build`, and run the changed
`.postgres.test.ts` suites against isolated databases.

## Limitations

- PostgreSQL authorization, migration, and session-revocation suites were not part of the focused
  run; they need isolated databases and CI.
- Email-change and registration-invitation end-to-end flows need a real or fake mail provider in a
  browser; component and route tests do not prove delivery.
- The multiuser profile is a configuration guard. It does not prove hypervisor isolation, provision
  infrastructure, or migrate existing shared computers.
- Config history begins at the first save after the migration; existing bots have no earlier
  versions. It stores only four fields and cannot restore instructions, tools, credentials, or
  chat state.
- The marketplace is per-server, not a public catalog, and remains dependent on an admin for
  review. Search is client-side and does not index future remote catalog content.
- The email-change flow has no dedicated user-facing doc; behavior is defined by the contracts,
  routes, and Settings UI above.
- `RAKAZO_MULTIUSER_HOSTING` is documented in `docs/self-host-multiuser-hosting.md` but is not
  listed in `.env.example`.
