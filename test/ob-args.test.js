import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Option values go to `ob` as one `--name=value` argument each, so a value that
// starts with "-" can never be read as an option. The fake ob writes its argv,
// one argument per line, and succeeds.
const dir = mkdtempSync(join(tmpdir(), "oss-args-"));
process.env.CONFIG_DIR = join(dir, "config");
process.env.VAULT_DIR = join(dir, "vault");
const argvFile = join(dir, "argv");
const fakeOb = join(dir, "fake-ob");
writeFileSync(fakeOb, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\n`, { mode: 0o755 });
process.env.OB_BIN = fakeOb;

const ob = await import("../src/ob.js");
const VAULT_DIR = process.env.VAULT_DIR;
const argv = () => readFileSync(argvFile, "utf8").split("\n").slice(0, -1);

after(() => rmSync(dir, { recursive: true, force: true }));

test("login passes every value joined to its option", async () => {
  assert.equal((await ob.login({ email: "me@example.com", password: "-p=w d", mfa: "--json" })).ok, true);
  assert.deepEqual(argv(), ["login", "--email=me@example.com", "--password=-p=w d", "--mfa=--json"]);
});

test("login without MFA sends no --mfa", async () => {
  await ob.login({ email: "me@example.com", password: "pw" });
  assert.deepEqual(argv(), ["login", "--email=me@example.com", "--password=pw"]);
});

test("sync-setup passes vault, path, password and device name joined", async () => {
  await ob.setup({ vault: "-vault", encryption: "end-to-end", password: "--path=/etc", deviceName: "-n" });
  assert.deepEqual(argv(), [
    "sync-setup",
    "--vault=-vault",
    `--path=${VAULT_DIR}`,
    "--password=--path=/etc",
    "--device-name=-n",
  ]);
});

test("standard encryption sends no password", async () => {
  await ob.setup({ vault: "MyVault", encryption: "standard", password: "ignored" });
  assert.deepEqual(argv(), ["sync-setup", "--vault=MyVault", `--path=${VAULT_DIR}`]);
});

test("sync-status passes the vault path joined", async () => {
  await ob.status();
  assert.deepEqual(argv(), ["sync-status", `--path=${VAULT_DIR}`]);
});
