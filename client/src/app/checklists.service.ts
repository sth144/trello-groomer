import { HttpClient } from "@angular/common/http";
import { Injectable, inject } from "@angular/core";
import { Observable } from "rxjs";

export type CheckItemState = "complete" | "incomplete";

export interface ViewCheckItem {
  id: string;
  name: string;
  state: CheckItemState;
}

export interface ViewChecklist {
  id: string;
  name: string;
  /** Trello keys the toggle write off the card, so every checklist carries its card id */
  cardId: string;
  total: number;
  complete: number;
  checkItems: ViewCheckItem[];
}

export interface ViewCard {
  id: string;
  name: string;
  due: string | null;
  listName: string | null;
  shortUrl: string | null;
}

export interface View {
  key: string;
  label: string;
  card: ViewCard | null;
  checklists: ViewChecklist[];
  capturedAt: string;
  ageSeconds: number;
}

export interface Identity {
  authEnabled: boolean;
  user: { id: string; username: string; displayName: string } | null;
}

export interface ChecklistCompletionMetric {
  year: number;
  timeZone: string;
  count: number;
  boards: Record<string, number>;
  backfillComplete: boolean;
  lastSync: string | null;
}

export interface ChecklistActionRow {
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

export interface ChecklistActionPage {
  rows: ChecklistActionRow[];
  total: number;
  offset: number;
  limit: number;
  backfillComplete: boolean;
  months: number[];
}

@Injectable({ providedIn: "root" })
export class ChecklistsService {
  private http = inject(HttpClient);

  getViews(): Observable<View[]> {
    return this.http.get<View[]>("/api/views");
  }

  getIdentity(): Observable<Identity> {
    return this.http.get<Identity>("/api/me");
  }

  getChecklistCompletions(year: number): Observable<ChecklistCompletionMetric> {
    return this.http.get<ChecklistCompletionMetric>(
      `/api/metrics/checklist-completions?year=${year}`
    );
  }

  searchChecklistActions(
    filters: Record<string, string | number>
  ): Observable<ChecklistActionPage> {
    const params = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
      if (value !== "") params.set(key, String(value));
    });
    return this.http.get<ChecklistActionPage>(
      `/api/metrics/checklist-actions?${params}`
    );
  }

  /**
   * rebuild the board from Trello rather than reading the groomer's last snapshot. Slow — around a
   * dozen sequential Trello requests — so it is only ever triggered by hand.
   */
  pullFromTrello(board = "todo"): Observable<{ cards: number }> {
    return this.http.post<{ cards: number }>(`/api/refresh/${board}`, {});
  }

  setCheckItemState(
    cardId: string,
    checkItemId: string,
    state: CheckItemState
  ): Observable<ViewCheckItem> {
    return this.http.put<ViewCheckItem>(
      `/api/cards/${cardId}/checkItem/${checkItemId}`,
      { state }
    );
  }

  renameCheckItem(
    cardId: string,
    checkItemId: string,
    name: string
  ): Observable<ViewCheckItem> {
    return this.http.put<ViewCheckItem>(
      `/api/cards/${cardId}/checkItem/${checkItemId}`,
      { name }
    );
  }

  addCheckItem(checklistId: string, name: string): Observable<ViewCheckItem> {
    return this.http.post<ViewCheckItem>(
      `/api/checklists/${checklistId}/checkItems`,
      { name }
    );
  }

  reorderCheckItem(
    cardId: string,
    checklistId: string,
    checkItemId: string,
    direction: "up" | "down"
  ): Observable<{ ids: string[] }> {
    return this.http.put<{ ids: string[] }>(
      `/api/cards/${cardId}/checklists/${checklistId}/checkItems/${checkItemId}/position`,
      { direction }
    );
  }
}
