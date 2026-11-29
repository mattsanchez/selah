import { sql } from "drizzle-orm";

import { configDb, loginDb, publicDb } from "@/db/app";
import { loadAiProvider } from "@/lib/ai/load";
import { hosted } from "@/lib/env";
import { getFirstBootStatus } from "@/lib/first-boot/store";
import { ownerExists } from "@/lib/owner";

export const dynamic = "force-dynamic";

// Reports whether the app can reach its database, which AI provider is
// active, whether the owner account exists and how first boot is going.
// A hosted install says only whether it works.
export async function GET() {
  if (hosted()) {
    const ok = await publicDb()
      .execute(sql`select 1 from site`)
      .then(() => true, () => false);
    return Response.json({ ok }, { status: ok ? 200 : 503 });
  }
  const provider = await loadAiProvider();
  const ai = { provider: provider.name, enabled: provider.enabled };

  try {
    const rows = await publicDb().execute<{ extversion: string }>(
      sql`select extversion from pg_extension where extname = 'vector'`,
    );
    const pgvector = rows[0]?.extversion ?? null;
    const ok = pgvector !== null;
    const firstBoot = await getFirstBootStatus(configDb());
    return Response.json(
      {
        ok,
        db: { ok: true, pgvector },
        ai,
        setup: { complete: await ownerExists(loginDb()) },
        firstBoot: {
          state: firstBoot.state,
          steps: firstBoot.steps.map(({ id, status }) => ({ id, status })),
        },
      },
      { status: ok ? 200 : 503 },
    );
  } catch {
    return Response.json(
      { ok: false, db: { ok: false, pgvector: null }, ai },
      { status: 503 },
    );
  }
}
