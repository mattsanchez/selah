"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormMessage } from "@/components/ui/field";
import { SubmitButton } from "@/components/ui/submit-button";
import type { EmbeddingStatus } from "@/lib/embeddings/job";

import { embedNextBatchAction, startEmbeddingAction } from "./actions";

const REFRESH_MS = 3_000;

const number = (value: number) => value.toLocaleString("en");

// "42 seconds", "3 minutes", "2 hours": how long a wait is, roughly.
export function duration(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  const [count, unit] =
    seconds < 90 ? [seconds, "second"] : seconds < 90 * 60 ? [Math.round(seconds / 60), "minute"] : [Math.round(seconds / 3600), "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

const inARow = (level = 0) => (level > 1 ? " Voyage AI keeps refusing, so each wait is longer than the last." : "");

function summary({ state, embedded, total, retryInMs, rateLimits }: EmbeddingStatus): string {
  const of = `${number(embedded)} of ${number(total)} passages embedded`;
  if (state === "running") return total > 0 ? `Embedding: ${of}.` : "Starting…";
  if (state === "waiting") {
    return `Paused for Voyage AI's rate limit: ${of}. The next step may start in about ${duration(retryInMs ?? 0)}; Continue waits until then.${inARow(rateLimits)}`;
  }
  if (state === "done") return `All ${number(total)} passages are embedded. Search by meaning and related passages are on.`;
  if (state === "stalled") return `The run stopped before it finished: ${of}.`;
  if (embedded === 0) {
    return `${number(total)} passages to embed. The BSB and the WEB together are about 4 million tokens: about $0.25, inside Voyage AI's free allowance.`;
  }
  return `${of}.`;
}

const writingLine = (count: number) =>
  `${number(count)} ${count === 1 ? "note or reflection" : "notes and reflections"} of yours ${count === 1 ? "is" : "are"} waiting to be embedded.`;

// How far the install is with embedding the Bible, and the button that starts
// or continues it. While a run works the page reads its progress again every
// few seconds. `steps`: a hosted install, where the page runs the work one
// bounded request at a time, and only while it is open.
export function EmbeddingPanel({ status, steps = false }: { status: EmbeddingStatus; steps?: boolean }) {
  if (steps && status.state !== "off") return <SteppedEmbeddingPanel initial={status} />;
  return <BackgroundEmbeddingPanel status={status} />;
}

function BackgroundEmbeddingPanel({ status }: { status: EmbeddingStatus }) {
  const router = useRouter();
  const running = status.state === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [running, router]);

  if (status.state === "off") {
    return (
      <p data-embedding-state="off" className="text-sm text-stone-600 dark:text-stone-400">
        Add a Voyage AI key above to search the Bible and your own writing by meaning, and to find
        related passages. Keyword search works without one.
      </p>
    );
  }
  return (
    <div data-embedding-state={status.state} className="space-y-3">
      <p role={running ? "status" : undefined} className="text-sm text-stone-600 dark:text-stone-400">
        {summary(status)}
      </p>
      {running && status.total > 0 && (
        <progress value={status.embedded} max={status.total} aria-label="Passages embedded" className="w-full" />
      )}
      {status.message &&
        (status.state === "waiting" ? (
          <p className="text-sm text-stone-600 dark:text-stone-400">{status.message}</p>
        ) : (
          <FormMessage kind="error">{status.message}</FormMessage>
        ))}
      {!running && status.state !== "done" && (
        <form action={startEmbeddingAction}>
          <SubmitButton>{status.embedded === 0 ? "Start" : "Continue"}</SubmitButton>
        </form>
      )}
    </div>
  );
}

// Hosted: each press of Start or Continue asks for one step, and then the
// next, while there is more, until the owner stops it, a step fails or this
// page is closed. Nothing runs without the page; nothing is paid for twice.
// A rate limit ends a step; the page waits out what the server says (Voyage's
// Retry-After, or a backoff) in the browser, and asks again after it. The
// server refuses any step before then, from this tab, a reload or another.
function SteppedEmbeddingPanel({ initial }: { initial: EmbeddingStatus }) {
  const router = useRouter();
  // The last step's answer, until the page's own reading is newer.
  const [stepped, setStepped] = useState<{ status: EmbeddingStatus; over: EmbeddingStatus } | null>(null);
  const status = stepped?.over === initial ? stepped.status : initial;
  const [working, setWorking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // While a rate limit's wait runs: when it ends, by this browser's clock, and now.
  const [waitUntil, setWaitUntil] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const stopping = useRef(false);
  // Ends a wait early, for Stop.
  const wake = useRef<(() => void) | null>(null);
  // Another tab holds the job: follow it from here. A step that was cut off
  // shows as "stalled" once its lease has run out, and may be continued.
  const elsewhere = !working && status.state === "running";
  useEffect(() => {
    if (status.state !== "running" || working) return;
    const timer = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [status.state, working, router]);
  useEffect(() => {
    if (waitUntil === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [waitUntil]);

  function pause(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(end, ms);
      function end() {
        clearTimeout(timer);
        wake.current = null;
        resolve();
      }
      wake.current = end;
    });
  }

  function stop() {
    stopping.current = true;
    wake.current?.();
  }

  async function run() {
    stopping.current = false;
    setWorking(true);
    setNote(null);
    try {
      const progress = (of: EmbeddingStatus) => `${of.embedded}/${of.writing ?? 0}`;
      let before = progress(status);
      for (;;) {
        const step = await embedNextBatchAction();
        setStepped({ status: step.status, over: initial });
        if (step.result === "busy") {
          setNote("Another run is already embedding. This page follows it.");
          break;
        }
        if (stopping.current) break;
        if (step.result === "waiting") {
          // The server's count, so this clock need not agree with it; a
          // second at least, and up to one more at random, so that two tabs
          // do not ask at the same moment.
          const ms = Math.max(1_000, step.status.retryInMs ?? 0) + Math.round(Math.random() * 1_000);
          const from = Date.now();
          setNow(from);
          setWaitUntil(from + ms);
          await pause(ms);
          setWaitUntil(null);
          if (stopping.current) break;
          before = progress(step.status);
          continue;
        }
        if (step.result !== "more") break;
        // A step that got nothing done would only be asked for again.
        const after = progress(step.status);
        if (after === before) {
          setNote("That step got nothing done in its time. Try Continue again later.");
          break;
        }
        before = after;
      }
    } catch {
      setNote("The page lost touch with the server. What was finished is kept; continuing picks up from there.");
    } finally {
      wake.current = null;
      setWaitUntil(null);
      setWorking(false);
      router.refresh();
    }
  }

  const writing = status.writing ?? 0;
  const done = status.state === "done" && writing === 0;
  const waiting = working && waitUntil !== null;
  const of = `${number(status.embedded)} of ${number(status.total)} passages embedded`;
  let line = summary(status);
  if (waiting) {
    const left = Math.max(0, waitUntil - now);
    line = `Paused for Voyage AI's rate limit: ${of}. The next step starts in ${duration(left)}, at ${new Date(waitUntil).toLocaleTimeString()}; nothing is sent until then.${inARow(status.rateLimits)}`;
  } else if (working && status.state !== "done") {
    line = `Embedding: ${of}.`;
  }
  return (
    <div
      data-embedding-state={waiting ? "waiting" : working ? "running" : status.state}
      data-embedding-steps
      data-rate-limits={status.rateLimits ?? 0}
      className="space-y-3"
    >
      <p role={working ? "status" : undefined} className="text-sm text-stone-600 dark:text-stone-400">
        {line}
      </p>
      {(working || status.state === "waiting") && status.total > 0 && (
        <progress value={status.embedded} max={status.total} aria-label="Passages embedded" className="w-full" />
      )}
      {writing > 0 && <p className="text-sm text-stone-600 dark:text-stone-400">{writingLine(writing)}</p>}
      <p className="text-xs text-stone-500 dark:text-stone-400">
        Each step sends up to 1,024 passages (or notes) to Voyage AI and saves what comes back. Steps go on while
        this page is open; closing it or pressing Stop ends them after the current one. When Voyage AI&apos;s rate
        limit is reached, the page waits as long as Voyage asks, or longer each time, and then goes on by itself.
      </p>
      {status.message &&
        (status.state === "waiting" ? (
          <p className="text-sm text-stone-600 dark:text-stone-400">{status.message}</p>
        ) : (
          <FormMessage kind="error">{status.message}</FormMessage>
        ))}
      {note && <p className="text-sm text-stone-600 dark:text-stone-400">{note}</p>}
      {working ? (
        <Button type="button" onClick={stop}>
          {waiting ? "Stop" : "Stop after this step"}
        </Button>
      ) : (
        !done &&
        !elsewhere && (
          <Button type="button" onClick={() => void run()}>
            {status.embedded === 0 && writing === 0 ? "Start" : "Continue"}
          </Button>
        )
      )}
    </div>
  );
}
