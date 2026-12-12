"use server";

import { loginDb } from "@/db/app";
import { socialSignIn } from "@/lib/env";
import { isCodeHash, ownerRecovery, type HostedSetup, type OwnerRecovery } from "@/lib/identity/owner-link";
import { recoveryLinkState } from "@/lib/owner";

import { hostedSetupState } from "./hosted-state";

// Asked by /setup once it has taken the code out of the address: with its
// hash only. Anything that is not one is asked about as a hash no link has.
export async function checkOwnerLinkAction(codeHash: unknown): Promise<HostedSetup> {
  if (!socialSignIn()) return { state: "unavailable", reason: "sign-in" };
  return hostedSetupState(isCodeHash(codeHash) ? codeHash : "0".repeat(64));
}

// The same, once the site has its owner: whether this is an owner's recovery
// link (`pnpm pilot recover-owner`) and what became of it.
export async function checkRecoveryLinkAction(codeHash: unknown): Promise<OwnerRecovery> {
  if (!socialSignIn()) return { state: "unavailable", reason: "database" };
  const link = await recoveryLinkState(loginDb(), isCodeHash(codeHash) ? codeHash : "0".repeat(64)).catch((error: unknown) =>
    error instanceof Error ? error : new Error("unknown"),
  );
  // The kind of error only: its details may quote what was asked.
  if (link instanceof Error) console.error(`setup: the owner's recovery link could not be checked (${link.name})`);
  return ownerRecovery(link);
}
