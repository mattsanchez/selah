import { describe, expect, it, vi } from "vitest";
import { handleSync, parseBatch, WebConflict } from "./protocol";

const id = "FE2BCD7D-FCE6-48EF-9095-766C32DA67F1";
const edit = (key: string, value?: unknown) => ({
  key, mutation: id, modified: 800000000.5, version: 0, payload: JSON.stringify(value),
});
const position = { reference: "John 3", translation: "web", verseID: 43003016 };
const verse = { translationId: "web", verseId: 43003016 };
const request = (body: unknown, auth = true) => new Request("https://example.invalid/api/v1/study/sync", {
  method: "POST", body: JSON.stringify(body),
  headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + "a".repeat(43) } : {}) },
});

describe("authenticated study exchange", () => {
  const highlight = (color: string) => edit("highlight/web-43003016", { highlight: { _0: {
    ...verse, text: "sample", reference: "John 3", verseNumber: 16, color,
  }, _1: id } });

  it.each(["yellow", "green", "blue", "pink", "purple"])("accepts %s in a mixed sync batch", color => {
    const changes = [highlight(color), edit("progress", { progress: { _0: position } })];
    const parsed = parseBatch({ changes });
    expect(parsed).toHaveLength(2);
    expect(parsed?.[0].item?.color).toBe(color);
  });

  it("rejects unsupported highlight colors", () => {
    expect(parseBatch({ changes: [highlight("red")] })).toBeUndefined();
  });

  it("projects Swift records without losing rich text or attachment order", () => {
    const changes = [
      edit("progress", { progress: { _0: position } }),
      edit("bookmark/" + id, { bookmark: { _0: { id, title: "Saved", position, verses: [verse.verseId] } } }),
      edit("note/web-43003016", { note: { _0: "web", _1: verse.verseId, _2: "note" } }),
      edit("highlight/web-43003016", { highlight: { _0: {
        ...verse, text: "sample", reference: "John 3", verseNumber: 16, color: "pink",
      }, _1: id } }),
      edit("journal/" + id, { journal: { _0: { id, title: "J", attachments: [{ id, ...verse }],
        commentary: ["sample", { NSInlinePresentationIntent: 2 }, " plain", {}] } } }),
    ];
    const parsed = parseBatch({ changes });
    expect(parsed?.map(c => c.item?.kind)).toEqual([undefined, undefined, "note", "highlight", "reflection"]);
    expect(parsed?.[4].item?.markdown).toBe("sample plain");
    expect(parsed?.[4].payload).toBe(changes[4].payload);
    expect(parseBatch({ changes: [edit("progress")] })?.[0].payload).toBeNull();
  });

  it("rejects supplied ownership, duplicate keys, malformed payloads and invalid versions", () => {
    const row = edit("progress");
    for (const changes of [[{ ...row, ownerId: id }], [row, row], [edit("progress", {})],
      [{ ...row, version: -1 }], [edit("note/web-43003016", { note: { _0: "web", _1: 1, _2: "bad" } })]]) {
      expect(parseBatch({ changes })).toBeUndefined();
    }
    expect(parseBatch({ changes: [], userId: id })).toBeUndefined();
  });

  it("requires a valid mobile session even for pulls", async () => {
    const authorize = vi.fn(async () => undefined);
    expect((await handleSync(request({}, false), authorize)).status).toBe(401);
    expect(authorize).not.toHaveBeenCalled();
    expect((await handleSync(request({ changes: [] }), authorize)).status).toBe(401);
    expect(authorize).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/));
  });

  it("accepts journal bodies larger than an auth request and returns private responses", async () => {
    const row = edit("journal/" + id, { journal: { _0: { id, title: "J", attachments: [], commentary: "a".repeat(9000) } } });
    const response = await handleSync(request({ changes: [row] }), async () => async () => [{ ...row, version: 1 }]);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect((await response.json()).changes[0].version).toBe(1);
  });

  it("does not leak database errors or accept stale web writes", async () => {
    const run = (error: Error) => handleSync(request({ changes: [] }), async () => async () => { throw error; });
    expect((await run(new WebConflict())).status).toBe(409);
    const failed = await run(new Error("private"));
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("private");
  });
});
