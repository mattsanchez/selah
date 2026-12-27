// Local smoke test. Only the disposable test member is used. No credentials
// on the command line, in error messages, or in output.
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

const email = "testuser@example.com";
const base = "http://127.0.0.1:3000/api/v1/auth/";
let step = "password prompt";
let status;
let cleanup;
async function passwordPrompt() {
  const sink = new Writable({ write(_data, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: sink, terminal: !!process.stdin.isTTY });
  process.stdout.write("Password for local testuser@example.com (hidden): ");
  try { return await rl.question(""); }
  finally { rl.close(); process.stdout.write("\n"); }
}

function check(value) {
  if (!value) throw new Error("Unexpected response");
}
async function call(route, expected, body, token) {
  status = undefined;
  const response = await fetch(base + route, {
    method: route === "me" ? "GET" : "POST",
    redirect: "error", signal: AbortSignal.timeout(30000),
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  status = response.status;
  check(status === expected && response.headers.get("cache-control")?.includes("no-store"));
  if (status !== 204) return response.json();
}
function member(user) {
  check(user?.email === email && user.username === "testuser" && user.emailVerified === true &&
    user.role === "member" && typeof user.id === "string" &&
    Object.keys(user).sort().join() === "email,emailVerified,id,role,username");
}
function session(result) {
  member(result.user);
  check(result.expiresIn > 0 && result.expiresIn <= 900 &&
    result.accessToken?.length === 43 && result.refreshToken?.length === 43 &&
    result.accessToken !== result.refreshToken);
}
function passed() { console.log("PASS " + step); }
try {
  const password = await passwordPrompt();
  check(password.length > 0);
  const login = async () => {
    const data = await call("login", 200, { email, password });
    cleanup = data.accessToken;
    session(data);
    return data;
  };
  step = "wrong password rejected";
  await call("login", 401, { email, password: randomBytes(24).toString("hex") });
  passed();
  step = "verified member login";
  const first = await login();
  passed();
  step = "profile and bearer validation";
  member(await call("me", 200, undefined, first.accessToken));
  await call("me", 401);
  await call("me", 401, undefined, first.refreshToken);
  passed();
  step = "refresh rotates both tokens";
  const rotated = await call("refresh", 200, { refreshToken: first.refreshToken });
  cleanup = rotated.accessToken;
  session(rotated);
  check(rotated.accessToken !== first.accessToken && rotated.refreshToken !== first.refreshToken);
  await call("me", 401, undefined, first.accessToken);
  member(await call("me", 200, undefined, rotated.accessToken));
  passed();
  step = "old refresh replay revokes its session family";
  await call("refresh", 401, { refreshToken: first.refreshToken });
  await call("me", 401, undefined, rotated.accessToken);
  await call("refresh", 401, { refreshToken: rotated.refreshToken });
  cleanup = undefined;
  passed();
  step = "logout invalidates both credentials";
  const second = await login();
  await call("logout", 204, undefined, second.accessToken);
  await call("me", 401, undefined, second.accessToken);
  await call("refresh", 401, { refreshToken: second.refreshToken });
  cleanup = undefined;
  passed();
  console.log("All six mobile session checks passed.");
} catch {
  console.error("FAIL " + step + (status ? " (HTTP " + status + ")" : " (check server and input)"));
  process.exitCode = 1;
} finally {
  if (cleanup) await call("logout", 204, undefined, cleanup).catch(() => {});
}
