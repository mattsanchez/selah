"use client";

import { useEffect, useEffectEvent, useState } from "react";

export function ReadingTracker({ save, resume, initial }: {
  save: (id: number) => Promise<boolean>; resume?: number; initial: number;
}) {
  const [failed, setFailed] = useState(false);
  const persist = useEffectEvent(save);
  useEffect(() => {
    const selector = "main [data-verse-id], main [data-verse-row]";
    const verses = Array.from(document.querySelectorAll<HTMLElement>(selector));
    const id = (el: HTMLElement) => Number(el.dataset.verseId ?? el.dataset.verseRow);
    const target = verses.find(el => id(el) === resume);
    target?.scrollIntoView({ block: "start" });
    let current = target ? id(target) : initial;
    let moved = false;
    let timer: ReturnType<typeof setTimeout>;
    let active = true;
    let saved: number | undefined;
    function schedule() {
      clearTimeout(timer);
      if (document.hidden) return;
      timer = setTimeout(async () => {
        if (moved) {
          const visible = verses.find(el => el.getBoundingClientRect().bottom > 0);
          if (visible) current = id(visible);
        }
        if (current === saved) return;
        const next = current;
        const ok = await persist(next).catch(() => false);
        if (!active) return;
        if (ok) saved = next;
        setFailed(!ok);
      }, 900);
    }
    function scroll() {
      moved = true;
      schedule();
    }
    schedule();
    window.addEventListener("scroll", scroll, { passive: true });
    window.addEventListener("online", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("scroll", scroll);
      window.removeEventListener("online", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [resume, initial]);
  return failed ? <p role="status">Reading position couldn’t be saved. Reload to retry.</p> : null;
}
