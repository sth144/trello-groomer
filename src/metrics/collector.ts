import { MetricAction, MetricStore, BoardCursor, ACTION_TYPE } from "./store";
import { closeSync, openSync, statSync, unlinkSync } from "fs";
import { join } from "path";

export const PAGE_SIZE = 300;
export type FetchActions = (
  boardId: string,
  before?: string
) => Promise<MetricAction[]>;

export function trelloActionFetcher(secrets: {
  key: string;
  token: string;
}): FetchActions {
  const https = require("https");
  const fetchOnce: FetchActions = (boardId: string, before?: string) =>
    new Promise((resolve, reject) => {
      const params = new URLSearchParams({
        key: secrets.key,
        token: secrets.token,
        filter: ACTION_TYPE,
        limit: String(PAGE_SIZE),
        fields: "id,type,date,idMemberCreator,data",
      });
      if (before) params.set("before", before);
      const request = https.get(
        `https://api.trello.com/1/boards/${encodeURIComponent(boardId)}/actions?${params}`,
        (response: any) => {
          let body = "";
          response.on("data", (chunk: string) => (body += chunk));
          response.on("end", () => {
            if (response.statusCode !== 200) {
              reject(
                new Error(
                  `Trello actions request failed with HTTP ${response.statusCode}`
                )
              );
              return;
            }
            try {
              const actions = JSON.parse(body);
              if (!Array.isArray(actions))
                throw new Error("Trello returned non-array actions");
              resolve(actions);
            } catch (error) {
              reject(error);
            }
          });
        }
      );
      request.setTimeout(20000, () =>
        request.destroy(new Error("Trello actions request timed out"))
      );
      request.on("error", reject);
    });
  return async (boardId: string, before?: string) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetchOnce(boardId, before);
      } catch (error) {
        if (attempt === 2) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, 2000 * (attempt + 1))
        );
      }
    }
    throw new Error("Trello actions request failed");
  };
}

export async function syncBoardActions(
  store: MetricStore,
  board: string,
  boardId: string,
  fetchActions: FetchActions,
  maxBackfillPages: number = 1
): Promise<{ fetched: number; backfillComplete: boolean }> {
  let cursor = store.getCursor(board);
  let fetched = 0;
  let before: string | undefined;
  const previousNewest = cursor.newestId;
  let newestSeen: string | undefined;
  const freshActions: MetricAction[] = [];

  // Catch up to the previous high-water mark. A busy board may require several pages.
  do {
    const page = await fetchActions(boardId, before);
    if (before && page.length && page[page.length - 1].id >= before) {
      throw new Error(`Trello actions pagination did not advance for ${board}`);
    }
    if (!newestSeen && page.length) newestSeen = page[0].id;
    const fresh = previousNewest
      ? page.filter((action) => action.id > previousNewest)
      : page;
    freshActions.push(...fresh);
    if (
      !previousNewest ||
      page.length < PAGE_SIZE ||
      fresh.length < page.length
    )
      break;
    before = page[page.length - 1].id;
  } while (before);

  if (freshActions.length) {
    cursor = {
      ...cursor,
      newestId: newestSeen,
      oldestId: cursor.oldestId || freshActions[freshActions.length - 1].id,
      lastSync: new Date().toISOString(),
    };
    store.savePage(board, freshActions, cursor);
    fetched += freshActions.length;
  }

  if (!cursor.newestId) {
    cursor = {
      ...cursor,
      backfillComplete: true,
      lastSync: new Date().toISOString(),
    };
    store.savePage(board, [], cursor);
    return { fetched, backfillComplete: true };
  }

  for (let i = 0; i < maxBackfillPages && !cursor.backfillComplete; i++) {
    const page = await fetchActions(boardId, cursor.oldestId);
    if (page.length && page[page.length - 1].id >= cursor.oldestId) {
      throw new Error(`Trello actions backfill did not advance for ${board}`);
    }
    if (page.length) {
      store.savePage(board, page, {
        ...cursor,
        oldestId: page[page.length - 1].id,
        backfillComplete: page.length < PAGE_SIZE,
        lastSync: new Date().toISOString(),
      });
      fetched += page.length;
    } else {
      store.savePage(board, [], {
        ...cursor,
        backfillComplete: true,
        lastSync: new Date().toISOString(),
      });
    }
    cursor = store.getCursor(board);
  }
  if (cursor.backfillComplete) {
    store.savePage(board, [], {
      ...cursor,
      lastSync: new Date().toISOString(),
    });
  }
  return { fetched, backfillComplete: cursor.backfillComplete };
}

export async function trelloTokenOwner(secrets: {
  key: string;
  token: string;
}): Promise<string> {
  const https = require("https");
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      key: secrets.key,
      token: secrets.token,
      fields: "id",
    });
    const request = https.get(
      `https://api.trello.com/1/members/me?${params}`,
      (response: any) => {
        let body = "";
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(
              new Error(
                `Trello member request failed with HTTP ${response.statusCode}`
              )
            );
            return;
          }
          try {
            const member = JSON.parse(body);
            if (typeof member.id !== "string")
              throw new Error("Trello returned no token owner ID");
            resolve(member.id);
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    request.setTimeout(60000, () =>
      request.destroy(new Error("Trello member request timed out"))
    );
    request.on("error", reject);
  });
}

export async function collectConfiguredBoards(
  store: MetricStore,
  secrets: { key: string; token: string },
  boards: Record<string, { id: string }>,
  maxBackfillPages: number,
  report: (message: string) => void = () => undefined
): Promise<boolean> {
  const lockPath = join(store.dir, "collector.lock");
  let lock: number;
  try {
    lock = openSync(lockPath, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (Date.now() - statSync(lockPath).mtimeMs < 30 * 60 * 1000) {
      report("another collector is running");
      return false;
    }
    unlinkSync(lockPath);
    lock = openSync(lockPath, "wx");
  }
  try {
    store.setOwnerId(await trelloTokenOwner(secrets));
    const fetcher = trelloActionFetcher(secrets);
    let complete = true;
    for (const board of Object.keys(boards)) {
      if (!boards[board]?.id) continue;
      try {
        const result = await syncBoardActions(
          store,
          board,
          boards[board].id,
          fetcher,
          maxBackfillPages
        );
        report(
          `${board}: ${result.fetched} actions fetched, backfill ${result.backfillComplete ? "complete" : "pending"}`
        );
        complete = complete && result.backfillComplete;
      } catch (error) {
        report(`${board}: collection failed: ${error}`);
        complete = false;
      }
    }
    return complete;
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}
