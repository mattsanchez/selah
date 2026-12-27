import assert from "node:assert/strict";
import { it } from "vitest";
import { enrollmentHandler, type Enrollment, type Action } from "./enrollment";

const signup = { username: "reader", email: "Reader@Example.test", password: "test-only-passphrase" };
const login = { email: signup.email, password: signup.password };

function fixture() {
  const handle = enrollmentHandler();
  const messages: string[] = [];
  let pending = "";
  const deps: Enrollment = {
    enabled: true, origin: "https://selah.example.test",
    hash: async () => "stored-verifier",
    verify: async (hash, password) => hash === "stored-verifier" && password === signup.password,
    pendingHash: async () => pending ? "stored-verifier" : undefined,
    register: async (email, handle, hash, digest) => {
      assert.equal(email, "reader@example.test");
      assert.equal(handle, "reader");
      assert.equal(hash, "stored-verifier");
      if (pending) return false;
      pending = digest;
      return true;
    },
    consume: async (digest, hash) => {
      if (hash !== "stored-verifier" || digest !== pending) return false;
      pending = "";
      return true;
    },
    resend: async (_, digest) => { pending = digest; return true; },
    defer: (work) => { void work(); },
    mailer: { async send(message) { messages.push(message.text); } },
  };
  const post = (action: Action, body: unknown) => handle(new Request("https://untrusted.example/", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), action, deps);
  const token = (index: number) => messages[index].split("#")[1].split("\n")[0];
  return { deps, post, messages, token, stored: () => pending };
}

it("returns Swift-compatible JSON and uses only the configured origin and a single-use digest", async () => {
  const f = fixture();
  const result = await f.post("register", signup);
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { verificationRequired: true });
  assert.match(f.messages[0], /https:\/\/selah\.example\.test\/mobile-auth\/verify#/);
  assert.match(f.stored(), /^[0-9a-f]{64}$/);
  assert.ok(!f.messages[0].includes(signup.password));
  const body = { ...login, token: f.token(0) };
  assert.equal((await f.post("verify-email", { ...body, password: "wrong-password" })).status, 400);
  assert.equal((await f.post("verify-email", body)).status, 200);
  assert.equal((await f.post("verify-email", body)).status, 400);
});

it("requires password proof to rotate a link and refuses the old link", async () => {
  const f = fixture();
  await f.post("register", signup);
  await f.post("resend-verification", { ...login, password: "wrong-password" });
  assert.equal(f.messages.length, 1);
  await f.post("resend-verification", login);
  assert.equal(f.messages.length, 2);
  assert.equal((await f.post("verify-email", { ...login, token: f.token(0) })).status, 400);
  assert.equal((await f.post("verify-email", { ...login, token: f.token(1) })).status, 200);
});

it("rejects a supplied role, invalid inputs and oversized requests before writing", async () => {
  const f = fixture();
  for (const extra of [{ role: "owner" }, { username: "a--b" }, { password: "short" },
    { email: "a@example.org,b@example.org" }, { email: "x".repeat(9000) }]) {
    assert.equal((await f.post("register", { ...signup, ...extra })).status, 400);
  }
  assert.equal(f.stored(), "");
});

it("does not expose duplicates and limits repeated requests", async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) assert.equal((await f.post("register", signup)).status, 202);
  assert.equal(f.messages.length, 1);
  assert.equal((await f.post("register", signup)).status, 429);
});

it("fails closed without registration or delivery and redacts database failures", async () => {
  const f = fixture();
  f.deps.enabled = false;
  assert.equal((await f.post("register", signup)).status, 403);
  f.deps.enabled = true;
  f.deps.register = async () => { throw new Error("secret SQL"); };
  const result = await f.post("register", signup);
  assert.equal(result.status, 503);
  assert.ok(!(await result.text()).includes("secret SQL"));
  delete f.deps.mailer;
  assert.equal((await f.post("register", signup)).status, 503);
});

it("handles expired links and permits pending verification after closing signup", async () => {
  const f = fixture();
  await f.post("register", signup);
  f.deps.enabled = false;
  const body = { ...login, token: f.token(0) };
  const consume = f.deps.consume;
  f.deps.consume = async () => false;
  assert.equal((await f.post("verify-email", body)).status, 400);
  f.deps.consume = consume;
  assert.equal((await f.post("verify-email", body)).status, 200);
});
