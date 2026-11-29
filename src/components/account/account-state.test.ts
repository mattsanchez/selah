import { describe, expect, it } from "vitest";

import { askKey, clearOtherConversations } from "./account-state";

// Enough of a Storage: its keys are its own enumerable properties.
function storage(keys: string[]) {
  const store: Record<string, unknown> = Object.fromEntries(keys.map((key) => [key, "[]"]));
  Object.defineProperty(store, "removeItem", { value: (key: string) => delete store[key], enumerable: false });
  return store as unknown as Storage;
}

describe("clearOtherConversations", () => {
  const mine = askKey("a", "bsb", "John 3:16");
  const keys = [mine, askKey("ab", "bsb", "John 3:16"), "selah-ask:bsb:John 3:16", "other"];

  it("keeps this account's, and drops others' and no one's", () => {
    const store = storage(keys);
    clearOtherConversations("a", store);
    expect(Object.keys(store)).toEqual([mine, "other"]);
  });

  it("keeps none for a visitor", () => {
    const store = storage(keys);
    clearOtherConversations(null, store);
    expect(Object.keys(store)).toEqual(["other"]);
  });
});
