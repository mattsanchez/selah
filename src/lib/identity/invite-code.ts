import { createHash, randomBytes } from "node:crypto";

// An invite's secret: in the link an operator sends, after its "#", which
// browsers send to no server. The database keeps its hash.

export const newInviteCode = (): string => randomBytes(32).toString("base64url");

export const isInviteCode = (value: string): boolean => /^[A-Za-z0-9_-]{43}$/.test(value);

export const inviteCodeHash = (code: string): string => createHash("sha256").update(code).digest("hex");

export const inviteLink = (origin: string, code: string): string => `${origin}/invite#${code}`;
