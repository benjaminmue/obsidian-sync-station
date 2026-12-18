// Tests for docker-entrypoint.sh: the privilege drop and the one-time ownership
// migration that fixes root-owned vaults left behind by <= 0.5.6.
//
// The script is run with a stubbed PATH, so `id`, `gosu`, `chown`, `chmod`,
// `npm` and `node` only record their arguments instead of touching the host.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ENTRYPOINT = fileURLToPath(new URL("../docker-entrypoint.sh", import.meta.url));
// The manifest the image ships in /app/ob-client.
const OB_CLIENT_SRC = fileURLToPath(new URL("../ob-client", import.meta.url));

// Build a sandbox: stub binaries that append their argv to a trace file, plus
// empty config/vault/backup/mirror directories.
function sandbox({ uid = "0" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "oss-entrypoint-"));
  const bin = join(root, "bin");
  const trace = join(root, "trace.log");
  mkdirSync(bin);
  for (const dir of ["config", "vault", "backup", "mirror"]) mkdirSync(join(root, dir));

  const stub = (name, body) => {
    const p = join(bin, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
  };
  // `id -u` decides whether we are root; `id -g` is only read in the non-root path.
  stub("id", `case "$1" in -u) echo ${uid} ;; -g) echo 1000 ;; esac`);
  // `env` is stubbed too, so a gosu-wrapped call is recorded as one line.
  for (const name of ["gosu", "chown", "chmod", "npm", "env"]) {
    stub(name, `echo "${name} $*" >> "${trace}"\nexit 0`);
  }
  // `node -p process.versions.modules` answers with the ABI of the image's Node.
  stub("node", `case "$1" in -p) echo 147 ;; *) echo "node $*" >> "${trace}" ;; esac`);
  // `ob` must be absent so the npm install path is exercised.
  return { root, bin, trace };
}

function run(sb, env = {}) {
  execFileSync("sh", [ENTRYPOINT], {
    env: {
      PATH: `${sb.bin}:/usr/bin:/bin`,
      CONFIG_DIR: join(sb.root, "config"),
      VAULT_DIR: join(sb.root, "vault"),
      BACKUP_DIR: join(sb.root, "backup"),
      MIRROR_DIR: join(sb.root, "mirror"),
      OB_CLIENT_SRC,
      ...env,
    },
    encoding: "utf8",
    timeout: 20000,
  });
  return existsSync(sb.trace) ? readFileSync(sb.trace, "utf8") : "";
}

test("drops privileges to PUID:PGID before starting the server", () => {
  const sb = sandbox();
  const trace = run(sb);
  assert.match(trace, /gosu 99:100 env HOME=\S+ node src\/server\.js/);
});

test("PUID/PGID are configurable", () => {
  const sb = sandbox();
  const trace = run(sb, { PUID: "1000", PGID: "1000" });
  assert.match(trace, /gosu 1000:1000 env HOME=\S+ node/);
  assert.match(trace, /chown -R 1000:1000/);
});

test("migrates ownership of vault, backup and mirror", () => {
  const sb = sandbox();
  const trace = run(sb);
  for (const dir of ["vault", "backup", "mirror"]) {
    assert.match(trace, new RegExp(`chown -R 99:100 \\S*/${dir}`), `chown missing for ${dir}`);
    assert.match(trace, new RegExp(`chmod g\\+w \\S*/${dir}`), `chmod missing for ${dir}`);
  }
});

test("chowns config but never widens its permissions (settings.json is 0600)", () => {
  const sb = sandbox();
  const trace = run(sb);
  assert.match(trace, /chown -R 99:100 \S*\/config/);
  assert.doesNotMatch(trace, /chmod g\+w \S*\/config(\s|$)/);
});

