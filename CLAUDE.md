# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Never commit on your own

Do not run `git commit`, `git push`, or otherwise create commits unless the user
explicitly asks you to in that message. Making changes to files is fine; turning
them into commits is the user's decision. This overrides any default instinct to
commit finished work.

## What this is

Amber Backup is a central dashboard for managing [Restic](https://restic.net)
backups across local and remote hosts. Three parts, one repo:

- **`server/`** — NestJS 11 API + scheduler + static SPA host (TypeScript).
- **`client/`** — framework-less TypeScript SPA built with Vite.
- **`agent/`** — lightweight Go agent that runs on remote hosts, polls the
  server for tasks, and executes restic locally.

`server` and `client` are npm workspaces (root `package.json`); `agent` is a
separate Go module and is **not** part of the npm workspace.

## Commands

Run from the repo root unless noted. `npm run <x>` at root delegates to workspaces.

```bash
npm install                      # install server + client deps
docker compose -f docker-compose.dev.yml up -d   # local PostgreSQL
npm run migrate --workspace server               # apply DB migrations
npm run dev                      # server (:3000) + client (:5173) concurrently
npm run build                    # build server then client
npm run lint                     # eslint --fix over server/src (client has no lint)
```

Server-only (from `server/`, or `--workspace server`):

```bash
npm test                         # jest (all tests)
npm test -- path/to.spec.ts      # single test file
npm test -- -t "name substring"  # tests matching a name
npm run migrate:down             # roll back last migration
npm run seed                     # seed dev data
npm run start:debug              # nest --debug --watch
```

Agent (from `agent/`):

```bash
go build -o bin/amber-agent .    # binary
docker build -t amber-agent .    # image
```

Dev requires `restic` on `PATH` (override with `RESTIC_BINARY`). Client dev
server proxies `/api` to `:3000`. Swagger UI is at `/api/explorer`.

## Configuration

All config is environment variables — see `server/.env.example` for the full
list. Two secrets are mandatory and validated on boot: `MASTER_ENCRYPTION_KEY`
(base64 of exactly 32 bytes) and `JWT_SECRET`. Copy `server/.env.example` to
`server/.env` for dev.

## Architecture

### Server (NestJS)

`AppModule` wires feature modules, each a standard Nest module/controller/service
triad under `server/src/<feature>/`: `auth`, `targets`, `jobs`, `runs`,
`restore`, `agents`, `notifications`, plus shared `crypto`, `restic`, `database`,
`common`, `config`.

Key cross-cutting flows to understand before editing:

- **Migrations run on startup.** `main.ts` calls `runMigrations('up', …)` in
  `bootstrap()` *before* `NestFactory.create`, so the schema exists before module
  init (e.g. bootstrap-admin creation). The same `runMigrations` (in
  `database/migrator.ts`) backs the standalone CLI. Migrations live in
  `database/migrations/NNN_*.ts` and are loaded from `dist/database/migrations`
  at runtime — they must compile to JS.

- **Database access is Kysely, not an ORM.** Inject the typed builder via
  `@Inject(KYSELY) private readonly db: Db`. The full schema type is hand-written
  in `database/database.types.ts` (`Database` interface) and must be kept in sync
  with migrations by hand.

- **Secrets at rest are envelope-encrypted.** `CryptoService`
  (`crypto/crypto.service.ts`) does AES-256-GCM with the env master key. Repo
  passwords and backend credentials are stored encrypted and only decrypted when
  handing a task to restic or to an agent. Never log or persist plaintext secrets.

- **Restic execution.** `ResticService` (`restic/restic.service.ts`) spawns the
  restic process for local runs: builds the env (repository, password, backend
  credential temp files), streams JSON output line-by-line, cleans up transient
  secrets. The Go agent mirrors this logic for remote hosts — changes to run
  behavior often need to be made in both `restic/restic.service.ts` and
  `agent/restic.go` (e.g. the live progress fields `percentDone`, `bytesDone`,
  `totalBytes`, `filesDone`, `totalFiles` that backups and restores report).
  The agent's `resticRunner.run` takes a `context.Context`; cancelling it is
  how a task is stopped.

- **Agent dispatch is poll-based.** Agents enroll with a token, then poll
  `agent-api.controller.ts` for `AgentTask`s (backup/restore/check). The server hands
  over decrypted repository credentials only over the authenticated agent
  channel. Offline detection is a scheduled `@Interval` in `agents.service.ts`
  driven by `AGENT_OFFLINE_TIMEOUT_SECONDS`. `AgentTask` in `agents.service.ts`
  is the shared contract between server and Go agent.
  Task types added later are gated by `PollDto.capabilities` (the agent
  announces e.g. `check`), so an older agent is never handed a task it would
  drop.
  Cancel is poll-based too: cancelling a run handed to an agent only marks the
  row `cancelled` ("the agent may still be running this task"). While a task
  runs, the agent polls `GET me/tasks/:id/state` every 5 s; on
  `cancelled: true` it cancels the task's context (restic gets SIGINT, killed
  after a grace period) and reports `status: 'cancelled'`, which settles the
  row as "Cancelled on the agent." — never retried or notified. Older
  servers/agents without the endpoint simply ignore it.

