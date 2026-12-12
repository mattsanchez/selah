"use client";

import { useEffect } from "react";

// Takes a link's code out of the address, and so out of the history, on the
// pages that have no use for it: a site that has its owner, or cannot say.
export function ForgetLinkCode() {
  useEffect(() => {
    if (window.location.hash) window.history.replaceState(window.history.state, "", window.location.pathname);
  }, []);
  return null;
}
