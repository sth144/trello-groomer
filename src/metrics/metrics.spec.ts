import { expect } from "chai";
import { mkdtempSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { get } from "http";
import { FetchActions, PAGE_SIZE, syncBoardActions } from "./collector";
import { ACTION_TYPE, MetricAction, MetricStore } from "./store";
import { createApiServer } from "../api/server";

function action(
  id: string,
  date: string,
  itemId: string,
  member = "owner",
  state = "complete"
): MetricAction {
  return {
    id,
    type: ACTION_TYPE,
    date,
    idMemberCreator: member,
    data: { checkItem: { id: itemId, state }, card: { id: "card" } },
  };
}

describe("checklist metrics", () => {
  let dir: string;
  let store: MetricStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trello-metrics-"));
    store = new MetricStore(dir);
  });
  afterEach(() => require("fs").rmSync(dir, { recursive: true, force: true }));

  it("counts a unique item once per Chicago year and only for the token owner", () => {
    store.savePage(
      "todo",
      [
        action("a1", "2027-01-01T05:59:00Z", "item-a"), // Dec 31 in Chicago
        action("a2", "2027-01-01T06:01:00Z", "item-a"),
        action("a3", "2027-02-01T00:00:00Z", "item-a"),
        action("a4", "2027-03-01T00:00:00Z", "item-b", "other"),
        action("a5", "2027-04-01T00:00:00Z", "item-c", "owner", "incomplete"),
      ],
      { backfillComplete: true }
    );
    store.savePage("work", [action("a6", "2027-05-01T00:00:00Z", "item-a")], {
      backfillComplete: true,
    });
    expect(store.summary(2026, "owner", ["todo", "work"]).count).to.equal(1);
    const summary = store.summary(2027, "owner", ["todo", "work"]);
    expect(summary.count).to.equal(1);
    expect(summary.boards).to.deep.equal({ todo: 1, work: 0 });
    expect(summary.backfillComplete).to.equal(true);
  });

  it("searches action history by Chicago year and aggregates every matching page", () => {
    const actions = [
      action("a1", "2027-01-01T05:30:00Z", "item-a"),
      action("a2", "2026-12-15T12:00:00Z", "item-b"),
      action("a3", "2027-01-01T06:30:00Z", "item-c"),
      action("a4", "2026-12-15T12:00:00Z", "item-d", "other"),
    ];
    store.savePage("todo", actions, { backfillComplete: true });
    store.savePage("todo", [actions[0]], { backfillComplete: true });
    const result = store.searchActions(["todo"], "owner", {
      year: 2026,
      offset: 0,
      limit: 1,
    });
    expect(result.total).to.equal(2);
    expect(result.rows).to.have.length(1);
    expect(result.months[11]).to.equal(2);
    expect(result.months.reduce((sum, count) => sum + count, 0)).to.equal(2);
  });

  it("backfills pages, resumes, and ignores repeated action IDs", async () => {
    const first = Array.from({ length: PAGE_SIZE }, (_, i) =>
      action(
        String(1000 - i).padStart(24, "0"),
        "2025-01-01T12:00:00Z",
        `item-${i}`
      )
    );
    const old = [
      action("000000000000000000000700", "2024-01-01T12:00:00Z", "old"),
    ];
    const calls: (string | undefined)[] = [];
    const fetch: FetchActions = async (_boardId, before) => {
      calls.push(before);
      return before ? old : first;
    };
    const result = await syncBoardActions(store, "todo", "board-id", fetch, 1);
    expect(result).to.deep.equal({
      fetched: PAGE_SIZE + 1,
      backfillComplete: true,
    });
    expect(calls).to.deep.equal([undefined, first[first.length - 1].id]);
    expect(store.summary(2024, "owner", ["todo"]).count).to.equal(1);
    await syncBoardActions(store, "todo", "board-id", fetch, 1);
    expect(store.summary(2025, "owner", ["todo"]).count).to.equal(PAGE_SIZE);
    expect(readdirSync(join(dir, "actions.todo"))).to.have.length(2);
  });

  it("keeps the cursor at the old high-water mark until all new pages are fetched", async () => {
    const initial = [
      action("000000000000000000000100", "2025-01-01T12:00:00Z", "old"),
    ];
    await syncBoardActions(
      store,
      "todo",
      "board-id",
      async (_boardId, before) => (before ? [] : initial),
      1
    );
    const latest = Array.from({ length: PAGE_SIZE }, (_, i) =>
      action(
        String(500 - i).padStart(24, "0"),
        "2025-02-01T12:00:00Z",
        `new-${i}`
      )
    );
    const older = [
      action("000000000000000000000150", "2025-02-01T12:00:00Z", "new-last"),
      initial[0],
    ];
    const fetch: FetchActions = async (_boardId, before) =>
      before ? older : latest;
    await syncBoardActions(store, "todo", "board-id", fetch, 1);
    expect(store.summary(2025, "owner", ["todo"]).count).to.equal(
      PAGE_SIZE + 2
    );
    expect(store.getCursor("todo").newestId).to.equal(latest[0].id);
  });

  it("serves the badge count through the API", async () => {
    const cacheDir = join(dir, "cache");
    const apiStore = new MetricStore(join(cacheDir, "metrics"));
    apiStore.setOwnerId("owner");
    apiStore.savePage(
      "todo",
      [action("a1", "2026-06-01T12:00:00Z", "item-a")],
      {
        backfillComplete: true,
        lastSync: "2026-06-02T00:00:00Z",
      }
    );
    const app = createApiServer({
      cacheDir,
      clientDir: join(dir, "missing-client"),
      secrets: { key: "unused", token: "unused" },
      metricsBoards: ["todo"],
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.on("listening", resolve));
    try {
      const response = await new Promise<{ status: number; body: any }>(
        (resolve, reject) => {
          get(
            `http://127.0.0.1:${server.address().port}/api/metrics/checklist-completions?year=2026`,
            (res) => {
              let body = "";
              res.on("data", (chunk) => (body += chunk));
              res.on("end", () =>
                resolve({ status: res.statusCode, body: JSON.parse(body) })
              );
            }
          ).on("error", reject);
        }
      );
      expect(response.status).to.equal(200);
      expect(response.body.count).to.equal(1);
      expect(response.body.backfillComplete).to.equal(true);
      const actionsResponse = await new Promise<{ status: number; body: any }>(
        (resolve, reject) => {
          get(
            `http://127.0.0.1:${server.address().port}/api/metrics/checklist-actions?year=2026&limit=1`,
            (res) => {
              let body = "";
              res.on("data", (chunk) => (body += chunk));
              res.on("end", () =>
                resolve({ status: res.statusCode, body: JSON.parse(body) })
              );
            }
          ).on("error", reject);
        }
      );
      expect(actionsResponse.status).to.equal(200);
      expect(actionsResponse.body.total).to.equal(1);
      expect(actionsResponse.body.months[5]).to.equal(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
