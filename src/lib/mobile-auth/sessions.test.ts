import assert from "node:assert/strict";
import { it } from "vitest";
import { sessionHandler, type Operation, type SessionStore } from "./sessions";

const password = "test-only-phrase";
const email = "reader@example.test";
const login = { email, password };

function fixture() {
  const handle = sessionHandler();
  let accessHash = "";
  let refreshHash = "";
  const db: SessionStore = {
    credentials: async () => ({ password_hash: "test-hash", session_version: 3, verified: true }),
    verify: async (hash, input) => hash === "test-hash" && input === password,
    start: async (address, hash, version, access, refresh) => {
      assert.equal(address, email);
      assert.equal(hash, "test-hash");
      assert.equal(version, 3);
      accessHash = access;
      refreshHash = refresh;
      return true;
    },
    resolve: async (access) => access === accessHash ? { email, id: "abc", handle: "reader" } : undefined,
    rotate: async (old, access, refresh) => {
      if (old !== refreshHash) return false;
      accessHash = access;
      refreshHash = refresh;
      return true;
    },
    logout: async (access) => {
      if (access !== accessHash) return false;
      accessHash = refreshHash = "";
      return true;
    },
  };
  const call = (action: Operation, data?: unknown, bearer?: string) =>
    handle(new Request("https://example.test", {
      method: action === "me" ? "GET" : "POST",
      headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: "Bearer " + bearer } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    }), action, db);
  return { db, call, hashes: () => [accessHash, refreshHash] };
}

it("returns the Swift profile and keeps both raw credentials out of storage", async () => {
  const f = fixture();
  const response = await f.call("login", login);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.expiresIn, 900);
  assert.deepEqual(result.user, { id: "abc", email, username: "reader", role: "member", emailVerified: true });
  for (const hash of f.hashes()) {
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.notEqual(hash, result.accessToken);
    assert.notEqual(hash, result.refreshToken);
  }
  assert.deepEqual(await (await f.call("me", undefined, result.accessToken)).json(), result.user);
  assert.equal((await f.call("me", undefined, result.refreshToken)).status, 401);
});

it("handles rotation, invalid tokens and logout", async () => {
  const { call } = fixture();
  const first = await (await call("login", login)).json();
  const next = await (await call("refresh", { refreshToken: first.refreshToken })).json();
  assert.equal((await call("me", undefined, first.accessToken)).status, 401);
  assert.equal((await call("me", undefined, next.accessToken)).status, 200);
  assert.equal((await call("logout", undefined, next.accessToken)).status, 204);
  assert.equal((await call("refresh", { refreshToken: next.refreshToken })).status, 401);
});

it("only exposes pending status after password verification", async () => {
  const { call, db } = fixture();
  db.credentials = async () => ({ password_hash: "test-hash", session_version: 1, verified: false });
  assert.equal((await call("login", { email, password: "incorrect-password" })).status, 401);
  assert.equal((await call("login", login)).status, 403);
  db.credentials = async () => undefined;
  assert.equal((await call("login", login)).status, 401);
});

it("rejects role injection and throttles repeated wrong passwords", async () => {
  const { call } = fixture();
  assert.equal((await call("login", { ...login, role: "owner" })).status, 400);
  for (let i = 0; i < 10; i++) {
    assert.equal((await call("login", { email, password: "incorrect-password" })).status, 401);
  }
  assert.equal((await call("login", login)).status, 429);
});

it("keeps database errors private and distinct from expired sessions", async () => {
  const { call, db } = fixture();
  db.resolve = async () => { throw new Error("sensitive parameter"); };
  const response = await call("me", undefined, "a".repeat(43));
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes("sensitive parameter"));
});
