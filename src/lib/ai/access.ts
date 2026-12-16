import { loginDb } from "@/db/app";
import { getOwner, type Owner } from "@/lib/auth/owner";
import { hosted } from "@/lib/env";
import { isInstallOwner } from "@/lib/owner";

import { loadAiProvider } from "./load";
import type { AiProvider } from "./types";

// Who may spend the owner's provider keys. Every page and route that could
// call a provider for a request goes through one of these; what reads vectors
// already stored (related passages) calls no provider and needs neither.

// Ask is the install owner's alone: on a hosted install other people have
// accounts, and a question spends the owner's key. Null for anyone else, and
// for an install that cannot answer.
export async function askProviderFor(owner: Owner | null): Promise<AiProvider | null> {
  if (!owner || !(await isInstallOwner(loginDb(), owner.id))) return null;
  const provider = await loadAiProvider();
  return provider.answerModel ? provider : null;
}

// The provider a search may embed its words with, or undefined for keyword
// search alone. Each new search by meaning is a paid call on the owner's key:
// a hosted install, open to the whole internet, makes those for signed-in
// people only, and anyone else searches by keyword (as an install without a
// key does). Reading, keyword search and related passages stay public.
export async function searchProvider(): Promise<AiProvider | undefined> {
  if (hosted() && !(await getOwner())) return undefined;
  return loadAiProvider();
}
