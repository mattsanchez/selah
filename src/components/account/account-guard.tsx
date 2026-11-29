"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  clearOtherConversations,
  held,
  markAccount,
  onCheckAccount,
  onMarker,
  sessionAccount,
} from "./account-state";

// A document is for one account, from its load to its end. What it holds
// (the page, the router's memory of pages before it, an editor's text) goes
// with it: as soon as the browser's session is someone else's, or no one's,
// the document is loaded again from the server. In the same tab that is when
// signing in or out changes `account`; in the others, when they hear of it
// (the marker), are come back to, go to another page, or come out of the
// browser's back/forward cache.
//
// Text in the editor is kept in the browser, under its own account, before
// this reloads. Where it could not be, the page is covered instead, until
// that account is back or the writer lets the text go.
//
// The server does not rely on any of this: a save names its account and is
// refused when the session is another's.

const hide = () => {
  document.documentElement.style.visibility = "hidden";
};
const show = () => {
  document.documentElement.style.visibility = "";
};

const load = () => {
  hide();
  window.location.reload();
};

// Checks that only follow the reader about are not made more often than this.
const AMBIENT_MS = 500;

// `account`: the signed-in user's id, null for a visitor, undefined when the
// session could not be read (nothing is concluded from that).
export function AccountGuard({ account }: { account: string | null | undefined }) {
  // Who the document was loaded for.
  const loadedFor = useRef(account);
  const [covered, setCovered] = useState(false);
  const pathname = usePathname();
  const firstPath = useRef(pathname);
  const checkedAt = useRef(0);

  const leave = useCallback(() => {
    if (held()) setCovered(true);
    else load();
  }, []);

  const check = useCallback(async () => {
    if (loadedFor.current === undefined) return;
    checkedAt.current = Date.now();
    const now = await sessionAccount();
    if (now === undefined) return;
    if (now !== loadedFor.current) leave();
    else setCovered(false);
  }, [leave]);

  // Checks as the reader moves about: pages of a signed-in account only.
  const ambient = useCallback(() => {
    if (loadedFor.current && Date.now() - checkedAt.current > AMBIENT_MS) void check();
  }, [check]);

  // Signed in or out in this tab: the address is already the new page's.
  useLayoutEffect(() => {
    if (account === undefined) return;
    if (loadedFor.current === undefined) loadedFor.current = account;
     
    else if (loadedFor.current !== account) leave();
  }, [account, leave]);

  useEffect(() => {
    if (account === undefined || account !== loadedFor.current) return;
    clearOtherConversations(account);
    // Another page was for someone else, or this one was overtaken while it loaded.
     
    if (markAccount(account)) void check();
  }, [account, check]);

  useEffect(() => {
    if (firstPath.current === pathname) return;
    firstPath.current = pathname;
     
    ambient();
  }, [pathname, ambient]);

  useEffect(() => {
    const offMarker = onMarker(() => void check());
    const offCheck = onCheckAccount(() => void check());
    const visible = () => {
      if (document.visibilityState === "visible") ambient();
    };
    // Out of the back/forward cache, as it was left: nothing of it is shown
    // until the session is known to be the same.
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted || loadedFor.current === null) return;
      if (held()) return void check();
      hide();
      void sessionAccount().then((now) => {
        if (now === undefined || now !== loadedFor.current) load();
        else show();
      });
    };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("focus", ambient);
    window.addEventListener("popstate", ambient);
    window.addEventListener("pageshow", restored);
    return () => {
      offMarker();
      offCheck();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("focus", ambient);
      window.removeEventListener("popstate", ambient);
      window.removeEventListener("pageshow", restored);
    };
  }, [check, ambient]);

  // Everything else on the page is hidden (and out of reach) while this is up.
  useEffect(() => {
    document.documentElement.toggleAttribute("data-account-cover", covered);
    return () => document.documentElement.removeAttribute("data-account-cover");
  }, [covered]);

  if (!covered) return null;
  return (
    <div role="alertdialog" aria-labelledby="account-cover" className="account-cover">
      <div className="max-w-md space-y-4">
        <h1 id="account-cover" className="font-serif text-2xl tracking-tight">
          This page is another account’s
        </h1>
        <p className="text-sm leading-6">
          You are signed in as someone else now, or were signed out. The page has text that is not saved and that this
          browser could not keep. To save it, sign in with the account it was written with in another tab, and come
          back here.
        </p>
        <button type="button" onClick={load} className="cursor-pointer text-sm font-medium underline underline-offset-4">
          Discard the text and reload
        </button>
      </div>
    </div>
  );
}
