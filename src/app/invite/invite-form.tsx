"use client";

import { useEffect, useRef } from "react";

import { socialSignInAction } from "@/app/sign-in/actions";
import { Field, FormMessage } from "@/components/ui/field";
import { SubmitButton } from "@/components/ui/submit-button";

// Moves the code from the link into the form, and out of the address, so that
// it stays in neither the address bar nor the browser's history.
export function InviteForm({ provider, error }: { provider: string; error?: string }) {
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const code = window.location.hash.slice(1);
    const input = form.current?.elements.namedItem("invite");
    if (!code || !(input instanceof HTMLInputElement)) return;
    input.value = code;
    window.history.replaceState(window.history.state, "", window.location.pathname);
  }, []);

  return (
    <form ref={form} action={socialSignInAction} className="space-y-5">
      {error && <FormMessage kind="error">{error}</FormMessage>}
      <Field label="Invitation code" name="invite" type="password" required autoComplete="off" />
      <SubmitButton>Continue with {provider}</SubmitButton>
    </form>
  );
}
