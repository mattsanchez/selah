"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

export default function VerifyMobileEmail() {
  const token = useRef("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    // Keep the secret out of HTTP requests and browser history. Do not consume
    // a token on GET: email services may automatically preview the link.
    if (window.location.hash) {
      token.current = window.location.hash.slice(1);
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const resend = submitter?.getAttribute("value") === "resend";
    if (!resend && !token.current) {
      setMessage("Open the link in your email or request a new one below.");
      return;
    }
    const data = new FormData(form);
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/v1/auth/" + (resend ? "resend-verification" : "verify-email"), {
        method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: data.get("email"), password: data.get("password"),
          ...(resend ? {} : { token: token.current }),
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        setMessage(result.message || "Please try again later.");
      } else if (resend) {
        setMessage("If your details match a pending account, check your inbox for a new link.");
      } else if (result.emailVerified === true) {
        token.current = "";
        form.reset();
        setDone(true);
      }
    } catch {
      setMessage("Unable to reach Selah. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ maxWidth: "28rem", margin: "3rem auto", padding: "1rem" }}>
      <h1>Verify your Selah account</h1>
      {done ? <p role="status">Email verified. You can return to Selah.</p> : (
        <form method="post" onSubmit={submit} style={{ display: "grid", gap: "1rem" }}>
          <p>Enter the email and password you used to sign up.</p>
          <label>Email <input type="email" name="email" autoComplete="email" required /></label>
          <label>Password <input type="password" name="password" autoComplete="current-password" required /></label>
          <button disabled={busy} type="submit" value="verify">Verify email</button>
          <button disabled={busy} type="submit" value="resend">Send a new link</button>
          <p role="status">{message}</p>
        </form>
      )}
    </main>
  );
}
