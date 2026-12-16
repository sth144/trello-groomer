import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "fs";
import { gzipSync, gunzipSync } from "zlib";
import { join } from "path";

export const METRICS_TIME_ZONE = "America/Chicago";
export const ACTION_TYPE = "updateCheckItemStateOnCard";

export interface MetricAction {
  id: string;
  type: string;
  date: string;
  idMemberCreator: string;
  data: {
    board?: { id?: string };
    card?: { id?: string; name?: string };
    checklist?: { id?: string; name?: string };
    checkItem?: { id?: string; name?: string; state?: string };
  };
}

export interface BoardCursor {
  newestId?: string;
  oldestId?: string;
  backfillComplete: boolean;
  lastSync?: string;
}

export interface MetricSummary {
  year: number;
  timeZone: string;
  count: number;
  boards: Record<string, number>;
  backfillComplete: boolean;
  lastSync: string | null;
}

export interface MetricActionRow {
  id: string;
  date: string;
  board: string;
  memberId: string;
  cardId: string;
  cardName: string;
  checklistName: string;
  itemId: string;
  itemName: string;
  state: string;
}

function safeName(name: string): string {
  if (!/^[a-z0-9_-]+$/i.test(name))
    throw new Error(`Invalid board name: ${name}`);
  return name;
}

function readJson<T>(path: string): T | undefined {
  return existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as T)
    : undefined;
}

export class MetricStore {
  constructor(public readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  public getOwnerId(): string | undefined {
    return readJson<{ id: string }>(join(this.dir, "owner.json"))?.id;
  }

  public setOwnerId(id: string): void {
    this.atomicJson(join(this.dir, "owner.json"), { id });
  }

  public getCursor(board: string): BoardCursor {
    return (
      readJson<BoardCursor>(this.cursorPath(board)) || {
        backfillComplete: false,
      }
    );
  }

  public savePage(
    board: string,
    actions: MetricAction[],
    cursor: BoardCursor
  ): void {
    if (actions.length > 0) {
      const dir = this.actionsPath(board);
      mkdirSync(dir, { recursive: true });
      const path = join(
        dir,
        `${actions[0].id}-${actions[actions.length - 1].id}.json.gz`
      );
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, gzipSync(JSON.stringify(actions), { level: 9 }));
      renameSync(temp, path);
    }
    this.atomicJson(this.cursorPath(board), cursor);
  }

  public summary(
    year: number,
    memberId: string,
    boards: string[]
  ): MetricSummary {
    const result: MetricSummary = {
      year,
      timeZone: METRICS_TIME_ZONE,
      count: 0,
      boards: {},
      backfillComplete: true,
      lastSync: null,
    };
    const formatter = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      timeZone: METRICS_TIME_ZONE,
    });
    const countedIds = new Set<string>();
    for (const board of boards) {
      const cursor = this.getCursor(board);
      result.backfillComplete =
        result.backfillComplete && cursor.backfillComplete;
      if (
        cursor.lastSync &&
        (!result.lastSync || cursor.lastSync < result.lastSync)
      ) {
        result.lastSync = cursor.lastSync;
      }
      const ids = new Set<string>();
      const seenActions = new Set<string>();
      const dir = this.actionsPath(board);
      if (existsSync(dir)) {
        for (const file of readdirSync(dir).filter((name) =>
          name.endsWith(".json.gz")
        )) {
          const actions = JSON.parse(
            gunzipSync(readFileSync(join(dir, file))).toString("utf8")
          ) as MetricAction[];
          for (const action of actions) {
            if (seenActions.has(action.id)) continue;
            seenActions.add(action.id);
            if (
              action.type !== ACTION_TYPE ||
              action.idMemberCreator !== memberId ||
              action.data?.checkItem?.state !== "complete" ||
              !action.data.checkItem.id ||
              formatter.format(new Date(action.date)) !== String(year)
            )
              continue;
            if (!countedIds.has(action.data.checkItem.id)) {
              countedIds.add(action.data.checkItem.id);
              ids.add(action.data.checkItem.id);
            }
          }
        }
      }
      result.boards[board] = ids.size;
      result.count += ids.size;
    }
    return result;
  }

  public searchActions(
    boards: string[],
    memberId: string,
    filters: {
      year?: number;
      from?: string;
      to?: string;
      board?: string;
      state?: string;
      q?: string;
      offset: number;
      limit: number;
    }
  ): {
    rows: MetricActionRow[];
    total: number;
    boards: Record<string, number>;
    months: number[];
  } {
    const rows: MetricActionRow[] = [];
    const counts: Record<string, number> = {};
    const months = new Array(12).fill(0);
    const query = (filters.q || "").trim().toLowerCase();
    const dateFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: METRICS_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    for (const board of boards) {
      if (filters.board && filters.board !== board) continue;
      const dir = this.actionsPath(board);
      if (!existsSync(dir)) {
        counts[board] = 0;
        continue;
      }
      const seen = new Set<string>();
      for (const file of readdirSync(dir).filter((name) =>
        name.endsWith(".json.gz")
      )) {
        const actions = JSON.parse(
          gunzipSync(readFileSync(join(dir, file))).toString("utf8")
        ) as MetricAction[];
        for (const action of actions) {
          if (seen.has(action.id)) continue;
          seen.add(action.id);
          if (
            action.idMemberCreator !== memberId ||
            action.type !== ACTION_TYPE
          )
            continue;
          const parts = dateFormatter.formatToParts(new Date(action.date));
          const year = Number(
            parts.find((part) => part.type === "year")?.value
          );
          const month = Number(
            parts.find((part) => part.type === "month")?.value
          );
          const day = parts.find((part) => part.type === "day")?.value;
          const date = `${year}-${String(month).padStart(2, "0")}-${day}`;
          const item = action.data?.checkItem;
          const card = action.data?.card;
          if (filters.year && year !== filters.year) continue;
          if (filters.from && date < filters.from) continue;
          if (filters.to && date > filters.to) continue;
          if (filters.state && item?.state !== filters.state) continue;
          const row: MetricActionRow = {
            id: action.id,
            date: action.date,
            board,
            memberId,
            cardId: card?.id || "",
            cardName: card?.name || "",
            checklistName: action.data?.checklist?.name || "",
            itemId: item?.id || "",
            itemName: item?.name || "",
            state: item?.state || "unknown",
          };
          if (
            query &&
            ![row.cardName, row.checklistName, row.itemName, row.state]
              .join(" ")
              .toLowerCase()
              .includes(query)
          )
            continue;
          rows.push(row);
          if (row.state === "complete") months[month - 1]++;
        }
      }
      counts[board] = rows.filter((row) => row.board === board).length;
    }
    rows.sort(
      (a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)
    );
    const total = rows.length;
    return {
      rows: rows.slice(filters.offset, filters.offset + filters.limit),
      total,
      boards: counts,
      months,
    };
  }

  private actionsPath(board: string): string {
    return join(this.dir, `actions.${safeName(board)}`);
  }

  private cursorPath(board: string): string {
    return join(this.dir, `cursor.${safeName(board)}.json`);
  }

  private atomicJson(path: string, value: unknown): void {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value));
    renameSync(temp, path);
  }
}
