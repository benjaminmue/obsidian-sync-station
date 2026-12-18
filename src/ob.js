// Thin wrapper around Obsidian's official headless client (`ob`).
//
// The `ob` binary is proprietary Obsidian software (npm package
// `obsidian-headless`, published UNLICENSED). This project does NOT bundle or
// redistribute it. The container installs it from npm at runtime (see
// docker-entrypoint.sh). Here we only shell out to whatever `ob` is on PATH.

import { execFile, spawn } from "node:child_process";
import { OB_HOME, VAULT_DIR, loadSettings } from "./config.js";
import { lockHolder, RESTORE_VAULT } from "./lock.js";
import { createRingBuffer } from "./ringbuffer.js";
import { notifyError } from "./notify.js";
import { log } from "./logger.js";

const OB_BIN = process.env.OB_BIN || "ob";

// `ob` reads/writes its login state from HOME. Point it at the persistent
// config volume so a container restart keeps the session.
const childEnv = { ...process.env, HOME: OB_HOME };

// Every option value travels as one `--name=value` argument. As a separate
// argument, a value starting with "-" (a password, a vault name) depends on
// the CLI parser to not read it as an option; the joined form is unambiguous.
// ob's parser (commander) splits at the first "=", so "=" in the value is kept.
function flag(name, value) {
  return `--${name}=${value}`;
}

// Replaces every occurrence of the given secrets with ***. ob may echo a
// password back in an error message, and its output reaches the UI and the
// sync log.
export function redact(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) out = out.split(secret).join("***");
  }
  return out;
}

// What to show for a failed run. Never err.message: Node puts the full command
// line in it, and for login and sync-setup that includes --password.
function failureText(err, stdout, stderr) {
  if (stderr || stdout) return stderr || stdout;
  if (typeof err.code === "number") return `ob exited with code ${err.code}`;
  if (err.signal) return `ob was stopped by ${err.signal}`;
  return `ob could not be started (${err.code || "unknown error"})`;
}

// Starts `ob` and returns the child process together with a promise for its
// result, so a long one-shot sync can be terminated (see stopSync).
// The `ob` CLI (v0.0.x) prints human-readable text, there is no --json flag.
// The result carries the trimmed output as text; success is the exit code.
// Callers surface `text`/`error` to the UI and rely on `ok` for control flow.
function exec(args, secrets) {
  let proc;
  const done = new Promise((resolve) => {
    proc = execFile(OB_BIN, args, { env: childEnv, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, error: redact(failureText(err, stdout, stderr).trim(), secrets) });
      else resolve({ ok: true, text: redact((stdout || stderr || "").trim(), secrets) });
    });
  });
  return { proc, done };
}

function run(args, secrets) {
  return exec(args, secrets).done;
}

// `ob --version` spawns a Node process. /api/state is public and polled, so
// the answer is cached: "installed" for the life of the process (ob is only
// installed or replaced by the entrypoint before the server starts), "not
// installed" for a short while, so a client that appears later is noticed.
const NOT_INSTALLED_TTL_MS = 10_000;
let installedCache = null; // { installed, at }

export async function isInstalled() {
  if (installedCache && (installedCache.installed || Date.now() - installedCache.at < NOT_INSTALLED_TTL_MS)) {
    return installedCache.installed;
  }
  const { ok } = await run(["--version"]);
  installedCache = { installed: ok, at: Date.now() };
  return ok;
}

// On the first start after an upgrade, or after a Node.js ABI change, the
// entrypoint installs the pinned client in the background while the server is
// already up. Polls until it is there; false when the install did not finish
// in time (failed install, see /tmp/ob-install.log).
const INSTALL_POLL_MS = NOT_INSTALLED_TTL_MS;
const INSTALL_WAIT_MS = 30 * 60_000;

export async function waitUntilInstalled({
  pollMs = INSTALL_POLL_MS,
  timeoutMs = INSTALL_WAIT_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    if (await isInstalled()) return true;
    await sleep(pollMs);
  }
  return isInstalled();
}

export function login({ email, password, mfa }) {
  const args = ["login", flag("email", email), flag("password", password)];
  if (mfa) args.push(flag("mfa", mfa));
  return run(args, [password, mfa]);
}

export function logout() {
  return run(["logout"]);
}

// Parse `ob sync-list-remote` output. Each vault line looks like:
//   <id>  "<name>"  (<region>)
// Header/blank lines are ignored. Returns [] if nothing matches (caller then
// falls back to showing the raw text + manual entry).
export function parseVaultList(text) {
  const vaults = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*(\S+)\s+"([^"]*)"(?:\s*\(([^)]*)\))?\s*$/);
    if (m) vaults.push({ id: m[1], name: m[2], region: m[3] || "" });
  }
  return vaults;
}

