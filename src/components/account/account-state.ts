// What the pages of one browser share about who is signed in, and what is
// cleared when that changes. See account-guard.tsx.

// The account the last page was rendered for ("" for none), so that a change
// of it reaches the other tabs. A hint only: the server is asked what is true.
const MARKER = "selah:account";

// --- Text that a reload would lose ---

const holds = new Set<() => boolean>();

// Registers something that may hold text neither saved nor kept in this
// browser (its storage is full or off): the page is then covered, not
// reloaded, when the account changes.
export function holdForAccount(holding: () => boolean): () => void {
  holds.add(holding);
  return () => holds.delete(holding);
}

export const held = () => [...holds].some((holding) => holding());

// --- Asking ---

const CHECK = "selah:check-account";

// Has the page check who is signed in now: a request of it was refused.
export function checkAccount(): void {
  window.dispatchEvent(new Event(CHECK));
}

export function onCheckAccount(listener: () => void): () => void {
  window.addEventListener(CHECK, listener);
  return () => window.removeEventListener(CHECK, listener);
}

// Who the session is for: undefined when that could not be found out.
export async function sessionAccount(): Promise<string | null | undefined> {
  try {
    const response = await fetch("/api/account", { cache: "no-store" });
    if (!response.ok) return undefined;
    const { account } = (await response.json()) as { account?: string | null };
    return account;
  } catch {
    return undefined;
  }
}

// --- The marker ---

// Records who this page is for; whether it is someone else than the last.
export function markAccount(account: string | null): boolean {
  try {
    const last = localStorage.getItem(MARKER);
    // A visitor who never signed in here leaves nothing behind.
    if (last === null && account === null) return false;
    if (last === (account ?? "")) return false;
    localStorage.setItem(MARKER, account ?? "");
    return last !== null;
  } catch {
    return false;
  }
}

export function onMarker(listener: () => void): () => void {
  const heard = (event: StorageEvent) => {
    if (event.key === MARKER) listener();
  };
  window.addEventListener("storage", heard);
  return () => window.removeEventListener("storage", heard);
}

// --- Ask's conversations ---

const ASK = "selah-ask:";

// Where a conversation is kept in this tab. Conversations kept before
// accounts were kept apart ("selah-ask:<translation>:<reference>") are no
// one's: they are never read, and cleared with the rest.
export const askKey = (account: string, translation: string, reference: string) =>
  `${ASK}u:${account}:${translation}:${reference}`;

// Drops every conversation in this tab but this account's. They are short,
// and the saved answers are still the server's, so nothing is lost for good.
export function clearOtherConversations(account: string | null, storage: Storage = sessionStorage): void {
  try {
    const mine = account === null ? undefined : `${ASK}u:${account}:`;
    for (const key of Object.keys(storage)) {
      if (key.startsWith(ASK) && !(mine && key.startsWith(mine))) storage.removeItem(key);
    }
  } catch {
    // No storage, nothing kept.
  }
}
