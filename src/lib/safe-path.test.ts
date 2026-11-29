import { describe, expect, it } from "vitest";

import { safeNextPath } from "./safe-path";

describe("safeNextPath", () => {
  it.each(["/", "/items?kind=note&q=a%20b", "/read/John 3:16", "/p/x#y"])("keeps %j", (path) => {
    expect(safeNextPath(path)).toBe(path);
  });

  it.each([
    "//evil.test",
    "/\\evil.test",
    "/\t/evil.test",
    "/\n/evil.test",
    "\t//evil.test",
    "https://evil.test",
    "javascript:alert(1)",
    "items",
    "",
    undefined,
    null,
  ])("refuses %j", (path) => {
    expect(safeNextPath(path)).toBe("/");
    expect(safeNextPath(path, "")).toBe("");
  });

  it("keeps the browser on this site, for everything it lets through", () => {
    for (const path of ["/", "/..//evil.test", "/./", "/%2f/evil.test", "/@evil.test", "/:80"]) {
      expect(new URL(safeNextPath(path), "https://selah.test").origin).toBe("https://selah.test");
    }
  });
});
