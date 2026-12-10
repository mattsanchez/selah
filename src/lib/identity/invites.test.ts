import { describe, expect, it } from "vitest";

import { inviteExpiry, inviteState, validateInvite } from "./invites";

describe("validateInvite", () => {
  it("normalizes the email and handle", () => {
    expect(validateInvite({ email: "  Ana@Example.ORG ", handle: "@Ana", days: 7 })).toEqual({
      ok: true,
      value: { email: "ana@example.org", handle: "ana", days: 7 },
    });
  });

  it("leaves out a handle that was not given, and refuses an empty one", () => {
    expect(validateInvite({ email: "ana@example.org", days: 1 })).toMatchObject({ ok: true, value: { handle: null } });
    expect(validateInvite({ email: "ana@example.org", handle: " ", days: 1 })).toMatchObject({ ok: false, errors: { handle: expect.any(String) } });
  });

  it("says what is wrong with each part", () => {
    const result = validateInvite({ email: "", handle: "Two--Hyphens", days: 31 });
    expect(result.ok).toBe(false);
    expect(Object.keys(!result.ok ? result.errors : {}).sort()).toEqual(["days", "email", "handle"]);
    for (const days of [0, 1.5, Number.NaN, 31]) {
      expect(validateInvite({ email: "ana@example.org", days })).toMatchObject({ ok: false, errors: { days: expect.any(String) } });
    }
    expect(validateInvite({ email: "ana@example.org", days: 30 }).ok).toBe(true);
  });
});

describe("inviteState", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const base = { acceptedAt: null, revokedAt: null, expiresAt: inviteExpiry(1, now.getTime()) };
  it("is open until it expires, then expired", () => {
    expect(inviteState(base, now)).toBe("open");
    expect(inviteState({ ...base, expiresAt: now }, now)).toBe("expired");
  });
  it("is accepted or revoked whatever its expiry", () => {
    expect(inviteState({ ...base, acceptedAt: now, expiresAt: new Date(0) }, now)).toBe("accepted");
    expect(inviteState({ ...base, revokedAt: now }, now)).toBe("revoked");
  });
});
