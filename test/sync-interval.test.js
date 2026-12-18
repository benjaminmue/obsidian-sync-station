import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(20);
  }
  return false;
}

const dir = mkdtempSync(join(tmpdir(), "oss-interval-"));
process.env.CONFIG_DIR = join(dir, "config");
process.env.VAULT_DIR = join(dir, "vault");

// A fake `ob` that succeeds instantly, so we can exercise interval mode without
// the real client or network.
const fakeOb = join(dir, "fake-ob");
writeFileSync(fakeOb, '#!/bin/sh\necho "Fully synced"\nexit 0\n', { mode: 0o755 });
process.env.OB_BIN = fakeOb;

const config = await import("../src/config.js");
config.ensureDirs();
config.saveSettings({ vaultLinked: true, sync: { mode: "interval", intervalMinutes: 1 } });

const ob = await import("../src/ob.js");
const { buildApp } = await import("../src/server.js");

after(() => {
  ob.stopSync();
  rmSync(dir, { recursive: true, force: true });
});

test("interval mode runs a one-shot sync immediately, then is stoppable", async () => {
  assert.equal(ob.syncMode(), "interval");
  ob.startSync();
  // The immediate one-shot should show up in the log.
  const ran = await waitFor(() => ob.syncLogs().some((l) => /one-shot sync|Fully synced/.test(l.line)));
  assert.ok(ran, "a one-shot sync should have run immediately");
  assert.equal(ob.syncRunning(), true, "interval scheduler should be active");
  // Stopping clears the scheduler; any in-flight one-shot settles shortly after.
  ob.stopSync();
  assert.ok(await waitFor(() => ob.syncRunning() === false), "sync should stop");
});

test("a hand-edited oversized interval starts the scheduler at 1440 minutes", async () => {
  config.saveSettings({ vaultLinked: true, sync: { mode: "interval", intervalMinutes: 50000 } });
  try {
    ob.startSync();
    assert.ok(ob.syncNextRunAt() - Date.now() <= ob.MAX_INTERVAL_MINUTES * 60000, "next run within 1440 minutes");
    assert.equal(ob.activeIntervalMinutes(), ob.MAX_INTERVAL_MINUTES);
    config.saveSettings({ sync: { mode: "interval", intervalMinutes: 7 } });
    assert.equal(ob.activeIntervalMinutes(), ob.MAX_INTERVAL_MINUTES, "the running timer, not the edited file");
  } finally {
    ob.stopSync();
    assert.ok(await waitFor(() => ob.syncRunning() === false), "sync should stop");
    config.saveSettings({ sync: { mode: "interval", intervalMinutes: 1 } });
  }
  assert.equal(ob.activeIntervalMinutes(), null);
});

test("saving the interval re-arms a timer that runs on an older value", async () => {
  const app = await buildApp();
  try {
    const setup = await app.inject({ method: "POST", url: "/api/setup-password", payload: { password: "interval-test-pw" } });
    const cookies = { oss_session: setup.cookies.find((c) => c.name === "oss_session").value };
    config.saveSettings({ sync: { mode: "interval", intervalMinutes: 3 } });
    ob.startSync();
    // An in-process settings change that did not re-arm the timer.
    config.saveSettings({ sync: { mode: "interval", intervalMinutes: 7 } });
    assert.equal(ob.activeIntervalMinutes(), 3);
    const res = await app.inject({ method: "POST", url: "/api/settings", cookies, payload: { sync: { mode: "interval", intervalMinutes: 7 } } });
    assert.equal(res.json().ok, true);
    assert.equal(ob.activeIntervalMinutes(), 7, "the save restarts the scheduler with the saved value");
  } finally {
    await ob.stopSync();
    await app.close();
    config.saveSettings({ sync: { mode: "interval", intervalMinutes: 1 } });
  }
});

test("intervalMinutes keeps the timer within the API range", () => {
  assert.equal(ob.intervalMinutes(30), 30);
  assert.equal(ob.intervalMinutes(50000), ob.MAX_INTERVAL_MINUTES, "above 2^31-1 ms setInterval would fire every 1 ms");
  assert.ok(ob.intervalMinutes(1e9) * 60000 <= 2 ** 31 - 1);
  assert.equal(ob.intervalMinutes(-3), 1);
  assert.equal(ob.intervalMinutes(2.6), 3);
  assert.equal(ob.intervalMinutes(0.4), 1, "a value below one minute keeps the old floor of 1, not the default");
  for (const v of [undefined, null, "", "abc", 0, NaN, Infinity]) assert.equal(ob.intervalMinutes(v), 5, String(v));
  for (const v of [{ toString: null }, { valueOf: () => 30 }, [30], true]) assert.equal(ob.intervalMinutes(v), 5, "no Number() on non-numbers");
  assert.equal(ob.intervalMinutes("30"), 30);
});
