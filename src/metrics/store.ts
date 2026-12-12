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