- **Run leases — nothing may stay `running` forever.** `job_runs`,
  `restore_runs` and `proxmox_run_items` carry `heartbeat_at` (migration
  `027_run_leases`), bumped on claim, progress and `GET me/tasks/:id/state`.
  A sweeper fails agent rows whose heartbeat is older than
  `AGENT_TASK_HEARTBEAT_TIMEOUT_SECONDS` (legacy agents:
  `AGENT_TASK_LEGACY_TIMEOUT_SECONDS`) and finalizes them (retry/notify). Every
  poll carries `runningTaskIds`; a run claimed in an earlier poll that is missing
  from it is failed ("The agent restarted or lost this task."). On boot, local
  runs left `running` are failed as "Interrupted by a server restart." Claim
  loops prepare each task in its own try/catch (`failUnpreparedRun`), so one bad
  task never 500s a poll. Queue/offline/lease timeouts are never shorter than
  2 × the agent's poll interval + 60 s.
- **Agent results are spooled and idempotent.** The agent caps logs (first
  4 KiB + last 64 KiB) and errors (4 KiB), writes each result to
  `results/<taskId>.json` next to its state file and retries until 2xx/404
  (on 400/413 it sends a minimal result once). The server accepts 8 MB on
  `/api/agents/me/*`, truncates over-long fields instead of rejecting them, and
  acknowledges a repeated result for a settled run without side effects.
- **Never auto-init an existing repository.** Tasks carry `repoInitialized`
  (from `repositories.initialized_at`, migration `028`). Agent and server-local
  restic only run `restic init` when `cat config` exits 10 *and* the repository
  is not known; otherwise a missing repository fails ("is the target mounted?").

