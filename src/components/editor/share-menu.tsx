"use client";

import { Popover } from "radix-ui";
import { useState } from "react";

import { listSharesAction, shareItemAction, unshareItemAction, type SharesResult } from "@/app/items/actions";
import { sharedItemPath } from "@/lib/items-url";

type ShareMenuProps = {
  kind: "reflection" | "note";
  // The writer's own handle, which others share with them by.
  ownHandle: string;
  // Saves what is not saved yet (making the post if it is new) and returns
  // its id, or undefined when there is nothing to share.
  save: () => Promise<string | undefined>;
  blocked?: string;
};

const pill =
  "h-8 cursor-pointer rounded-full border border-stone-300 px-4 text-sm font-medium text-stone-700 hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800";
const primary =
  "h-8 shrink-0 cursor-pointer rounded-full bg-stone-900 px-4 text-sm font-medium text-stone-50 hover:bg-stone-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-500 disabled:cursor-wait disabled:opacity-60 dark:bg-stone-100 dark:text-stone-900 dark:hover:bg-stone-300";
const quiet =
  "cursor-pointer text-sm text-stone-600 underline-offset-4 hover:underline disabled:cursor-wait dark:text-stone-300";

// "Share": naming readers of a reflection or a note by their exact handle,
// and taking them off. A named reader reads it, read only, as it is saved:
// later changes and autosaves too, until they are taken off. Separate from
// publishing: a shared post stays private to everyone else.
export function ShareMenu({ kind, ownHandle, save, blocked }: ShareMenuProps) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState<string | undefined>();
  const [handles, setHandles] = useState<string[] | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (work: (id: string) => Promise<SharesResult>, after?: () => void) => {
    if (blocked) {
      setError(blocked);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await save();
      if (!saved) {
        setError(kind === "note" ? "Write the note first." : "Write something first.");
        return;
      }
      setId(saved);
      const result = await work(saved);
      if (result.handles) setHandles(result.handles);
      if (!result.ok) setError(result.formError);
      else after?.();
    } catch {
      setError("Could not reach the server. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  const link = id && typeof window !== "undefined" ? `${window.location.origin}${sharedItemPath(id)}` : undefined;

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setError(null);
        if (next) void run((saved) => listSharesAction({ id: saved }));
      }}
    >
      <Popover.Trigger asChild>
        <button type="button" data-share-count={handles?.length ?? undefined} className={pill}>
          Share
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={8} aria-label="Share" className="editor-popover w-80">
          <p className="text-sm font-semibold">Share with named readers</p>
          <p data-share-explainer className="mt-1 text-xs text-stone-600 dark:text-stone-400">
            They can read this {kind === "reflection" ? "journal" : kind}, but not change it. They see it as you save it: your later changes, autosaves
            included, until you stop sharing. It stays unpublished for everyone else.
          </p>
          <form
            className="mt-3 flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run((saved) => shareItemAction({ id: saved, handle: typed }), () => setTyped(""));
            }}
          >
            <label className="min-w-0 flex-1">
              <span className="sr-only">Their handle</span>
              <input
                type="text"
                name="handle"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                placeholder="Their exact handle"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                className="h-8 w-full rounded-md border border-stone-300 bg-transparent px-2 text-sm dark:border-stone-700"
              />
            </label>
            <button type="submit" disabled={busy} className={primary}>
              Share
            </button>
          </form>
          {error && (
            <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-400">
              {error}
            </p>
          )}
          {handles && handles.length > 0 && (
            <>
              <ul aria-label="Shared with" className="mt-3 space-y-1">
                {handles.map((handle) => (
                  <li key={handle} className="flex items-center justify-between gap-2 text-sm">
                    <span>@{handle}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void run((saved) => unshareItemAction({ id: saved, handle }))}
                      className={quiet}
                      aria-label={`Stop sharing with @${handle}`}
                    >
                      Stop sharing
                    </button>
                  </li>
                ))}
              </ul>
              {link && (
                <p className="mt-3 text-xs text-stone-600 dark:text-stone-400">
                  Send them this link; it opens for them only, signed in:{" "}
                  <span data-share-link className="break-all font-mono text-stone-800 dark:text-stone-200">
                    {link}
                  </span>
                </p>
              )}
            </>
          )}
          {handles && handles.length === 0 && (
            <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">Not shared with anyone.</p>
          )}
          <p className="mt-3 border-t border-stone-200 pt-2 text-xs text-stone-500 dark:border-stone-700 dark:text-stone-400">
            Others share with you by your handle, @{ownHandle}.
          </p>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
