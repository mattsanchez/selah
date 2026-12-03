# Browser isolation

Two people may use one browser, one after the other.
What one wrote or was shown must not reach the other, and must still be there when its writer is back.
Who may read and change what is the database's to decide ([authorization.md](authorization.md)); this is about what the browser, and caches on the way to it, hold on to.

An account is a Selah user's id (`user.id`), as the server resolved it for the request that rendered the page. It is never an email address.

## Drafts

- **Kept per account.** Text the server may not have is in `localStorage` under `selah:draft:u:<user id>:<item id>` (or `...:new:<kind>:<verses>`), and only read by a page rendered for that account. It is not cleared on signing out: its writer's next visit is what it is for. Which save it follows, and when it conflicts, is as before (`src/components/editor/use-autosave.ts`).
- **Saved as its account.** Every save names the account the editor was opened by. The server refuses it when the session is another's, or no one's, or the save names none, and writes nothing. The text stays on screen and kept, and the page starts over for whoever is signed in. The same holds for a new highlight, "Reflect", a question to Ask and the sidebar's "My content". Changing, publishing or deleting an item needs no such check: the database lets only its owner.

### Drafts from before this

Earlier releases kept drafts under keys that name no account.

| Kept text | What happens |
| :--- | :--- |
| Of a saved post, `selah:draft:<item id>` | Moved to the owner's key when they open that post, which the server allows only to them. It keeps the saves it follows, so it is restored or shown as a conflict as before. If they have newer kept text there, both stay, and it has its turn once the newer is saved. |
| Of a new post, `selah:draft:new:...` | The browser cannot tell whose it is. Only the install's owner (`role = 'owner'`) is told there is one, as no other account could sign in to those releases. It is not shown or moved until they say it is theirs. No one else is told of it, and it stays in the browser. |
| Ask conversations, `selah-ask:<translation>:...` | Never read; cleared. |

A tab still running an earlier release cannot save after the upgrade. Its text stays in the browser, and reloading it goes through the table above.

## Pages

A document is for one account from its load to its end (`src/components/account/account-guard.tsx`).
When the session changes it is loaded again, which drops the page, the router's memory of earlier pages and the editor's text:

- in the same tab, when signing in or out;
- in other tabs, as soon as a page is loaded for another account (a `storage` event), and whenever a signed-in page is come back to or goes to another page, when it asks `/api/account`;
- out of the back/forward cache, where a signed-in page stays hidden until the session is known to be the same.

If `/api/account` cannot be reached, an open page is left as it is, so writing offline goes on. The server still refuses a save as someone else.
If the browser's storage is full or off, so that the text could not be kept, the page is covered and not reloaded, until its account is back or the text is discarded.

Ask's conversations are per account in `sessionStorage`, and others' are cleared when a page loads for someone else.
Fields that hold writing have `autocomplete="off"`, so that the browser does not fill them in again on Back or reload.

## Caches

| Response | `Cache-Control` | Why |
| :--- | :--- | :--- |
| Every page (`/shared/<id>` included), its router data, and permalink redirects | `private, no-cache, no-store` | Next.js's own for pages rendered per request; all of them are. |
| `/api/account`, `/api/editor/*`, `/api/ask/*`, `/export` | `private, no-store` | An account's own. |
| An item's image, unless public | `private, no-store` | Depends on who asks, or on having the link. (An unlisted item's was `public, max-age=600`.) |
| "Not found" for an image or a feed | `private, no-store` | May be there for someone else, or tomorrow. |
| A public item's image, a tag's image, feeds, the sitemap | `public, max-age=0, must-revalidate` | Anyone's now, and may be unpublished. No cache uses one without asking, so unpublishing holds from the next request. (Images were `max-age=600`.) |
| The site's image, a passage's image | `public, max-age=600` | Bible text and the site's name; no one's writing. |

Nothing is kept between requests on the server: no Next.js data cache is used, and React's `cache()` lasts one request. Service workers and the Cache API are not used.

## Limits

- **Not secret from the device.** Kept drafts are plain text in the browser profile. Selah does not show them to another account, but someone with the profile's developer tools or files, or a script running on the site, can read them. People who do not trust each other need separate browser profiles. Clearing the site's data removes them, unsaved text included.
- **One device.** Text the server never got is only in the browser it was written in. A private window loses it when closed.
- **What was already shown** stays with whoever saw it: screenshots, copied text, downloads, the browser's history of addresses, and images and feeds other services fetched while they were public.
- **A change of session no page hears of** (it expires, a password is reset, a user is disabled) is noticed when the page is next used, not at once. Until then it shows what it had.
- **New-post drafts from before, on a browser where an earlier install had the same address** (such as `localhost`), are offered to the present owner. The offer does not show them, and can be discarded.
- **Pages without JavaScript** have no guard. They hold no kept text, and are never cached.
- **Two tabs of one account on `/write`** still share one kept draft, as before.
- **Tested** in Chromium, with its back/forward cache on for the test of it, and in Playwright's WebKit, where the suite's back/forward test still runs Chromium. Not in Firefox, not on a phone, and not behind a CDN; Vercel's is expected to keep none of these responses, to be checked on the pilot.

## Tests

`e2e/accounts/` is two people on one browser. A local install has only one, so `scripts/e2e-accounts.ts` makes a database of its own with one, changes that database's `selah.resolve_local_session` to take them, and serves the ordinary build against it on `E2E_PORT` + 2. The tests make the session cookies themselves, with the secret that server is given.

`e2e/hosted/` is two people who really sign in, in and out, on one browser of a [hosted install](social-sign-in.md).
