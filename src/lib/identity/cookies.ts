import { seal, unseal } from "@/lib/crypto/seal";
import { cookieKey } from "@/lib/secrets";

// The two cookies of a hosted install's sign-in. Both are sealed with keys
// only the server has and HttpOnly, so that neither the page's scripts nor
// whoever reads the browser's storage learns a token, a PKCE verifier or an
// invite code from them. `__Host-`: over HTTPS, for this exact host, and not
// settable by a sibling one.

// A signed-in session: Supabase's two tokens, and which session they are of.
export type SealedSession = { access: string; refresh: string; sessionId: string };

// A sign-in under way: from the button to the callback. `setup`: begun at
// /setup with the owner's link, and so ended there if it fails.
export type SignInFlow = { verifier: string; next: string; invite?: string; setup?: true; mobile?: { challenge: string; state: string }; startedAt: number };

const SESSION = "__Host-selah-session";
const FLOW = "__Host-selah-sign-in";
const SESSION_SECONDS = 30 * 24 * 3600;
export const FLOW_SECONDS = 600;

// A browser refuses a cookie over 4096 bytes, and a token may need two.
const CHUNK = 3600;
const MAX_CHUNKS = 4;

export type CookieToSet = {
  name: string;
  value: string;
  options: { httpOnly: true; secure: true; sameSite: "lax"; path: "/"; maxAge: number };
};

type Reader = { get(name: string): { value: string } | undefined };

const cookie = (name: string, value: string, maxAge: number): CookieToSet => ({
  name,
  value,
  // Lax: the callback is reached by a link from another site.
  options: { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge },
});

function parse<T>(sealed: string, purpose: "session" | "sign-in"): T | undefined {
  const text = unseal(sealed, cookieKey(purpose));
  return text === undefined ? undefined : (JSON.parse(text) as T);
}

const chunkName = (index: number) => `${SESSION}.${index}`;

export function readSession(cookies: Reader): SealedSession | undefined {
  let sealed = "";
  for (let index = 0; index < MAX_CHUNKS; index++) {
    const part = cookies.get(chunkName(index))?.value;
    if (!part) break;
    sealed += part;
  }
  return sealed ? parse<SealedSession>(sealed, "session") : undefined;
}

// Every chunk is set or cleared, so that none of an earlier session's is left.
export function sessionCookies(session: SealedSession | undefined): CookieToSet[] {
  const sealed = session ? seal(JSON.stringify(session), cookieKey("session")) : "";
  if (sealed.length > CHUNK * MAX_CHUNKS) throw new Error("The session does not fit in its cookies");
  return Array.from({ length: MAX_CHUNKS }, (_, index) => {
    const part = sealed.slice(index * CHUNK, (index + 1) * CHUNK);
    return cookie(chunkName(index), part, part ? SESSION_SECONDS : 0);
  });
}

// Undefined, too, for one that was started too long ago.
export function readFlow(cookies: Reader, now = Date.now()): SignInFlow | undefined {
  const value = cookies.get(FLOW)?.value;
  const flow = value ? parse<SignInFlow>(value, "sign-in") : undefined;
  return flow && now - flow.startedAt < FLOW_SECONDS * 1000 ? flow : undefined;
}

export const flowCookie = (flow: SignInFlow | undefined): CookieToSet =>
  flow ? cookie(FLOW, seal(JSON.stringify(flow), cookieKey("sign-in")), FLOW_SECONDS) : cookie(FLOW, "", 0);
