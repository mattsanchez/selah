"use client";

import { useEffect, useRef, useState } from "react";

const secondary =
  "inline-flex h-10 shrink-0 cursor-pointer items-center rounded-md border border-stone-300 px-4 text-sm font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500 dark:border-stone-700 dark:hover:bg-stone-800";

// A value to copy, such as a link: read-only, selected when focused, with a
// button that puts it on the clipboard. Where the browser does not allow
// that, the value is selected for the person to copy themselves.
export function CopyField({ label, name, value }: { label: string; name: string; value: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<"" | "copied" | "select">("");

  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus(""), 3000);
    return () => clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      input.current?.select();
      setStatus("select");
    }
  }

  return (
    <div>
      <label htmlFor={name} className="mb-1.5 block text-sm font-medium">
        {label}
      </label>
      <div className="flex gap-2">
        <input
          ref={input}
          id={name}
          readOnly
          value={value}
          onFocus={(event) => event.currentTarget.select()}
          spellCheck={false}
          className="h-10 w-full min-w-0 rounded-md border border-stone-300 bg-white px-3 font-mono text-sm shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500 dark:border-stone-700 dark:bg-stone-900"
        />
        <button type="button" onClick={copy} className={secondary}>
          Copy
        </button>
      </div>
      <p role="status" className="mt-1.5 min-h-5 text-sm text-stone-500 dark:text-stone-400">
        {status === "copied" ? "Copied." : status === "select" ? "Selected: copy it with your keyboard." : ""}
      </p>
    </div>
  );
}
