import { parseArgs } from "node:util";

import { publicUrl, socialSignIn } from "../src/lib/env";
import { inviteLink } from "../src/lib/identity/invite-code";
import { setupLink } from "../src/lib/identity/owner-link";
import { connect } from "./db-connect";
import { createInvite, listInvites, listUsers, revokeInvite, setDisabled } from "./invites";

// The accounts of a hosted install, from an operator's machine, with the
// migrating role's DATABASE_URL: see docs/social-sign-in.md.
const USAGE = `Usage:
  pnpm accounts invite <email> [--handle ana] [--days 7] [--owner]   make an invite and print its link, once
                                                      (--owner: as \`pnpm pilot owner\`, at most 7 days)
  pnpm accounts invites                               list invites
  pnpm accounts revoke <invite id>
  pnpm accounts users                                 list users
  pnpm accounts disable <user id>
  pnpm accounts enable <user id>`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { days: { type: "string", default: "7" }, owner: { type: "boolean", default: false }, handle: { type: "string" } },
});
const [command, argument] = positionals;

async function run(): Promise<void> {
  if (["invite", "revoke", "disable", "enable"].includes(command) ? !argument : !["invites", "users"].includes(command)) {
    throw new Error(USAGE);
  }
  const { db, client } = await connect();
  try {
    if (command === "invite") {
      const social = socialSignIn();
      if (!social) {
        throw new Error(
          "An invite is to one site's sign-in: set SELAH_HOSTED, SELAH_URL, SELAH_SUPABASE_URL, " +
            "SELAH_SUPABASE_PUBLISHABLE_KEY and SELAH_SIGN_IN_PROVIDER as they are there.",
        );
      }
      const { code, email, expiresAt } = await createInvite(db, social, {
        email: argument,
        role: values.owner ? "owner" : "member",
        days: Number(values.days),
        handle: values.handle,
      });
      console.log(`For ${email}, with ${social.provider}, until ${expiresAt.toISOString()}:\n`);
      console.log(`  ${(values.owner ? setupLink : inviteLink)(publicUrl()!, code)}\n`);
      console.log("It works once and is not shown again. Send it to them only.");
    } else if (command === "invites") console.table(await listInvites(db));
    else if (command === "users") console.table(await listUsers(db));
    else {
      const done =
        command === "revoke" ? await revokeInvite(db, argument) : await setDisabled(db, argument, command === "disable");
      if (!done) throw new Error(command === "revoke" ? "There is no open invite with that id." : "There is no user with that id.");
      console.log("Done.");
    }
  } finally {
    await client.end();
  }
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
