import { expect, it, vi } from "vitest";
import { navigationRecord } from "./navigation";
import { parseBatch } from "./protocol";

vi.mock("@/db/app", () => ({ ownerDb: vi.fn() }));
const position = { reference: "John 3", translation: "web", verseID: 43003016 };
const metadata = { version: 1, mutation: "fe2bcd7d-fce6-48ef-9095-766c32da67f1", modified: 800000000 };

it("round trips a gapped selection and its tombstone through the mobile protocol", () => {
  const verses = [43003016, 43003018];
  const add = navigationRecord({ kind: "add", position, verses, title: "Saved" });
  const id = add.key.split("/")[1];
  expect(JSON.parse(add.payload!)).toEqual({ bookmark: { _0: { id, position, verses, title: "Saved" } } });
  const remove = navigationRecord({ kind: "remove", id: id.toLowerCase() });
  expect(remove).toEqual({ key: add.key, payload: null });
  for (const record of [add, remove]) {
    expect(parseBatch({ changes: [{ ...metadata, ...record }] })).toHaveLength(1);
  }
});

it("uses the mobile resume key and Swift position fields", () => {
  const record = navigationRecord({ kind: "progress", position });
  expect(record.key).toBe("progress");
  expect(JSON.parse(record.payload!)).toEqual({ progress: { _0: position } });
  expect(parseBatch({ changes: [{ ...metadata, ...record }] })).toHaveLength(1);
});
