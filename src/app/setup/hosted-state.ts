import { loginDb } from "@/db/app";
import { socialSignIn } from "@/lib/env";
import { hostedSetup, type HostedSetup } from "@/lib/identity/owner-link";
import { ownerExists, ownerLinkState } from "@/lib/owner";
import { getSite } from "@/lib/site";

const attempt = <T,>(read: () => Promise<T>): Promise<T | Error> =>
  read().catch((error: unknown) => (error instanceof Error ? error : new Error("unknown")));

// What /setup says, hosted: from the database each time, never from a guess.
// `codeHash` is the SHA-256 of the link's code, which the browser keeps: the
// code itself is sent only to sign in with.
export async function hostedSetupState(codeHash?: string): Promise<HostedSetup> {
  const social = socialSignIn();
  if (!social) return hostedSetup({ signInConfigured: false, owner: false, site: false });
  const [owner, site] = await Promise.all([
    attempt(() => ownerExists(loginDb())),
    attempt(async () => (await getSite()) !== undefined),
  ]);
  const link = codeHash === undefined ? undefined : await attempt(() => ownerLinkState(loginDb(), codeHash));
  const state = hostedSetup({ signInConfigured: true, owner, site, link });
  // The kind of error only: its details may quote what was asked.
  for (const failure of [owner, site, link]) {
    if (failure instanceof Error) console.error(`setup: the owner's setup could not be checked (${failure.name})`);
  }
  return state;
}
