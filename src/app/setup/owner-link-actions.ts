"use server";

import { socialSignIn } from "@/lib/env";
import { isCodeHash, type HostedSetup } from "@/lib/identity/owner-link";

import { hostedSetupState } from "./hosted-state";

// Asked by /setup once it has taken the code out of the address: with its
// hash only. Anything that is not one is asked about as a hash no link has.
export async function checkOwnerLinkAction(codeHash: unknown): Promise<HostedSetup> {
  if (!socialSignIn()) return { state: "unavailable", reason: "sign-in" };
  return hostedSetupState(isCodeHash(codeHash) ? codeHash : "0".repeat(64));
}
