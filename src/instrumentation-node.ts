import { checkCredentials } from "./db/app";

// Stops a production server that was given credentials row-level security
// does not apply to. In development the message is enough: every query is
// refused as well, and the server picks up a corrected database by itself.
export async function refuseUnsafeCredentials(): Promise<void> {
  try {
    await checkCredentials();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    if (process.env.NODE_ENV === "production") process.exit(1);
  }
}
