@AGENTS.md

# This fork

Fork of [elie222/rakazo](https://github.com/elie222/rakazo) (`upstream`), published as
`sxp4931/rakazo` (`origin`). **The fork is public** (GitHub forks of public repos cannot be
private), so every `AGENTS.md` rule about secrets and private data applies. Never commit
server addresses, `infra/laptop/.build/`, or real env values.

Put fork notes here, not in `AGENTS.md`: upstream edits `AGENTS.md` constantly and rarely
touches this file, so notes here do not cause merge conflicts.

## Keep these customizations

Upstream merges must keep all of them. After any merge, run the fork's tests (below).

| Feature                                                       | Main code                                                                                                                                                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Memory entry edit/undo and "View prompt memory" (web, mobile) | `apps/api/src/memory-entry.ts`, `apps/api/src/routes/memory.ts`, `apps/web/src/pages/space/KnowledgeSection.tsx`, `apps/mobile/components/memory-entries.tsx`, `apps/mobile/components/bots/bot-context-cards.tsx` |
| Routine health, delay and failure alerts                      | `packages/adapters/src/routine-delay-alerts.ts`, `apps/worker/src/routine-delay-alerts.ts`, `apps/web/src/pages/RoutineHealth.tsx`, `apps/mobile/components/routine-health.tsx`                                    |
| Usage allowance in the usage breakdown                        | `apps/web/src/pages/settings/UsageSettingsPanel.tsx`, `packages/contracts/src/billing/usage.ts`                                                                                                                    |
| 4 GiB default bot computer memory                             | `infra/sandboxes/supervisor/src/computer-spec.ts`, `infra/compose/*.yml`                                                                                                                                           |
| No GitHub star prompt                                         | deleted `github-star-prompt.tsx`; do not restore it                                                                                                                                                                |
| Source updates (merge upstream from Settings)                 | `infra/updater/src/source-*.ts`, `apps/api/src/source-update*`, `apps/web/src/components/SourceUpdates.tsx`                                                                                                        |
| Laptop server install                                         | `infra/laptop/`, `infra/systemd/rakazo-{api,web,worker}.service`, `docs/laptop-appliance.md`                                                                                                                       |

The fork has its own Prisma migrations. Never rename or edit one that has been deployed.

Merge trap seen once: upstream moved a component and the merge silently dropped the fork's
button inside it. A merge with no conflicts can still lose a feature. Only the tests show it.

## Toolchain

- Use the Node and pnpm versions in `package.json` (Node 24, pnpm 12). With nvm:
  `nvm use 24`. Node's bundled corepack may fail to start pnpm 12; then install it with
  `npm install -g pnpm@<version>`.
- The shell is zsh: split a file list with `${=FILES}`.

## Verify

```bash
pnpm checks
pnpm exec turbo run check
# Every test this fork added or changed. testkit and postgres tests need services.
pnpm exec vitest run $(git diff --name-only --diff-filter=AM upstream/main...HEAD | grep -E '\.test\.tsx?$' | grep -vE 'postgres|^packages/testkit/')
# That list misses upstream tests of files the fork changed, so also run the touched areas.
pnpm exec vitest run apps/api apps/web apps/mobile apps/worker infra/updater packages/contracts packages/db
```

`infra/updater/src/compose-service.test.ts` has an apt smoke test that needs `dpkg`, so it
fails on macOS.

## Source updater

The service (`source-service.ts`, port 7093, user `rakazo`) merges upstream in a temporary
clone, proves it, then moves the live checkout. How it behaves is documented in
`docs/self-host-upgrading.md#source-checkout-updates-on-systemd`. Rules when changing it:

- Nothing may touch the live checkout until install, type check, build and the fork's tests
  pass in the temporary clone.
- Roll back with `git reset --keep`, never `git revert`: a reverted merge hides those
  upstream changes from every later merge.
- No failed or interrupted run may block later updates.
- HTTP calls must answer within five minutes (Node's `fetch` limit). Long work runs in the
  background and signals changes.
- The model rewrites only conflict blocks and the fork's non-test files. It never merges
  migrations or root-run files (`infra/laptop`, `infra/systemd`, `host-control.mjs`). A merge
  of a test that loses a test name is rejected, and repair never edits tests or test setup.
  Model calls go through the API's `/internal/source-update/*` routes with the owner's
  connected model.
- The server runs with `NODE_ENV=production`; the update gate's test runs must set
  `NODE_ENV=test`. Reproduce server behavior with production set.
- The updater cannot update root-owned files. After changing `host-control.mjs`,
  `infra/laptop` or `infra/systemd`, the server needs
  `sudo /opt/rakazo/infra/laptop/repair-updater.sh`. Keep old updaters and old host control
  working with new API code during one update.

## Branches and server

- `main` on `origin` is the fork's one deployed line. Before 2026-11-30 it held an older,
  separate line (OtterBot rename, early logging and rate limits); it is kept in the tag
  `archive/main-before-grokbot-2026-11-30`.
- A server may differ from the laptop appliance. Keep its own app service files, and never
  delete backups the backup script did not create.