- **One timezone for the whole system.** `SettingsService` stores it in
  `app_settings` (key `timezone`, default = the server process zone) and caches
  it so synchronous callers can read it via `getTimezone()`. The schedulers pass
  it to every `CronJob`, `nextRun()` passes it to `nextCronRun()`
  (`common/cron.ts`, `cron`'s `CronTime`), and the client formats all
  timestamps in it (`core/timezone.ts`, loaded from
  `GET /settings/app` with the session). Settings never imports jobs/reports —
  the schedulers subscribe via `onTimezoneChange()` and re-sync themselves.

- **Auth & RBAC.** Cookie/JWT session auth. `common/guards/auth.guard.ts`
  protects human/API-key requests; `agent-auth.guard.ts` protects the agent
  channel. Mark public routes with the `@Public()` decorator
  (`common/decorators/public.decorator.ts`); read the caller via `@CurrentUser()`.
  Grants are per-resource (view/operate/manage); API keys carry restrictable
  scopes. OIDC + Microsoft Entra SSO with admin approval for new users.

- **Global `ValidationPipe`** runs with `whitelist` + `forbidNonWhitelisted`, so
  every request body needs a `class-validator` DTO (see each feature's `dto/`).
  Unlisted properties are rejected, not stripped silently.

### Client (React SPA)

React 19 + Vite, kept intentionally light on dependencies — the only runtime
deps are `react`, `react-dom`, and `react-router-dom`. No data/state library:
data loading is a small `useAsync` hook; toasts and modals are React contexts.
Structure:

- `main.tsx` — mounts `<App/>` into `#root` and imports `styles.css`.
- `App.tsx` — provider stack (`AuthProvider` → `ToastProvider` → `ModalProvider`)
  around a `HashRouter`. Routes use hash URLs (`#/path`), so the Nest static host
  needs no SPA-fallback config. A `Gate` shows `<Login/>` until auth resolves.
- `core/api.ts` — typed `fetch` wrapper; all calls hit `/api`, cookie auth
  (`credentials: 'include'`), throws `ApiError` on non-OK. Also holds domain types.
- `core/auth.tsx` — `AuthProvider` + `useAuth()` (user, isAdmin, login/logout).
- `core/icons.tsx`, `core/format.ts`, `core/clipboard.ts` — icons, formatting,
  clipboard helpers.
- `hooks/useAsync.ts` — `{ data, loading, error, reload }` loader used by pages.
- `ui/` — `toast.tsx` (`useToast`), `modal.tsx` (`useModal`, `FormModal`,
  `ModalFrame`, `confirmDialog`; each modal has its own backdrop so they can
  stack), and `primitives.tsx` (`PageHeader`, `Field`, `ActionButton`,
  `BusyButton`, `Loading`, `Empty`).
- `layout/Shell.tsx` — sidebar + mobile drawer, `<Outlet/>` for pages.
- `pages/*.tsx` — one exported component per screen.

- `i18n/` — dependency-free i18n (English + German). `en/<namespace>.ts` is the
  source of truth, `de/<namespace>.ts` is typed against it so missing keys fail
  `tsc`. Components use `useT()`; non-React helpers (`format.ts`, `cron.ts`)
  use `messages()` / `intlLocale()`. Parameterized strings are functions. The
  locale is a per-user preference (`users.locale`, `PATCH /auth/me/preferences`,
  null = browser language) chosen in Settings. German UI uses "Sie" and keeps
  domain terms like Snapshot, Job, Backup, Agent, Repository in English.
  **Every new user-visible string goes into both locale files.**

Adding a page = new `pages/X.tsx` exporting a component + a `<Route>` in `App.tsx`
(+ a `NAV` entry in `layout/Shell.tsx`). Pages load via `useAsync` and refresh
lists by calling its `reload()` after a mutation (editor dialogs take an
`onSaved` callback). The SPA is served by the Nest server in production
(`static.module.ts`); in dev Vite proxies `/api`. The `styles.css` design system
(amber dark theme, all class names) is unchanged from the original.

Installable as a **PWA**: `public/manifest.webmanifest` + a hand-rolled
`public/sw.js` (no Workbox) registered from `main.tsx` in production only. The
service worker precaches the app shell, serves `/assets/*` cache-first
(stale-while-revalidate), does navigations network-first for offline fallback,
and never touches `/api`. Icons in `public/pwa-*.png` are generated from
`favicon.svg`; bump `CACHE_VERSION` in `sw.js` when its strategy changes.

### Agent (Go)

Single small module in `agent/`: `main.go` (enroll + poll loop), `restic.go`
(restic execution), `types.go` (task/result shapes mirroring the server's
`AgentTask`), `update.go` (self-update + managed restic update).
OS-specific code lives in `platform_unix.go` / `platform_windows.go` (build
tags): install dir, OS detection, how restic is cancelled (SIGINT vs. a console
CTRL_BREAK to its own process group), script execution (`.ps1` via
powershell.exe), binary swap + restart (execve vs. rename-aside + exit for the
service's recovery actions), and the Windows service (`x/sys/windows/svc`).
Portable helpers that only Windows uses sit in `platform_common.go` so they are
tested on Linux.

The server image bundles agent binaries **and** restic builds for linux/windows
× amd64/arm64 (`agent-bin/`, plus `SHA256SUMS`, `version`, `restic-version`),
served at `GET /api/agents/binary|restic/<os>-<arch>` and `/api/agents/SHA256SUMS`.
Windows agents install via `GET /api/agents/install.ps1`
(`server/src/agents/install-windows.ts`, a `String.raw` literal — no backticks
or dollar-brace in it) into `%ProgramData%\AmberAgent` and always use the
bundled restic. Linux binary agents use the host's restic, or the bundled one
when the host has none. A restic in the install dir is "managed": the agent
replaces it when the poll's `latestResticVersion` differs. The Docker agent
bundles a pinned one.

### Hyper-V

`server/src/hyperv/` (module, controller `/api/hyperv`, `hyperv.contract.ts` =
the task payload shared with `agent/hyperv.go`) and migration `025_hyperv`:
`hyperv_hosts` (mode `local` = agent on the host, `remote` = proxy agent with a
`hyperv_credential` secret, `cluster` = like remote but addressed at the
cluster name; the agent's `hvSession` reaches each VM through its owner node), `backup_jobs.source_kind` (`files` | `hyperv`) +
`hyperv_host_id` + `hyperv_config`, restore mode `hyperv`
(`destination.hyperv`). A Hyper-V job keeps `location = 'agent'` with the
host's agent, so the existing run/claim paths apply; `AgentsService` turns it
into a `hyperv-backup` task (or `hyperv-restore`, `hyperv-inventory` with task
id `hvinv-<hostId>`), gated by the `hyperv` capability — a run for an agent
without it is failed, not dropped. Per-VM outcomes live in
`job_runs.stats.hypervVms`.

Agent: `hyperv.go` (flow, manifest, restore file matching by path suffix),
`hyperv_powershell.go` + embedded `hyperv/*.ps1` (stdin JSON in, one
`AMBER-RESULT:` line out; `Invoke-OnHost` runs locally or via Invoke-Command),
`hyperv_mock.go` (`AMBER_HYPERV_MOCK=<dir>`). The PowerShell side has never run
against a real Hyper-V host in CI — only parsed; behaviour is verified through
the mock (`AMBER_TEST_RESTIC=… go test -run HypervE2E`).

### Proxmox VE

Spec: `docs/superpowers/specs/2026-11-14-proxmox-design.md`. Shared types:
`server/src/proxmox/proxmox.contract.ts` ↔ `agent/proxmox*.go` ↔
`client/src/core/api.ts`. Migration `026_proxmox`. **Built on assumptions —
not yet run against a real PVE host**; the agent marks every such point with
`// ASSUMPTION(pve):` (grep it before the first real-host test).

- An agent runs on **every** PVE node and announces `PollDto.proxmox`
  (cluster id = sha256 of `/etc/pve/pve-root-ca.pem`, `caKeyId` = sha256 of
  the CA's public key, node name). PVE may re-issue the CA with the same key,
  which changes only the cluster id: a `proxmox_clusters` row links agents by
  `pve_ca_key_id` or `pve_cluster_id` (`proxmox/cluster-identity.ts`, migration
  `030`) and follows a re-issued CA; duplicates left by older agents are fixed
  with `POST /proxmox/clusters/:id/merge`. The agent retries PVE detection
  until `/etc/pve` is readable; `AMBER_PROXMOX=off` disables it. Its **primary
  agent** reads the inventory, runs the per-run retention task and is
  `backup_jobs.agent_id` (so checks/stats work unchanged). Clusters are never
  added by hand: the first poll of an agent announcing an unknown cluster id
  creates the row (`registerCluster`, migration `029`, `owner_id` null) with
  that agent as primary. Deleting an agent hands its primary role (and the
  jobs) to another node agent, or removes the cluster with its last agent
  (`releaseAgent`).
- A Proxmox run is split into `proxmox_run_items` (one guest each), claimed by
  the agent of the guest's current node (`proxmox-backup`, task id = item id;
  these run concurrently on the agent, capped by the server). A guest that
  migrated comes back as `moved` and is reassigned. Retention runs once per run
  (`pveret-<runId>`) after all items settle. `proxmox_job_guests` holds each
  guest's parent snapshot and change-tracking state.
- Methods: `vzdump` (stream into `restic --stdin-from-command`, works
  everywhere, but VMA streams barely deduplicate), `block` for VMs (PVE
  snapshot → read-only FUSE segment view; QEMU dirty bitmaps over QMP/NBD give
  the changed segments, restic `--parent` reads only those), `files` for CTs
  (snapshot mounted read-only, file backup). A VM disk on storage without
  snapshots still goes `block`: running, through a QEMU fleecing view
  (`agent/proxmox_fleece_linux.go`: temp qcow2 per disk in
  `AMBER_PVE_FLEECE_DIR`, `blockdev-backup sync=none`, NBD export; needs the
  disks' full size free, else vzdump), stopped, a raw file is read as it is
  under the backup lock. The dirty bitmap is read from a disabled copy (QEMU
  exports only disabled bitmaps read-only); `tpmstate0` is untracked and read
  whole.
  All snapshots of a cluster use `--host pve-<slug>` so migrations keep parents.
- Restores always go through PVE's tools: the agent streams a synthesized
  vzdump archive (VMA writer / CT tar rewriter) into `qmrestore -` /
  `pct restore … -`. Two exceptions read a `block` snapshot as disk images
  (`restic mount` + a FUSE raw-image view over the segments,
  `proxmox_vmrestore.go`): `vm-files` (loop-mount the guest filesystems
  read-only, copy paths to a node folder) and live restore (qcow2 overlays on
  the images, `qm start`, `qm disk move` — the VM depends on the agent until
  the moves finish).

### CLI (Go)

`cli/` is the standalone `ambb` module (see `cli/README.md`); release binaries
come from `.github/workflows/cli-release.yml`. `cli/install.sh` and
`cli/install.ps1` install them from GitHub Releases and are served by the
server's `cli` module at `GET /api/cli/install.sh|ps1` (public), which rewrites
their marker default lines with the server version and `PUBLIC_BASE_URL`
(validated before injection). The scripts are read from `CLI_SCRIPT_DIR`
(`/app/cli-install` in the image, the repo's `cli/` in dev) — keep the marker
lines in the scripts and `server/src/cli/cli.service.ts` in sync.

## Conventions

- The NestJS server follows solutec NestJS conventions — when scaffolding or
  restructuring server code (controllers/services/modules/DTOs, DI, Swagger),
  consult the `nestjs-conventions` skill.
- When editing task/credential shapes, keep the server (`AgentTask`,
  `database.types.ts`) and the Go agent (`types.go`, `restic.go`) in sync.