test("leaves private 0700 trees alone (a restic repo must not become group-readable)", () => {
  const sb = sandbox();
  const priv = join(sb.root, "backup", "restic");
  mkdirSync(priv, { mode: 0o700 });
  chmodSync(priv, 0o700); // mkdir mode is umask-dependent, force it
  const trace = run(sb);
  assert.match(trace, /chmod g\+w \S*\/backup/); // the backup dir itself is touched
  assert.doesNotMatch(trace, /chmod g\+w [^\n]*\/restic/);
});

test("migration runs once, then a tree without drift keeps later starts fast", () => {
  // PUID is the uid that actually owns the sandbox, so the drift probe finds
  // nothing and the second start must not touch ownership at all.
  const uid = String(process.getuid());
  const gid = String(process.getgid());
  const sb = sandbox();
  run(sb, { PUID: uid, PGID: gid });
  assert.ok(existsSync(join(sb.root, "config", `.permissions-${uid}-${gid}`)), "marker not written");
  writeFileSync(sb.trace, "");
  const second = run(sb, { PUID: uid, PGID: gid });
  assert.doesNotMatch(second, /chown/);
  assert.doesNotMatch(second, /chmod/);
  assert.match(second, new RegExp(`gosu ${uid}:${gid} env HOME=\\S+ node`));
});

test("repairs ownership that drifted in after the migration", () => {
  // The marker is present, but the tree is not owned by PUID (as happens after a
  // rollback to a root-era image or a host-side copy). `ob` aborts the entire
  // sync run on one such file, so the drift has to be repaired despite the marker.
  const sb = sandbox();
  writeFileSync(join(sb.root, "config", ".permissions-99-100"), "");
  const trace = run(sb);
  // Targeted repair, not a second full pass: no -R, and scoped by owner.
  assert.match(trace, /chown 99:100 \S*\/vault/);
  assert.doesNotMatch(trace, /chown -R/);
});

test("drift repair never widens permissions inside config", () => {
  // settings.json holds the GUI password hash and the ntfy token at 0600.
  const sb = sandbox();
  writeFileSync(join(sb.root, "config", ".permissions-99-100"), "");
  const trace = run(sb);
  assert.match(trace, /chown 99:100 \S*\/config/);
  assert.doesNotMatch(trace, /chmod g\+w \S*\/config/);
});

test("drift repair leaves private 0700 trees alone", () => {
  const sb = sandbox();
  writeFileSync(join(sb.root, "config", ".permissions-99-100"), "");
  const priv = join(sb.root, "backup", "restic");
  mkdirSync(priv, { mode: 0o700 });
  chmodSync(priv, 0o700);
  const trace = run(sb, { BACKUP: "true" });
  assert.match(trace, /chown 99:100 \S*\/backup/); // the volume is in scope
  assert.doesNotMatch(trace, /chmod g\+w [^\n]*\/restic/);
});

test("the drift probe ignores our own marker, but would see a real file", () => {
  // Every 0.6.0 install carries this marker and on some it ended up root-owned.
  // It is bookkeeping, not data, so it must not be named as the blocking file.
  // Foreign ownership cannot be created without root, so this exercises the find
  // expression the probe uses, with a uid nothing in the sandbox belongs to.
  const dir = mkdtempSync(join(tmpdir(), "oss-marker-"));
  writeFileSync(join(dir, ".permissions-99-100"), "");
  const probe = (extra) =>
    execFileSync("find", [dir, "-mindepth", "1", "!", "-user", "4242", ...extra, "-print", "-quit"], {
      encoding: "utf8",
    }).trim();
  const skip = ["!", "-path", join(dir, ".permissions-*")];
  assert.equal(probe(skip), "", "the marker must be skipped");
  assert.notEqual(probe([]), "", "without the filter the marker would be the first hit");
  writeFileSync(join(dir, "note.md"), "");
  assert.match(probe(skip), /note\.md$/, "a real file must still be found");
});

