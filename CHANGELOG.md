# Changelog

All notable changes to this project are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

## [0.7.0] - 2026-12-20

### Added
- **Smoke test before every merge into beta** (job `Smoke` in the security workflow, `smoke/run.sh`,
  settings in `smoke.json`): the image is built and started twice, fresh and over the volumes the
  published `:beta` image left behind, with the health probe and a log free of errors. The Hermes
  release bot merges dependency updates and small fixes into beta on its own only after this job
  passed, on the pull request and on the last beta build.

### Changed
- **restic options are passed as `--name=value`** (`--host`, `--tag`, `--target`, `--keep-last`), and the vault path follows `--`. A value with a leading `-`, such as a device name, can no longer be read as a separate option.
- **The `ob` client is pinned (obsidian-headless 0.0.14).** Until now every fresh container and
  every reinstall after a Node.js upgrade pulled whatever `latest` was, without a lockfile. The
  version now lives in `ob-client/package.json` with its lockfile; the image carries only these two
  files and the entrypoint installs them with `npm ci` into `/config/ob-client`, integrity-checked.
  A different pinned version or Node.js ABI triggers a reinstall on start; the login in
  `/config/ob-home` stays. Dependabot watches `ob-client/`, and the security workflow audits it.
  The first start after the update installs the client once more and removes the old
  `/config/npm-global`.
- **Values are passed to `ob` as `--option=value`.** A password, vault name or device name that
  starts with `-` can no longer be mistaken for an option, independent of the CLI's parser.

### Fixed
- **Interval sync no longer runs back to back after a hand-edited interval.** A very large
  `intervalMinutes` in `settings.json` (the web UI never stores one) gave a timer delay over
  2^31-1 ms, about 35,791 minutes, which Node.js runs every millisecond. The interval is now kept
  on start to 1-1440 minutes, the range the settings API accepts.
- **Sync starts on its own after the client is reinstalled.** On the first start after the
  update from 0.6.8, or after a Node.js upgrade, the client is installed in the background while
  the web UI is already up. Auto-start checked for the client only once at that moment, so a
  linked vault stayed unsynced until it was started by hand or the container restarted. It now
  waits for the install (up to 30 minutes) and then starts.

