import { prepareDatabase } from "./app-login";
import { connect } from "./db-connect";

const { db, client } = await connect();
try {
  await prepareDatabase(db);
  console.log("migrate: database is up to date");
} finally {
  await client.end();
}
