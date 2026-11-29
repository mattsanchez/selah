// Which account a page, its text and its requests belong to. An account is a
// Selah user's id (`user.id`), as the server resolved it for the request that
// rendered the page: never an email address, and never an id the browser
// chose. A page sends it back with what it saves, and the server refuses when
// the session is now someone else's. It names an account; it proves nothing,
// and who may do what is still decided by the session alone.

// A save from a page that was opened by someone else, or before this check.
export const OTHER_ACCOUNT =
  "You are signed in as someone else now, or were signed out. Your text is kept in this browser for the account it was written with, and has not been saved. Reload the page to go on.";

export const OTHER_ACCOUNT_REQUEST = "You are signed in as someone else now. Reload the page to go on.";

// The request header that carries it, where there is no body to.
export const ACCOUNT_HEADER = "x-selah-account";