export async function listRemote() {
  const res = await run(["sync-list-remote"]);
  if (!res.ok) return res;
  return { ok: true, text: res.text, vaults: parseVaultList(res.text) };
}

export function setup({ vault, encryption, password, deviceName }) {
  // End-to-end encryption is selected by providing the password; there is no
  // separate --encryption flag. Fail fast if E2E was chosen without a password,
  // so we never link a vault as "standard" while persisting "end-to-end".
  if (encryption === "end-to-end" && !password) {
    return Promise.resolve({ ok: false, error: "encryption-password-required" });
  }
  const args = ["sync-setup", flag("vault", vault), flag("path", VAULT_DIR)];
  if (encryption === "end-to-end") args.push(flag("password", password));
  if (deviceName) args.push(flag("device-name", deviceName));
  return run(args, [password]);
}

export function status() {
  return run(["sync-status", flag("path", VAULT_DIR)]);
}

// --- Continuous sync supervision -------------------------------------------

let child = null;
let restartTimer = null;
let graceTimer = null;
let intervalTimer = null; // interval-mode scheduler
let oneShot = null; // the interval-mode `ob sync` child while one is in progress
let nextRunAt = 0; // epoch ms of the next scheduled interval run (0 = none)
let activeMinutes = 0; // interval of the running scheduler (0 = none)
let wantRunning = false;
let startedAt = 0;
let quickFailures = 0;
const STARTUP_GRACE_MS = 20000; // an exit within this window counts as a startup blip
const QUICK_FAIL_LIMIT = 3; // notify only if startup keeps failing this many times
const logBuffer = createRingBuffer(400);
const pushLog = (line) => logBuffer.push(line);

// --- Permission diagnostics -------------------------------------------------

