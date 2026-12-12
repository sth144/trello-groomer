import { join } from "path";
import { collectConfiguredBoards } from "./collector";
import { MetricStore } from "./store";

const secrets = require("../../config/key.json");
const boards = require("../../config/boards.json");
const store = new MetricStore(join(process.cwd(), "cache", "metrics"));

async function main(): Promise<void> {
  let complete = false;
  while (!complete) {
    complete = await collectConfiguredBoards(
      store,
      secrets,
      boards,
      20,
      console.log
    );
    if (!complete) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  console.log("Historical checklist action backfill complete");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
