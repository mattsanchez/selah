import { seedFixture } from "../src/db/seed/fixture";
import { prepareDatabase } from "./app-login";
import { connect } from "./db-connect";

// Migrates the database, then loads the fixture the Playwright journeys run against.
const { db, client } = await connect();
try {
  await prepareDatabase(db);
  console.log("migrate: database is up to date");
  await seedFixture(db);
} finally {
  await client.end();
}