// `ob` aborts the whole sync run when a single file cannot be written, and the
// only trace is a Node stack trace in the log. That happens when something wrote
// into the vault as another user (a root-era container, a host-side copy, a
// neighbouring container), leaving files this process may not touch. Recognise
// that case so the UI can name the file and the fix instead of showing a stack.
// Pure so it can be unit-tested.
export function parsePermissionError(text) {
  const paths = [];
  // Node quotes the path but does not escape quotes inside it, and Obsidian note
  // names routinely contain apostrophes. So match greedily up to the last quote
  // on the line: "Bob's note.md" survives, and a trailing " {" does no harm.
  const re = /\b(?:EACCES|EPERM)\b[^\n]*?permission denied[^\n]*?'(.+)'[^']*$/gm;
  for (const m of String(text).matchAll(re)) {
    if (!paths.includes(m[1])) paths.push(m[1]);
  }
  return paths.length ? { paths } : null;
}

// Last detected permission problem, or null. Cleared by the next clean sync.
let permissionIssue = null;

export function syncPermissionIssue() {
  return permissionIssue;
}

// Record and report a permission problem. Returns true when the text was one, so
// callers know the failure is already covered and must not raise a second, more
// generic alert. Both sync modes funnel through here, and the same file set is
// only reported once: the problem persists until someone fixes it on the host,
// and a scheduler retrying every few minutes must not flood log or ntfy.
function notePermissionIssue(text) {
  const found = parsePermissionError(text);
  if (!found) return false;
  const key = found.paths.join("|");
  if (permissionIssue?.key === key) return true;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const owner = uid === null ? null : `${uid}:${process.getgid()}`;
  permissionIssue = { key, paths: found.paths, owner, at: new Date().toISOString() };
  const more = found.paths.length > 1 ? ` (and ${found.paths.length - 1} more)` : "";
  // Deliberately not phrased as "wrong owner": a read-only mount or a too narrow
  // mode produce the same EACCES, and pointing at the wrong fix costs more than
  // naming both causes.
  pushLog(
    `[station] permission denied writing ${found.paths[0]}${more}, the whole sync run aborts. ` +
      `This process runs as ${owner ?? "an unprivileged user"}; usually those files belong ` +
      "to someone else, otherwise the volume is mounted read-only or the mode is too narrow.",
  );
  log.warn("sync blocked by file permissions", { paths: found.paths, owner });
  notifyError("Sync blocked, cannot write " + found.paths[0]);
  return true;
}

// `ob` writes to stdout/stderr in arbitrary chunks, so a stack trace can arrive
// split mid-line. The permission pattern lives on a single line, so feeding the
// detector complete lines is enough; the trailing partial is held until the rest
// shows up. The log itself keeps receiving the raw chunk, unchanged.
export function createLineSplitter() {
  let rest = "";
  return {
    push(chunk) {
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop() ?? "";
      return lines;
    },
    // Whatever never got its newline, e.g. because the process exited.
    flush() {
      const last = rest;
      rest = "";
      return last ? [last] : [];
    },
  };
}

// One line of continuous-mode output; true when it reported a permission problem.
// A completed pass is the only signal that a previously blocked file went
// through, since continuous mode has no per-run exit code to check.
function inspectSyncLine(line) {
  if (/fully synced/i.test(line)) permissionIssue = null;
  return notePermissionIssue(line);
}

// Decide whether a sync exit warrants an error notification. A single transient
// exit right after start (common on boot) is suppressed; a crash after running a
// while, or repeated startup failures, notify. Pure so it can be unit-tested.
export function classifySyncExit(uptimeMs, priorQuickFailures) {
  if (uptimeMs >= STARTUP_GRACE_MS) return { notify: true, quickFailures: 0 };
  const next = priorQuickFailures + 1;
  return { notify: next >= QUICK_FAIL_LIMIT, quickFailures: next };
}

export function syncLogs() {
  return logBuffer.list();
}

// "Something is syncing right now", includes a transient one-shot run. Used for
// UI status.
export function syncRunning() {
  return Boolean((child && child.exitCode === null) || intervalTimer || oneShot);
}

// "A scheduler/child is active", excludes a transient one-shot. Used to decide
// whether startSync should (re)arm; a lingering one-shot must not block a
// restart or a mode change.
function syncActive() {
  return Boolean((child && child.exitCode === null) || intervalTimer);
}

// A sync operation is happening right now (continuous child connected, or an
// interval one-shot in progress), distinct from the scheduler merely being armed.
export function syncBusy() {
  return Boolean(oneShot || (child && child.exitCode === null));
}

// Epoch ms of the next scheduled interval run, or null (continuous / stopped).
export function syncNextRunAt() {
  return syncMode() === "interval" && intervalTimer ? nextRunAt : null;
}

export function syncMode() {
  return loadSettings().sync?.mode === "interval" ? "interval" : "continuous";
}

export function startSync() {
  // Guard on syncActive (not syncRunning): a lingering one-shot from a previous
  // interval run must not block re-arming after a stop or a mode change.
  if (syncActive()) return { ok: true, alreadyRunning: true };
  if (lockHolder() === RESTORE_VAULT) return { ok: false, error: "busy", busyWith: RESTORE_VAULT };
  wantRunning = true;
  if (syncMode() === "interval") return startInterval();
  return startContinuous();
}

// Interval mode: run a one-shot `ob sync` now and then every N minutes.
async function runOnce() {
  if (oneShot) return;
  pushLog("[station] running one-shot sync");
  const { proc, done } = exec(["sync", flag("path", VAULT_DIR)]);
  oneShot = proc;
  const res = await done;
  oneShot = null;
  if (res.ok) {
    pushLog(res.text || "[station] sync complete");
    permissionIssue = null;
  } else if (!wantRunning) {
    // stopSync terminated this run on purpose; not a failure worth an alert.
    pushLog("[station] one-shot sync stopped");
  } else {
    pushLog("[station] sync failed: " + res.error);
    if (!notePermissionIssue(res.error)) {
      // Whatever went wrong now is the live problem; a permission issue recorded
      // earlier must not keep the dashboard blaming a file that may already be
      // fixed, nor keep suppressing other alerts.
      permissionIssue = null;
      notifyError("Sync failed: " + res.error);
    }
  }
}

// setInterval treats a delay above 2^31-1 ms (about 24.8 days) as 1 ms, so an
// oversized interval in a hand-edited settings.json (read once at start; the
// settings API never stores one) would start one-shot syncs back to back.
export const MAX_INTERVAL_MINUTES = 1440;
/**
 * Interval sync period in whole minutes, as the scheduler uses it.
 * @param {unknown} value stored `sync.intervalMinutes`; only numbers and numeric
 *   strings count (Number() on a hand-written object such as {"toString": null}
 *   throws, and /api/state calls this on every request)
 * @returns {number} 5 for a missing, zero, non-numeric or non-finite value;
 *   otherwise rounded and clamped to 1-MAX_INTERVAL_MINUTES, so 0.4 gives 1
 */
export function intervalMinutes(value) {
  const n = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n === 0) return 5;
  return Math.min(MAX_INTERVAL_MINUTES, Math.max(1, Math.round(n)));
}

