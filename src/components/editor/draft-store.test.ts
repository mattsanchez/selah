import { describe, expect, it } from "vitest";

import {
  adoptLegacy,
  hasLegacyNewDraft,
  itemDraftKey,
  legacyItemDraftKey,
  legacyNewDraftKey,
  newDraftKey,
  readKept,
} from "./draft-store";

const A = "0b6f3c9e-51a4-4a0b-9d0e-2f1c6a7b8c9d";
const B = "9c1e4d2a-7b6f-4a3c-8e5d-0f1a2b3c4d5e";
const ITEM = "7d0e2f1c-6a7b-4c9d-8b6f-3c9e51a44a0b";

function storage(entries: Record<string, string> = {}, full = false) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full) throw new Error("QuotaExceededError");
      map.set(key, value);
    },
    removeItem: (key: string) => void map.delete(key),
    all: () => Object.fromEntries(map),
  };
}

const draft = JSON.stringify({ v: 2, title: "T", markdown: "Kept.", tags: "", base: "b", sent: ["s"], at: 1 });

describe("where drafts are kept", () => {
  it("is never one place for two accounts, nor where text of no account was kept", () => {
    const keys = [A, B].flatMap((user) => [
      itemDraftKey(user, ITEM),
      newDraftKey(user, "reflection"),
      newDraftKey(user, "note"),
      newDraftKey(user, "note", "john-3.16"),
    ]);
    const legacy = [
      legacyItemDraftKey(ITEM),
      legacyNewDraftKey("reflection"),
      legacyNewDraftKey("note"),
      legacyNewDraftKey("note", "john-3.16"),
    ];
    expect(new Set([...keys, ...legacy]).size).toBe(keys.length + legacy.length);
  });
});

describe("adoptLegacy", () => {
  const from = legacyItemDraftKey(ITEM);
  const to = itemDraftKey(A, ITEM);

  it("moves the text as it is, with the saves it follows", () => {
    const store = storage({ [from]: draft });
    expect(adoptLegacy(store, from, to)).toBe(true);
    expect(store.all()).toEqual({ [to]: draft });
  });

  it("leaves both when the owner has text of their own there", () => {
    const own = JSON.stringify({ v: 2, markdown: "Newer." });
    const store = storage({ [from]: draft, [to]: own });
    expect(adoptLegacy(store, from, to)).toBe(false);
    expect(store.all()).toEqual({ [from]: draft, [to]: own });
  });

  it("never loses the text when it cannot be moved", () => {
    const store = storage({ [from]: draft }, true);
    expect(adoptLegacy(store, from, to)).toBe(false);
    expect(store.all()).toEqual({ [from]: draft });
  });

  it("leaves what it cannot read", () => {
    for (const bad of ["{", "null", '"text"']) {
      const store = storage({ [from]: bad });
      expect(adoptLegacy(store, from, to)).toBe(false);
      expect(store.all()).toEqual({ [from]: bad });
      expect(readKept(store, from)).toBeNull();
    }
  });
});

describe("hasLegacyNewDraft", () => {
  it("offers text, and nothing that is blank or unreadable", () => {
    const key = legacyNewDraftKey("note");
    expect(hasLegacyNewDraft(storage({ [key]: draft }), key)).toBe(true);
    expect(hasLegacyNewDraft(storage({ [key]: JSON.stringify({ markdown: "  " }) }), key)).toBe(false);
    expect(hasLegacyNewDraft(storage({ [key]: "{" }), key)).toBe(false);
    expect(hasLegacyNewDraft(storage(), key)).toBe(false);
  });
});
