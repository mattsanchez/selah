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

function summary({ state, embedded, total }: EmbeddingStatus): string {
  const of = `${number(embedded)} of ${number(total)} passages embedded`;
  if (state === "running") return total > 0 ? `Embedding: ${of}.` : "Starting…";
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
      {status.message && <FormMessage kind="error">{status.message}</FormMessage>}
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
function SteppedEmbeddingPanel({ initial }: { initial: EmbeddingStatus }) {
  const router = useRouter();
  // The last step's answer, until the page's own reading is newer.
  const [stepped, setStepped] = useState<{ status: EmbeddingStatus; over: EmbeddingStatus } | null>(null);
  const status = stepped?.over === initial ? stepped.status : initial;
  const [working, setWorking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const stopping = useRef(false);
  // Another tab holds the job: follow it from here. A step that was cut off
  // shows as "stalled" once its lease has run out, and may be continued.
  const elsewhere = !working && status.state === "running";
  useEffect(() => {
    if (status.state !== "running" || working) return;
    const timer = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [status.state, working, router]);

  async function run() {
    stopping.current = false;
    setWorking(true);
    setNote(null);
    try {
      let before = `${status.embedded}/${status.writing ?? 0}`;
      for (;;) {
        const step = await embedNextBatchAction();
        setStepped({ status: step.status, over: initial });
        if (step.result === "busy") {
          setNote("Another run is already embedding. This page follows it.");
          break;
        }
        if (step.result !== "more" || stopping.current) break;
        // A step that got nothing done would only be asked for again.
        const after = `${step.status.embedded}/${step.status.writing ?? 0}`;
        if (after === before) {
          setNote("That step got nothing done in its time. Try Continue again later.");
          break;
        }
        before = after;
      }
    } catch {
      setNote("The page lost touch with the server. What was finished is kept; continuing picks up from there.");
    } finally {
      setWorking(false);
      router.refresh();
    }
  }

  const writing = status.writing ?? 0;
  const done = status.state === "done" && writing === 0;
  return (
    <div data-embedding-state={working ? "running" : status.state} data-embedding-steps className="space-y-3">
      <p role={working ? "status" : undefined} className="text-sm text-stone-600 dark:text-stone-400">
        {working && status.state !== "done" ? `Embedding: ${number(status.embedded)} of ${number(status.total)} passages embedded.` : summary(status)}
      </p>
      {working && status.total > 0 && (
        <progress value={status.embedded} max={status.total} aria-label="Passages embedded" className="w-full" />
      )}
      {writing > 0 && <p className="text-sm text-stone-600 dark:text-stone-400">{writingLine(writing)}</p>}
      <p className="text-xs text-stone-500 dark:text-stone-400">
        Each step sends up to 1,024 passages (or notes) to Voyage AI and saves what comes back. Steps go on while
        this page is open; closing it or pressing Stop ends them after the current one.
      </p>
      {status.message && <FormMessage kind="error">{status.message}</FormMessage>}
      {note && <p className="text-sm text-stone-600 dark:text-stone-400">{note}</p>}
      {working ? (
        <Button type="button" onClick={() => (stopping.current = true)}>
          Stop after this step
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