test("a vault file named like the marker is still seen as drift", () => {
  // The exclusion is bound to CONFIG_DIR; the same basename in the vault must not
  // inherit it, or real drift on that file would go unrepaired forever.
  const cfg = mkdtempSync(join(tmpdir(), "oss-cfg-"));
  const vault = mkdtempSync(join(tmpdir(), "oss-vlt-"));
  writeFileSync(join(vault, ".permissions-note.md"), "");
  const hit = execFileSync(
    "find", [vault, "-mindepth", "1", "!", "-user", "4242", "!", "-path", join(cfg, ".permissions-*"), "-print", "-quit"],
    { encoding: "utf8" },
  ).trim();
  assert.match(hit, /\.permissions-note\.md$/);
});

test("the drift probe skips volumes this container does not manage", () => {
  // A mapped but disabled backup or mirror share holds nothing `ob` syncs, so a
  // foreign owner there must not be scanned or rewritten on every start.
  const sb = sandbox();
  writeFileSync(join(sb.root, "config", ".permissions-99-100"), "");
  const trace = run(sb, { BACKUP: "false", MIRROR: "false" });
  assert.match(trace, /chown 99:100 \S*\/vault/);
  assert.doesNotMatch(trace, /chown \S*\/backup|chown 99:100 \S*\/backup/);
  assert.doesNotMatch(trace, /chown 99:100 \S*\/mirror/);
});

test("the drift probe covers backup and mirror when they are enabled", () => {
  const sb = sandbox();
  writeFileSync(join(sb.root, "config", ".permissions-99-100"), "");
  const trace = run(sb, { BACKUP: "true", MIRROR: "true" });
  assert.match(trace, /chown 99:100 \S*\/backup/);
  assert.match(trace, /chown 99:100 \S*\/mirror/);
});

test("FIX_PERMISSIONS=false also skips the drift repair", () => {
  const sb = sandbox();
  writeFileSync(join(sb.root, "config", ".permissions-99-100"), "");
  const trace = run(sb, { FIX_PERMISSIONS: "false" });
  assert.doesNotMatch(trace, /chown/);
  assert.match(trace, /gosu 99:100 env HOME=\S+ node/);
});

test("FIX_PERMISSIONS=false skips the migration entirely", () => {
  const sb = sandbox();
  const trace = run(sb, { FIX_PERMISSIONS: "false" });
  assert.doesNotMatch(trace, /chown/);
  assert.match(trace, /gosu 99:100 env HOME=\S+ node/);
});

test("PUID=0 PGID=0 keeps the pre-0.6 root behaviour without touching ownership", () => {
  const sb = sandbox();
  const trace = run(sb, { PUID: "0", PGID: "0" });
  assert.doesNotMatch(trace, /chown/);
  assert.doesNotMatch(trace, /chmod/);
  assert.match(trace, /gosu 0:0 env HOME=\S+ node/);
});

test("honours an externally supplied --user instead of calling gosu", () => {
  const sb = sandbox({ uid: "1000" });
  const trace = run(sb);
  assert.doesNotMatch(trace, /gosu/);
  assert.doesNotMatch(trace, /chown/); // not root, cannot migrate
  assert.match(trace, /^env HOME=\S+ node src\/server\.js/m);
});

