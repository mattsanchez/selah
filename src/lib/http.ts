// Cache policies, for responses that are not pages (Next.js already sends
// every page here `private, no-cache, no-store`, as they are all rendered per
// request).

// What is someone's own, or depends on who asks, or on having the link: kept
// by no cache, the browser's included.
export const PRIVATE = "private, no-store";

// What is public now and may be edited, unpublished or revoked: a cache may
// hold it, but asks before every use. Nothing here answers a revalidation
// with "not modified", so every use is checked by the database again.
export const REVOCABLE = "public, max-age=0, must-revalidate";

// Text that is everyone's and never anyone's writing: Bible passages and the
// site's name.
export const PUBLIC = "public, max-age=600";

export const privateJson = (data: unknown, init: ResponseInit = {}) =>
  Response.json(data, { ...init, headers: { ...init.headers, "cache-control": PRIVATE } });