/**
 * Interval of the running interval scheduler. It differs from the saved value
 * when that value was normalized at start (50000 runs as 1440) or changed by a
 * saveSettings() that did not re-arm the timer (settings are cached in the
 * process); the settings route compares against it.
 * @returns {number|null} minutes the armed timer uses, or null when none runs
 */
export function activeIntervalMinutes() {
  return intervalTimer ? activeMinutes : null;
}

function startInterval() {
  const minutes = intervalMinutes(loadSettings().sync?.intervalMinutes);
  const ms = minutes * 60000;
  activeMinutes = minutes;
  pushLog(`[station] interval sync every ${minutes} min`);
  runOnce(); // run immediately, then on the interval
  nextRunAt = Date.now() + ms;
  intervalTimer = setInterval(() => {
    runOnce();
    nextRunAt = Date.now() + ms;
  }, ms);
  return { ok: true };
}

// Continuous mode: ob's own long-running watcher, supervised with restart.
function startContinuous() {
  startedAt = Date.now();
  child = spawn(OB_BIN, ["sync", flag("path", VAULT_DIR), "--continuous"], {
    env: childEnv,
  });
  // Once a run stays healthy past the grace window, clear the startup-failure
  // counter so an unrelated blip much later isn't treated as a repeat failure.
  graceTimer = setTimeout(() => {
    quickFailures = 0;
  }, STARTUP_GRACE_MS);
  if (graceTimer.unref) graceTimer.unref();
  pushLog(`[station] continuous sync started (pid ${child.pid})`);
  // One splitter per stream: stdout and stderr are interleaved, and sharing a
  // single trailing fragment would glue halves of two different lines together.
  const splitters = { out: createLineSplitter(), err: createLineSplitter() };
  let sawPermissionError = false;
  const onOutput = (which) => (d) => {
    const text = d.toString();
    pushLog(text);
    for (const line of splitters[which].push(text)) {
      if (inspectSyncLine(line)) sawPermissionError = true;
    }
  };
  child.stdout.on("data", onOutput("out"));
  child.stderr.on("data", onOutput("err"));
  child.on("exit", (code, signal) => {
    for (const s of Object.values(splitters)) {
      for (const line of s.flush()) if (inspectSyncLine(line)) sawPermissionError = true;
    }
    // This run said nothing about permissions, so a problem recorded by an
    // earlier run is stale and must not outlive it.
    if (!sawPermissionError) permissionIssue = null;
    pushLog(`[station] sync exited (code=${code} signal=${signal})`);
    log.warn("sync exited", { code, signal });
    const uptime = Date.now() - startedAt;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    child = null;
    // Supervised restart with a fixed backoff, unless a stop was requested.
    if (wantRunning) {
      const verdict = classifySyncExit(uptime, quickFailures);
      quickFailures = verdict.quickFailures;
      // A permission problem already sent its own, far more useful alert, and it
      // persists until someone fixes it on the host. Restart, but stay quiet.
      if (verdict.notify && !permissionIssue) {
        notifyError(`Continuous sync exited (code=${code} signal=${signal}, up ${Math.round(uptime / 1000)}s); restarting.`);
      }
      restartTimer = setTimeout(() => startSync(), 5000);
    }
  });
  return { ok: true };
}

// Ends a child process and resolves once it has exited. Bounded: SIGKILL
// after a grace period, and always resolve so a wedged child can never hang
// /api/settings, restore, stop, or shutdown.
function terminate(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(failsafe);
      resolve();
    };
    const killTimer = setTimeout(() => proc.kill("SIGKILL"), 5000);
    const failsafe = setTimeout(done, 8000);
    if (killTimer.unref) killTimer.unref();
    if (failsafe.unref) failsafe.unref();
    proc.once("exit", done);
    proc.kill("SIGTERM");
  });
}

export async function stopSync() {
  wantRunning = false;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (graceTimer) {
    clearTimeout(graceTimer);
    graceTimer = null;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
  nextRunAt = 0;
  activeMinutes = 0;
  // Resolve only once both the continuous child and an in-flight interval
  // one-shot have actually exited. A caller that restarts (a mode change)
  // must not race a still-alive process, and a restore into the vault must
  // not run while a sync could still push deletions to the remote.
  const procs = [child, oneShot].filter((p) => p && p.exitCode === null && p.signalCode === null);
  if (procs.length) pushLog("[station] stop requested");
  await Promise.all(procs.map(terminate));
  return { ok: true };
}