### Security
- **Security headers on every response:** Content-Security-Policy (`'self'` only,
  `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`. Inline styles in the UI moved to CSS classes.
- **Proxy trust is opt-in:** `X-Forwarded-*` headers only count from addresses in the new
  `TRUSTED_PROXIES` variable. Up to 0.6.8 every proxy was trusted. Behind an HTTPS reverse
  proxy, set it to keep the `Secure` session cookie.
- **Sign-in limiter backs off:** every window that ends at 10 failures doubles the next one, up
  to one hour, so sustained guessing drops from about 14400 to under 300 tries a day.
- **CI:** tests run in the security gate, the image is published only after the whole gate
  passed, actions are pinned to commit SHAs, the gitleaks download is checksum-verified.

## [0.6.8] - 2026-11-27

### Changed
- **fastify 5.2.1 to 5.12.8, @fastify/static 10.1.5 to 10.1.12, @fastify/cookie 11.0.2 to
  11.1.5** (minor and patch updates, #31). `npm audit` reports no vulnerabilities.
- **npm in the image upgraded from 11.21.2 to 11.21.3** (patch release). The entrypoint uses npm to
  install `ob` at first start.
- The landing page for GitHub Pages (`docs/`) is now on `beta` as well, so `beta` and `main` no
  longer differ outside a release.

## [0.6.7] - 2026-11-06

### Security
- **npm in the image upgraded from 11.21.1 to 11.21.2,** which bundles undici 6.29.1. This clears
  two high findings published after 0.6.6 (CVE-2026-109383, certificate validation bypass via
  dropped TLS options; CVE-2026-87018, denial of service via TLS renegotiation) and the remaining
  CVE-2026-109869. npm matters here because the entrypoint installs `ob` from the registry at
  first start. The exception in `.trivyignore.yaml` is gone; the file now lists no exceptions.
- **@fastify/static 10.1.7 to 10.1.10,** which moves to glob 14 and minimatch 11 and clears three
  moderate advisories (GHSA-3g3m-2fjr-6pw4, GHSA-g3hv-75wg-m249). They were not reachable in this
  app: glob only runs with the fixed pattern `**/**` and only with `wildcard: false`, which the
  web UI does not set. `npm audit` reports no vulnerabilities.
- The rebuild picks up Debian fixes for `apt` (CVE-2026-109518) and `openssl` (CVE-2026-84782)
  through the existing `apt-get upgrade`.
- **An unreadable `settings.json` no longer reopens first-run setup.** It used to fall back to
  defaults, which dropped the password hash and let anyone on the network set a new one. The
  station now fails closed: setup and sign-in answer 503 `settings-unreadable`, nothing writes over
  the file, boot starts neither sync nor the backup schedule, a copy is kept as
  `settings.json.corrupt-<timestamp>` and the UI explains what to do. Settings are written
  atomically (temp file, fsync, rename), so a crash mid-write cannot truncate the file.
- **Sessions expire on the server after 30 days,** not only in the browser, and the session cookie
  is `Secure` when the request arrived over HTTPS (directly or via `X-Forwarded-Proto`). Plain-HTTP
  LAN access keeps working.
- **Anonymous `/api/state` returns only what the setup and sign-in screens need** (version, setup
  and sign-in state, whether `ob` is installed, settings error). Vault name, device name,
  encryption and sync details require a session.
- **`/api/state` no longer spawns `ob --version` per request.** An installed client is remembered
  for the life of the process, a missing one for 10 seconds, so polling the public endpoint cannot
  pile up processes.
- **Failed `ob` calls never return the command line.** Node's error message contains the full
  argument list, including `--password` for `ob login` and `sync-setup`, and it reached the UI when
  `ob` printed nothing. Errors now carry `ob`'s own output or the exit code, and known passwords
  are masked in anything `ob` prints.
- **Credentials in `RESTIC_REPOSITORY` are masked** in `/api/restic/status`
  (`rest:https://user:pass@host` becomes `rest:https://***@host`).
- **Request fields are type and length checked:** passwords for setup and sign-in, and the fields of
  Obsidian login and vault setup must be strings of at most 1024 characters. A malformed sign-in
  password counts as a failed attempt instead of reaching scrypt.
- **The real route table is tested.** `server.js` exports `buildApp()`, and a test walks every
  route without a session and expects 401 except for the intentionally public ones, including the
  encoded `/%61pi/` prefix.

### Fixed
- **Restoring a snapshot into the vault waits for an interval sync to finish.** In interval mode
  stopping sync returned at once while a one-shot `ob sync` kept running, so it could push the
  vault's deletions to the remote during the restore. Stopping sync now terminates the one-shot
  (SIGTERM, SIGKILL after 5 seconds) and waits for it to exit.
- **Vault restore, local backups (manual and scheduled), restic backup and restic restore no longer
  overlap,** and sync cannot be started while a restore into the vault runs. A request that would
  overlap gets `busy`.

## [0.6.6] - 2026-10-25

### Security
- **Debian security fixes are applied at build time.** The image now runs `apt-get upgrade`, so a
  rebuild ships fixes the `node:26-bookworm-slim` base has not picked up yet. This removes three
  critical and four high findings in `perl-base` and a high one in `libpcre2`.
- **npm in the image upgraded from 11.20.0 to 11.21.1.** The entrypoint installs the `ob` client
  with npm at first start, so its bundled packages count. This clears the high findings in its
  `brace-expansion`, `undici` (one of two) and `http-cache-semantics`. One `undici` finding
  (CVE-2026-109869, client-side denial of service) remains until npm bundles undici 6.29.1; it is
  listed in `.trivyignore.yaml` with a reason and an expiry on 2026-11-30.
- **fastify 5.12.5 to 5.12.7** (header validation bypass via case-sensitive `propertyNames`,
  GHSA-389g-gv7q-r4x8) and **fast-uri 3.1.8 to 3.1.9 / 4.2.3** (four advisories on URI scheme and
  host handling). `@fastify/cookie` 11.1.3 and `@fastify/static` 10.1.7 come along as patch
  updates. `npm audit` reports no vulnerabilities.
- **The security gate scans the image.** A new `Image` job builds the image without cache and fails
  on fixable high or critical findings, so a stale base image shows up on the weekly run instead
  of only when someone scans by hand.

### Changed
- The image installs app dependencies with `npm ci` instead of `npm install`, so the build uses
  exactly the versions in `package-lock.json`.

## [0.6.5] - 2026-10-06

### Changed
- **Container runtime Node 26** (`node:26-bookworm-slim`, was `node:22-bookworm-slim`). Node 26
  becomes LTS on 2026-10-28 and is supported until 2029-04-30. The `ob` client installed at first
  start brings `better-sqlite3`, which ships a prebuilt binary for Node 26, so the image still
  needs no compiler. The npm audit job in CI runs on the same major.
- **`node-cron` 3.0.3 to 4.6.0.** Version 4 keeps every task in a registry until it is destroyed,
  so the backup scheduler now destroys the old task on a schedule change and on shutdown instead
  of only stopping it. Behaviour is unchanged: a new schedule replaces the old one, an invalid one
  keeps the previous schedule, and the container `TZ` decides the wall-clock time. New tests cover
  replacing, stopping and a task that really fires.

### Fixed
- **Sync failed with `ERR_DLOPEN_FAILED` after the Node 26 update.** The `ob` client lives in the
  config volume and keeps the `better-sqlite3` binary built for the Node version it was installed
  under (Node 22, `NODE_MODULE_VERSION 127`). The entrypoint now records the Node ABI of the
  install and reinstalls the client on start when it no longer matches, including installs from
  before this record existed. The first start after the update therefore downloads `ob` once more.

### Security
- The `node-cron` upgrade drops its old `uuid` dependency and with it the last two moderate
  `npm audit` findings. `npm audit` reports no vulnerabilities.

## [0.6.4] - 2026-10-05

### Security
- **The session check could be bypassed with an encoded path.** The API gate compared the raw
  request URL, while the router decodes it, so `/%61pi/settings` reached `/api/settings`
  without signing in. The gate now decides on the route the router actually matched.
- **Writes from another origin are refused.** The session cookie is `SameSite=Lax`, which does
  not stop another service on the same host under a different port. Every request that changes
  something must now come from the web UI itself (`Sec-Fetch-Site` or `Origin`), otherwise 403.
- **Failed sign-ins are capped.** After 10 wrong passwords within a minute the login answers
  429 until the minute is over, before the password hash is computed.

## [0.6.3] - 2026-10-05

### Fixed
- **Stale web UI after a container update.** `app.js` and `styles.css` were served under the
  same URL in every version, so browsers kept running the old UI after an update, sometimes even
  through a hard reload. The page now loads them as `/app.js?v=<version>` and
  `/styles.css?v=<version>`, so every release changes the URLs. `index.html` is sent with
  `Cache-Control: no-cache` and always revalidates; assets requested with the current version
  are cached as immutable, any other asset URL revalidates.

### Security
- **`fastify` 5.12.5, `brace-expansion` 5.0.12, `fast-uri` 3.1.8 / 4.2.1** via `npm audit fix`,
  no major upgrades. Clears a new high-severity `brace-expansion` advisory (CPU and stack DoS on
  crafted brace patterns) and the moderate `fastify` HTTP/2 trailer and `fast-uri` advisories.
  `npm audit --audit-level=high` is clean. Two moderate findings remain (`node-cron` 3 pulls an
  old `uuid`); the fix is `node-cron` 4, a major upgrade left for a separate change.
- **`@fastify/static` 8.3.0 to 10.1.3** (`86cef37`, 2026-09-09). Closes a path traversal in
  directory listing. This app registers the plugin without `list`, so it was never exposed, but
  the upgrade crosses two majors and was therefore verified rather than assumed: all 82 tests
  pass, unchanged from the baseline.
- Three further high-severity advisories cleared in place (`brace-expansion`, `fast-uri`,
  `find-my-way`). `npm audit --audit-level=high` is clean.

### Added
- **Security gate** (`.github/workflows/security.yml`): gitleaks over the full history and the
  working tree, a deterministic check for committed `.env` files and key material, and npm audit.
  Runs on push to `main`, on pull requests, and Mondays, so a new advisory against an unchanged
  dependency does not wait for the next push.
- **Dependabot** for npm, Docker and GitHub Actions, grouped so a Monday brings a couple of pull
  requests rather than one per package.
- **`.github/copilot-instructions.md`** so Copilot code review knows what ranks first in a
  container people trust with their notes: data loss above every other finding class, Obsidian
  Sync credentials out of logs and responses, and that directory listing stays off.

## [0.6.2] - 2026-10-05

### Fixed
- **"Last run: never" while snapshots sit on disk.** The last backup was only
  ever remembered in memory, so every container restart wiped it and the backup
  card claimed no run had ever happened, even with a week of snapshots in the
  target folder. The card now falls back to what is actually there, taken from
  the newest archive, and shows its date and time. The same applies to the restic
  card, which uses the newest snapshot written by this device. The fallback
  carries no ok/failed verdict, because a file proves that a run happened, not
  how it ended.

## [0.6.1] - 2026-08-23

### Fixed
- **Ownership that drifts back no longer stalls syncing forever.** The 0.6.0
  migration ran once and left a marker, so anything written as root *afterwards*
  stayed unwritable: a rollback to an older image, a host-side `cp` or `tar x`,
  or a neighbouring container running as root on the same share. One such file is
  enough to stop syncing altogether, because the `ob` client aborts the entire run
  on the first `EACCES`. Every start now probes for entries not owned by
  `PUID:PGID` and repairs the ones it finds, targeted rather than as a second full
  pass. The scan stops at the first stray entry, and `FIX_PERMISSIONS=false` still
  skips everything. `/config` is never widened, private `0700` trees keep their
  mode, as before. The probe ignores the marker file itself: on installs where
  0.6.0 left it root-owned it would otherwise be the first hit on the update, and
  the message would name a piece of bookkeeping rather than the file that blocks
  syncing. A repair run started by a real file still corrects it along the way.

### Added
- **The dashboard says when file permissions block syncing.** Until now the only
  trace was the client's Node stack trace in the sync log, which reads like an
  Obsidian problem rather than a file access one. The blocked path, the user the
  container runs as, and what to do about it are now shown above the log, in both
  sync modes. An ntfy notification is sent once per distinct problem instead of on
  every retry, and it replaces the generic failure alert rather than adding to it.

## [0.6.0] - 2026-08-14

### Fixed
- **Synced files are no longer owned by root** ([#2](https://github.com/benjaminmue/obsidian-sync-station/issues/2)).
  The container ran everything as root, so every file and folder written to the
  vault ended up `root:root` with `0644`/`0755`. Other containers sharing the
  vault could read but not write it. The container now drops to `PUID:PGID`
  (default `99:100`, Unraid's `nobody:users`) and writes with `UMASK` (default
  `0002`, so `0664`/`0775`). This applies to the vault, backups, mirror and the
  `ob` client install alike.

### Changed
- **Existing installs are migrated automatically.** On the first start after the
  update, ownership of `/config`, `/vault`, `/backup` and `/mirror` is corrected
  once; a marker in `/config` keeps later starts fast. Group write is added to
  the data volumes but never to `/config`, where `settings.json` stays `0600`.
  Private `0700` trees such as a restic repository keep their mode as well.
  Set `FIX_PERMISSIONS=false` to skip it and fix ownership by hand; the README
  carries a one-liner that works regardless of where the vault is mapped.
- New `PUID`, `PGID`, `UMASK` and `FIX_PERMISSIONS` variables, with defaults in
  the image itself so existing containers get the fix without editing their
  template. `PUID=0 PGID=0` restores the previous root behaviour.

## [0.5.6] - 2026-07-19

### Added
- **ntfy access token** for auth-protected ntfy servers, sent as a Bearer token
  (`NTFY_TOKEN` env or a masked field in the UI). Public topics still need no
  token. The token is never returned to the browser (the API reports only
  `tokenSet`); an empty field keeps the current token, and a "Clear saved token"
  option removes it (back to a public topic).

## [0.5.5] - 2026-07-19

### Fixed
- **All UI timestamps now follow the container timezone** (`TZ`, default
  `Europe/Zurich`). Previously "Last run" and log lines were stored as UTC while
  snapshot times were local, so they disagreed. Backup/restic `lastRun` and the
  sync/backup/restic log tails now use a local timestamp helper. `TZ` is set in
  the image and shown as a normal (non-advanced) field in the Unraid template.
  Machine logs (docker `stdout`) keep UTC ISO on purpose.

## [0.5.4] - 2026-07-19

### Changed
- **Interval-mode polish.** The sync badge now shows `syncing` during a run,
  `scheduled · next in Xm` between runs (interval mode), `running` (continuous),
  or `stopped`, instead of a blanket "running". The badge updates live via a
  lightweight `/api/sync/badge` endpoint (no subprocess). The normal
  connect/disconnect churn lines in the sync log are dimmed to reduce noise.

## [0.5.3] - 2026-07-18

### Fixed
- **Changing sync mode while running left sync stopped.** Applying a mode/interval
  change called stop then start back-to-back, but the continuous child had not yet
  exited, so the restart saw it as active and bailed, leaving sync off. `stopSync`
  now resolves only after the child has actually exited, and the settings handler
  (and restore/shutdown) await it before re-arming. Covered by a restart-race test.

## [0.5.2] - 2026-07-18

### Fixed
- **Dashboard showed the vault id for vaults linked before v0.5.1.** On boot the
  station now resolves the linked vault's friendly name from `sync-list-remote`
  (matching by id) and stores it, so existing links show the real name after a
  restart without re-linking. New links already store both id and name.

## [0.5.1] - 2026-07-18

### Added
- **Vault picker with names.** `sync-list-remote` output is parsed into a proper
  dropdown (name + region) instead of a raw text blob; the friendly vault name is
  stored and shown on the dashboard (previously it showed the raw id if that was
  entered). Falls back to the raw list + manual entry if the output format isn't
  recognized. Parser is unit-tested against the real CLI format.

## [0.5.0] - 2026-07-18

### Added
- **Configurable sync mode.** Choose *Continuous* (Obsidian's live
  `ob sync --continuous`, ~30s) or *Every N minutes* (a one-shot `ob sync` on a
  timer) in the Sync card. Persisted in settings; applied immediately when sync
  is running. New settings fields `sync.mode` / `sync.intervalMinutes`, exposed
  in `/api/state` and `/api/settings`.

### Changed
- Saving sync settings no longer starts sync if it was intentionally stopped
  (Codex P2). `startSync` re-arms correctly even while a one-shot interval run is
  still finishing, so a stop→start or mode change is never dropped (Codex P1).

## [0.4.2] - 2026-07-18

### Added
- Footer in the web UI with links to the GitHub repo and to open a problem or
  feature request.
- GitHub issue forms (`.github/ISSUE_TEMPLATE/`): a guided **Problem/Bug report**
  (version, deployment, steps, logs, features in use) and **Feature request**.
  The footer links deep-link straight to these templates. Blank issues disabled.

## [0.4.1] - 2026-07-18

### Added
- App logo (faceted gem) in the web UI header and as the browser favicon
  (`public/logo.svg`), replacing the plain gradient placeholder.

## [0.4.0] - 2026-07-18

Milestone 5: off-site backups (restic) + boot-noise fix.

### Added
- **Off-site backups via restic** (`RESTIC_REPOSITORY` + `RESTIC_PASSWORD`):
  encrypted backups of the vault to a local path or cloud backend (S3, B2, SFTP,
  …). Runs automatically after each local backup, prunes with `forget
  --keep-last` (same retention). New UI card: status, run-now, snapshot list,
  restore-to-staging. New API `/api/restic/{status,snapshots,run,restore,logs}`.
  Repo/credentials come only from env (never persisted). `restic` + CA certs are
  installed in the image; restic cache lives on `/config`.
- Unraid template gains `RESTIC_REPOSITORY` and masked `RESTIC_PASSWORD`.
- `unraid/CA-SUBMISSION.md`: steps + checklist to publish to Community Applications.

### Fixed
- **Boot notification noise**: a transient continuous-sync exit right after start
  (seen on the very first boot) no longer fires an error notification. Errors are
  reported only after repeated startup failures or a crash past a 20s grace
  window (`classifySyncExit`, unit-tested).

### Notes
- Planned (v0.5.0): configurable sync interval, currently `ob sync --continuous`
  polls ~every 30s; some users want e.g. every 5 min, which needs one-shot
  `ob sync` on a timer instead of `--continuous`.
- Cosmetic (deferred): the dashboard shows the vault identifier as entered; to
  map an ID to its display name we need a sample of `ob sync-list-remote` output.

## [0.3.2] - 2026-07-18

### Fixed
- **"Run backup now" (and other body-less POSTs) failed with 400 Bad Request.**
  The browser sends `Content-Type: application/json` even with no body; Fastify
  rejected the empty JSON body. Added a content-type parser that treats an empty
  body as `{}`, and the frontend now only sends the JSON header when there is a
  body. Affects backup run, sync start/stop, and logout.

## [0.3.1] - 2026-07-18

### Fixed
- **Obsidian login/sync failed with `unknown option '--json'`.** The real `ob`
  CLI (v0.0.x) has no `--json` flag and prints human-readable text. Reworked the
  wrapper to run commands without `--json` and treat output as text. Grounded
  every command against the actual `ob --help`.
- `sync-setup` used a non-existent `--encryption` flag. End-to-end encryption is
  selected by passing `--password`; also pass `--device-name` from settings.
- Vault selection no longer assumes a JSON list: the raw `sync-list-remote`
  output is shown and the vault name/ID is entered directly (format-agnostic).

### Changed
- Unraid template: default the WebUI **host** port to `8484` (container still
  listens on 8080), avoiding the common "port is already allocated" on 8080.

## [0.3.0] - 2026-07-18

Milestone 3 (Unraid packaging) + Milestone 4 (restore, notifications, mirror).

### Added
- **Restore**: restore any snapshot to a safe staging folder
  (`/config/restores/<snapshot>`), or directly over the live vault (destructive,
  requires confirmation; sync is stopped first). API:
  `/api/backup/restore-staging`, `/api/backup/restore-vault`.
- **ntfy notifications** (`notify.js`): optional push on successful backup and on
  backup/sync failures. Topic URL + toggles configurable in the web UI or via
  `NTFY_URL`.
- **Snapshot mirror** (`MIRROR=true`, `/mirror` volume): copies each new snapshot
  to a second destination and prunes it by the same retention. A simple,
  testable "off-box target"; full restic/cloud backends remain future work.
- Unraid Community Applications template (`unraid/obsidian-sync-station.xml`) +
  app icon; README install-on-Unraid section.
- New settings API: `GET/POST /api/settings` now also carries notify config.
- Tests for notify (mocked fetch), mirror copy+prune, restore-to-staging and
  restore-to-vault (incl. confirm + path-traversal guards).

### Changed
- Generalized nested-settings merge in `config.js` (backup + notify).
- Restoring over the live vault stops continuous sync and leaves it stopped for
  review, to avoid pushing an old state to the remote unintentionally.

## [0.2.0] - 2026-07-18

Milestone 2: local backups.

### Added
- Backup engine: scheduled `tar.gz` vault snapshots to the mapped `/backup`
  volume, gated by `BACKUP=true`. Cron schedule + retention (keep newest N),
  configurable in the web UI.
- Backup card in the UI (shown only when enabled): schedule/retention config,
  run-now, snapshot list, backup log, status badge.
- API: `/api/backup/status`, `/api/backup/list`, `/api/backup/run`,
  `/api/backup/config`, `/api/backup/logs`.
- Unit + integration test suite (`node --test`) covering auth, `ob` JSON
  parsing, config persistence, and backup (snapshot/retention/validation).

### Changed
- Overlap-safe backups (no concurrent snapshot), invalid-cron guarded.

## [0.1.0] - 2026-07-18

Milestone 1: sync via web UI.

### Added
- Node/Fastify backend that drives the official `obsidian-headless` (`ob`) client.
- Web UI in an Obsidian-inspired dark/purple theme:
  - First-run access-password setup and GUI sign-in (LAN-only by design).
  - Obsidian account login (email / password / MFA).
  - Remote vault selection with optional end-to-end decryption password.
  - Sync dashboard: start/stop, live status, log tail.
  - Settings: device name, sign out.
- Supervised continuous sync (`ob sync --continuous`) with auto-restart.
- Dockerfile + entrypoint that installs `obsidian-headless` from npm at runtime
  (never bundled, the package is proprietary/UNLICENSED, see NOTICE.md).
- `/api/health` endpoint and container HEALTHCHECK.
- docker-compose for local testing.

### Not yet included
- Backup engine (`BACKUP=true` toggle + snapshot options), Milestone 2.
- Unraid Community Applications template (XML) + GHCR release CI, Milestone 3.
