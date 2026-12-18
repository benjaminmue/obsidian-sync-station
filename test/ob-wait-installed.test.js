import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// After an upgrade the entrypoint installs `ob` in the background while the
// server already runs. Auto-start waits for it with waitUntilInstalled().
// A fake ob exits with the code stored in a file, so a test can make it
// appear part-way through the wait.
const dir = mkdtempSync(join(tmpdir(), "oss-wait-installed-"));
process.env.CONFIG_DIR = join(dir, "config");
process.env.VAULT_DIR = join(dir, "vault");
const codeFile = join(dir, "code");
const fakeOb = join(dir, "fake-ob");
writeFileSync(fakeOb, `#!/bin/sh\nexit "$(cat "${codeFile}")"\n`, { mode: 0o755 });
process.env.OB_BIN = fakeOb;

const ob = await import("../src/ob.js");

after(() => {
  mock.timers.reset();
  rmSync(dir, { recursive: true, force: true });
});

// Each test file runs in its own process, so the module's install cache is
// fresh here. The order matters: the first test leaves `ob` missing, the
// second makes it appear, and "installed" is cached for good after that.
mock.timers.enable({ apis: ["Date"], now: 1_000_000 });

test("waitUntilInstalled gives up after the timeout while ob stays missing", async () => {
  writeFileSync(codeFile, "1");
  let slept = 0;
  const ready = await ob.waitUntilInstalled({
    pollMs: 10_000,
    timeoutMs: 30_000,
    sleep: async (ms) => {
      slept += ms;
      mock.timers.tick(ms);
    },
  });
  assert.equal(ready, false);
  assert.equal(slept, 30_000, "polls until the timeout, not longer");
});

test("waitUntilInstalled returns once the background install has finished", async () => {
  let polls = 0;
  const ready = await ob.waitUntilInstalled({
    pollMs: 10_000,
    timeoutMs: 60_000,
    sleep: async (ms) => {
      polls++;
      mock.timers.tick(ms);
      if (polls === 2) writeFileSync(codeFile, "0");
    },
  });
  assert.equal(ready, true);
  assert.equal(polls, 2, "stops polling as soon as ob answers");
});
