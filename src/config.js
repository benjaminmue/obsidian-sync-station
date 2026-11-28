// Persistent configuration and paths.
//
// Everything the station remembers lives under CONFIG_DIR (mapped to the Unraid
// appdata volume in production). The official `ob` client keeps its own login
// state in HOME, so we point HOME at CONFIG_DIR/ob-home for the child processes.

import {
  readFileSync,
  mkdirSync,
  existsSync,
  copyFileSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { log } from "./logger.js";

export const CONFIG_DIR = process.env.CONFIG_DIR || "/config";
export const VAULT_DIR = process.env.VAULT_DIR || "/vault";
export const BACKUP_DIR = process.env.BACKUP_DIR || "/backup";
export const OB_HOME = join(CONFIG_DIR, "ob-home");
export const RESTORE_DIR = join(CONFIG_DIR, "restores");

export const BACKUP_ENABLED = String(process.env.BACKUP || "false").toLowerCase() === "true";
export const MIRROR_ENABLED = String(process.env.MIRROR || "false").toLowerCase() === "true";
export const MIRROR_DIR = process.env.MIRROR_DIR || "/mirror";
export const WEBUI_PORT = Number(process.env.WEBUI_PORT || 8080);

// Reverse proxies whose X-Forwarded-* headers are honoured (HTTPS detection for
// the Secure cookie, forwarded host for the origin check). Comma-separated IPs
// or CIDRs, e.g. "172.17.0.1" or "10.0.0.5,10.0.1.0/24". Unset: no proxy is
// trusted and the headers are ignored, which is right for direct LAN access.
export function parseTrustedProxies(value) {
  const list = String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return list.length > 0 ? list : false;
}
export const TRUSTED_PROXIES = parseTrustedProxies(process.env.TRUSTED_PROXIES);

const SETTINGS_FILE = join(CONFIG_DIR, "settings.json");

// Nested settings objects that get a deep (one level) merge with defaults.
const NESTED_KEYS = ["backup", "notify", "sync"];

const DEFAULTS = {
  guiPasswordHash: null, // scrypt hash; null = first-run setup needed
  cookieSecret: null, // generated once
  deviceName: process.env.DEVICE_NAME || "obsidian-sync-station",
  vaultLinked: false,
  vaultName: null,
  vaultId: null, // the id/name passed to sync-setup; used to resolve the display name
  encryption: "standard", // "standard" | "end-to-end"
  autoStartSync: true, // start sync on boot once linked
  sync: {
    mode: "continuous", // "continuous" (ob --continuous) | "interval" (one-shot every N min)
    intervalMinutes: 5,
  },
  backup: {
    schedule: "0 3 * * *", // daily 03:00
    retention: 7,
  },
  notify: {
    url: process.env.NTFY_URL || "", // ntfy topic URL, e.g. https://ntfy.example.com/obsidian
    token: process.env.NTFY_TOKEN || "", // optional ntfy access token (Bearer) for protected servers
    onBackup: true, // notify on successful backup
    onError: true, // notify on backup/sync failure
  },
};

let cache = null;
// True when settings.json exists but cannot be parsed. See loadSettings().
let unreadable = false;

export function ensureDirs() {
  for (const dir of [CONFIG_DIR, OB_HOME, VAULT_DIR, RESTORE_DIR]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  if (BACKUP_ENABLED && !existsSync(BACKUP_DIR)) mkdirSync(BACKUP_DIR, { recursive: true });
  if (MIRROR_ENABLED && !existsSync(MIRROR_DIR)) mkdirSync(MIRROR_DIR, { recursive: true });
}

// Reads settings.json. A missing file means first run. A file that exists but
// does not parse must NOT turn into defaults: that would drop the password hash
// and reopen the first-run setup to anyone on the network. Instead the station
// fails closed: it keeps a copy of the file for the user, runs on in-memory
// defaults so the UI can explain the problem, and refuses to write (see
// saveSettings), so the broken file is never replaced by defaults either.
export function loadSettings() {
  if (cache) return cache;
  let stored = {};
  if (existsSync(SETTINGS_FILE)) {
    try {
      stored = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
      if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw new Error("not a JSON object");
    } catch (err) {
      unreadable = true;
      stored = {};
      const copy = `${SETTINGS_FILE}.corrupt-${Date.now()}`;
      try {
        copyFileSync(SETTINGS_FILE, copy);
      } catch {
        /* the original stays in place anyway; the copy is only a convenience */
      }
      log.error("settings.json is unreadable; setup, sign-in and settings changes are disabled until it is fixed", {
        error: err.message,
        copy,
      });
    }
  }
  cache = { ...DEFAULTS, ...stored };
  for (const key of NESTED_KEYS) {
    cache[key] = { ...DEFAULTS[key], ...(stored[key] || {}) };
  }
  return cache;
}

export function settingsUnreadable() {
  loadSettings();
  return unreadable;
}

// Write to a temp file and rename it over settings.json. rename is atomic on
// the same file system, so a crash or a full disk mid-write leaves either the
// old or the new file, never a truncated one (which loadSettings would then
// have to treat as unreadable).
function writeAtomic(file, data) {
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

export function saveSettings(patch) {
  const current = loadSettings();
  if (unreadable) {
    throw Object.assign(new Error("settings.json is unreadable, refusing to overwrite it"), { code: "SETTINGS_UNREADABLE" });
  }
  const next = { ...current, ...patch };
  for (const key of NESTED_KEYS) {
    if (patch[key]) next[key] = { ...current[key], ...patch[key] };
  }
  writeAtomic(SETTINGS_FILE, JSON.stringify(next, null, 2));
  cache = next;
  return next;
}
