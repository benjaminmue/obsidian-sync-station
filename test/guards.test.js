import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerRequestGuards, createLoginLimiter, LOGIN_MAX_WINDOW_MS } from "../src/guards.js";

// A stand-in for the session check: a request is signed in when it carries
// the header below. The guards only need a yes or no.
const isAuthed = (request) => request.headers["x-test-session"] === "1";

async function buildApp() {
  const app = Fastify();
  registerRequestGuards(app, { publicRoutes: new Set(["/api/health"]), isAuthed });
  app.get("/api/health", async () => ({ ok: true }));
  app.get("/api/settings", async () => ({ secret: "x" }));
  app.post("/api/settings", async () => ({ ok: true }));
  app.get("/app.js", async () => "static");
  return app;
}

test("an encoded path does not slip past the session check", async () => {
  const app = await buildApp();
  for (const url of ["/api/settings", "/%61pi/settings", "/%61%70%69/settings"]) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 401, url);
  }
});

test("public routes and the static UI need no session", async () => {
  const app = await buildApp();
  assert.equal((await app.inject({ method: "GET", url: "/api/health" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/app.js" })).statusCode, 200);
});

test("a signed-in request reaches the API", async () => {
  const app = await buildApp();
  const res = await app.inject({ method: "GET", url: "/api/settings", headers: { "x-test-session": "1" } });
  assert.equal(res.statusCode, 200);
});

test("writes from another origin are refused even with a session", async () => {
  const app = await buildApp();
  const base = { method: "POST", url: "/api/settings", headers: { host: "tower:8484", "x-test-session": "1" } };
  const cases = [
    [{ origin: "http://tower:9000" }, 403],
    [{ origin: "null" }, 403],
    [{ "sec-fetch-site": "same-site" }, 403],
    [{ "sec-fetch-site": "cross-site" }, 403],
    [{ origin: "http://tower:8484" }, 200],
    [{ "sec-fetch-site": "same-origin" }, 200],
    [{}, 200],
  ];
  for (const [headers, status] of cases) {
    const res = await app.inject({ ...base, headers: { ...base.headers, ...headers } });
    assert.equal(res.statusCode, status, JSON.stringify(headers));
  }
});

test("the login limiter blocks after the limit and opens again with the next window", () => {
  let t = 0;
  const limiter = createLoginLimiter({ limit: 3, windowMs: 1000, now: () => t });
  for (let i = 0; i < 3; i++) {
    assert.equal(limiter.blocked(), false);
    limiter.fail();
  }
  assert.equal(limiter.blocked(), true);
  t = 400;
  assert.equal(limiter.retryAfterSeconds(), 1);
  t = 1000;
  assert.equal(limiter.blocked(), false);
});

// Uses up the current window, then returns how long the limiter blocks.
function exhaust(limiter, limit) {
  for (let i = 0; i < limit; i++) limiter.fail();
  assert.equal(limiter.blocked(), true);
  return limiter.retryAfterSeconds();
}

test("each exhausted window doubles the next one, up to the ceiling", () => {
  let t = 0;
  const limiter = createLoginLimiter({ limit: 2, windowMs: 1000, maxWindowMs: 4000, now: () => t });
  assert.equal(exhaust(limiter, 2), 1);
  t += 1000;
  assert.equal(exhaust(limiter, 2), 2);
  t += 2000;
  assert.equal(exhaust(limiter, 2), 4);
  t += 4000;
  assert.equal(exhaust(limiter, 2), 4, "capped at maxWindowMs");
});

test("a calm window or a successful sign-in resets the window", () => {
  let t = 0;
  const limiter = createLoginLimiter({ limit: 2, windowMs: 1000, maxWindowMs: 8000, now: () => t });
  exhaust(limiter, 2);
  t += 1000;
  exhaust(limiter, 2);
  t += 2000;
  // One failure only: the next window starts at the base length again.
  limiter.fail();
  t += 4000;
  assert.equal(exhaust(limiter, 2), 1);

  t += 1000;
  exhaust(limiter, 2);
  t += 2000;
  assert.equal(limiter.blocked(), false);
  limiter.succeed();
  assert.equal(exhaust(limiter, 2), 1);
});

test("the default limits allow at most 10 failures per hour under sustained guessing", () => {
  let t = 0;
  const limiter = createLoginLimiter({ now: () => t });
  let failures = 0;
  const day = 24 * 60 * 60_000;
  while (t < day) {
    if (limiter.blocked()) {
      t += limiter.retryAfterSeconds() * 1000;
    } else {
      limiter.fail();
      failures += 1;
    }
  }
  // 7 doubling windows (1..32 min) then one-hour windows for the rest of the day.
  assert.ok(failures <= 300, `${failures} failures in a day`);
  assert.equal(LOGIN_MAX_WINDOW_MS, 60 * 60_000);
});
