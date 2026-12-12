import { FormMessage } from "@/components/ui/field";
import type { HostedSetup } from "@/lib/identity/owner-link";

// Why a hosted /setup cannot say whether the site has its owner: never taken
// to mean that it has, or that it has not.
const REASONS: Record<Extract<HostedSetup, { state: "unavailable" }>["reason"], string> = {
  "sign-in": "This site's sign-in is not set up yet.",
  site: "This site is not ready yet: the person who runs it has not finished setting it up.",
  database: "Selah cannot reach its database just now. Try again in a few minutes.",
};

export function UnavailableSetup({ reason }: { reason: keyof typeof REASONS }) {
  return (
    <div className="space-y-3" data-reason={reason}>
      <FormMessage kind="error">Setup is not available right now.</FormMessage>
      <p>{REASONS[reason]} If it stays this way, tell the person who runs this site.</p>
    </div>
  );
}