test("installs the pinned ob client as the target user, not as root", () => {
  const sb = sandbox();
  const trace = run(sb);
  assert.match(trace, /gosu 99:100 mkdir -p \S+\/config\/ob-client/);
  assert.match(trace, /gosu 99:100 cp \S+\/package\.json \S+\/package-lock\.json \S+\/config\/ob-client\//);
  assert.match(trace, /gosu 99:100 env HOME=\S+ npm ci --prefix \S+\/config\/ob-client /);
  // Never the unpinned global install of <= 0.6.8.
  assert.doesNotMatch(trace, /npm install/);
});

test("the ob client manifest pins one exact version, matching its lockfile", () => {
  const pkg = JSON.parse(readFileSync(join(OB_CLIENT_SRC, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(OB_CLIENT_SRC, "package-lock.json"), "utf8"));
  const pinned = pkg.dependencies["obsidian-headless"];
  assert.match(pinned, /^\d+\.\d+\.\d+$/, "a range would let a fresh container pick another version");
  assert.deepEqual(Object.keys(pkg.dependencies), ["obsidian-headless"]);
  assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies, "lockfile out of sync, run npm install in ob-client");
  assert.equal(lock.packages["node_modules/obsidian-headless"].version, pinned);
});

// An `ob` install left in the config volume by an earlier start: the given
// lockfile content and the Node ABI it was recorded under (null: no record).
function installedOb(sb, { abi = "147", lock = readFileSync(join(OB_CLIENT_SRC, "package-lock.json"), "utf8") } = {}) {
  const dir = join(sb.root, "config", "ob-client");
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "ob"), "#!/bin/sh\n");
  chmodSync(join(dir, "node_modules", ".bin", "ob"), 0o755);
  writeFileSync(join(dir, "package-lock.json"), lock);
  if (abi) writeFileSync(join(dir, ".installed-abi"), `${abi}\n`);
  return dir;
}

test("keeps an ob install that matches the pinned lockfile and the Node ABI", () => {
  const sb = sandbox();
  const dir = installedOb(sb);
  const trace = run(sb);
  assert.doesNotMatch(trace, /npm ci/);
  assert.ok(existsSync(join(dir, ".installed-abi")));
});

test("reinstalls ob when the image pins another version", () => {
  const sb = sandbox();
  const dir = installedOb(sb, { lock: '{"lockfileVersion":3,"packages":{}}\n' });
  const trace = run(sb);
  assert.match(trace, /gosu 99:100 env HOME=\S+ npm ci --prefix \S+\/config\/ob-client /);
  // Dropped before the install starts, so an interrupted install is redone.
  assert.ok(!existsSync(join(dir, ".installed-abi")));
});

test("reinstalls ob after a Node major upgrade (stale native modules)", () => {
  // 0.6.5 moved the image from Node 22 (ABI 127) to 26 (ABI 147); the persisted
  // better-sqlite3 then failed with ERR_DLOPEN_FAILED on every sync.
  const sb = sandbox();
  installedOb(sb, { abi: "127" });
  const trace = run(sb);
  assert.match(trace, /gosu 99:100 env HOME=\S+ npm ci --prefix \S+\/config\/ob-client /);
});

test("reinstalls ob when no successful install was recorded", () => {
  const sb = sandbox();
  installedOb(sb, { abi: null });
  const trace = run(sb);
  assert.match(trace, /npm ci --prefix/);
});

test("removes the unpinned global install of <= 0.6.8", () => {
  const sb = sandbox();
  const legacy = join(sb.root, "config", "npm-global");
  mkdirSync(join(legacy, "lib", "node_modules", "obsidian-headless"), { recursive: true });
  mkdirSync(join(legacy, "bin"), { recursive: true });
  writeFileSync(join(legacy, "bin", "ob"), "#!/bin/sh\n");
  writeFileSync(join(legacy, ".node-abi"), "147\n");
  const trace = run(sb);
  assert.ok(!existsSync(legacy));
  assert.match(trace, /npm ci --prefix/);
});

test("copies the manifest and records the Node ABI after a successful install", async () => {
  // Non-root, so mkdir, cp and the record run directly instead of through the gosu stub.
  const sb = sandbox({ uid: "1000" });
  const trace = run(sb);
  assert.match(trace, /^env HOME=\S+ npm ci --prefix \S+\/config\/ob-client /m);
  const dir = join(sb.root, "config", "ob-client");
  const record = join(dir, ".installed-abi");
  for (let i = 0; i < 50 && !existsSync(record); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(readFileSync(record, "utf8"), "147\n");
  for (const file of ["package.json", "package-lock.json"]) {
    assert.equal(readFileSync(join(dir, file), "utf8"), readFileSync(join(OB_CLIENT_SRC, file), "utf8"));
  }
});
