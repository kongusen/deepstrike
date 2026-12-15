// Export only the verified projection input, never evidence bytes or private keys.
import { openLog, transaction } from "./dist/index.js";

const [app, directory] = process.argv.slice(2);
if (!["release", "aiprd"].includes(app) || !directory)
  throw new Error("Usage: node export.mjs release|aiprd DIR");
const { db, blobs } = openLog(directory, false, true);
try {
  const input = await transaction(db, async () => {
    if (app === "release") {
      const { replay } = await import("../release-acceptance/dist/ledger.js");
      let ledger;
      await replay(db, blobs, log => { ledger = log; });
      return ledger;
    }
    const { replay } = await import("../aiprd-review/dist/ledger.js");
    return (await replay(db, blobs)).ledger;
  }, true);
  console.log(JSON.stringify(input));
} finally {
  db.close();
}
