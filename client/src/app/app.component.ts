import {
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from "@angular/core";
import { DatePipe } from "@angular/common";
import {
  CheckItemState,
  ChecklistCompletionMetric,
  ChecklistActionRow,
  ChecklistsService,
  Identity,
  View,
  ViewCheckItem,
} from "./checklists.service";

const REFRESH_MS = 60_000;
const LOGIN_URL = "/auth/trello";

@Component({
  selector: "app-root",
  imports: [DatePipe],
  templateUrl: "./app.component.html",
  styleUrl: "./app.component.css",
})
export class AppComponent implements OnDestroy {
  private api = inject(ChecklistsService);
  readonly currentYear = Number(
    new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      timeZone: "America/Chicago",
    }).format(new Date())
  );

  views = signal<View[]>([]);
  page = signal<"lists" | "metrics">("lists");
  selectedYear = signal(this.currentYear);
  metric = signal<ChecklistCompletionMetric | null>(null);
  metricsLoading = signal(false);
  metricsError = signal<string | null>(null);
  actionRows = signal<ChecklistActionRow[]>([]);
  actionMonths = signal<number[]>(new Array(12).fill(0));
  actionTotal = signal(0);
  actionOffset = signal(0);
  actionQuery = signal("");
  actionBoard = signal("");
  actionState = signal("");
  actionFrom = signal("");
  actionTo = signal("");
  actionLoading = signal(false);
  actionError = signal<string | null>(null);
  private actionRequest = 0;
  loading = signal(true);
  /** a rebuild straight from Trello is in flight */
  pulling = signal(false);
  error = signal<string | null>(null);
  /** check items with a write in flight */
  pending = signal<ReadonlySet<string>>(new Set());
  reordering = signal<ReadonlySet<string>>(new Set());
  /**
   * states applied locally but not yet confirmed by Trello. An item renders from here while it
   * settles, but keeps its confirmed position in the list until the write lands.
   */
  optimistic = signal<Readonly<Record<string, CheckItemState>>>({});

  /** items still to do across all three lists — the one number worth reading at a glance */
  remaining = computed(
    () =>
      this.views()
        .flatMap((view) => view.checklists)
        .flatMap((checklist) => checklist.checkItems)
        .filter((item) => this.stateOf(item) === "incomplete").length
  );

  oldestSnapshotSeconds = computed(() => {
    const ages = this.views().map((view) => view.ageSeconds);
    return ages.length ? Math.max(...ages) : null;
  });

  identity = signal<Identity | null>(null);

  /** the check item whose name is open for editing */
  editing = signal<string | null>(null);
  private renameInput = viewChild<ElementRef<HTMLInputElement>>("rename");

  private timer = setInterval(() => {
    this.refresh();
    if (this.page() === "metrics") this.refreshMetrics();
  }, REFRESH_MS);

  constructor() {
    effect(() => this.renameInput()?.nativeElement.select());
    this.refresh();
    this.api.getIdentity().subscribe({
      next: (identity) => this.identity.set(identity),
      error: () => this.identity.set(null),
    });
  }

  ngOnDestroy(): void {
    clearInterval(this.timer);
  }

  openPage(page: "lists" | "metrics"): void {
    this.page.set(page);
    if (page === "metrics") {
      if (this.metric() === null) this.refreshMetrics(true);
      this.searchActions();
    }
  }

  searchActions(reset = true): void {
    if (reset) this.actionOffset.set(0);
    this.actionLoading.set(true);
    this.actionError.set(null);
    const request = ++this.actionRequest;
    this.api
      .searchChecklistActions({
        year: this.selectedYear(),
        q: this.actionQuery(),
        board: this.actionBoard(),
        state: this.actionState(),
        from: this.actionFrom(),
        to: this.actionTo(),
        offset: this.actionOffset(),
        limit: 50,
      })
      .subscribe({
        next: (page) => {
          if (request !== this.actionRequest) return;
          this.actionRows.set(page.rows);
          this.actionTotal.set(page.total);
          this.actionMonths.set(page.months);
          this.actionLoading.set(false);
        },
        error: () => {
          if (request !== this.actionRequest) return;
          this.actionLoading.set(false);
          this.actionError.set("Could not search checklist history.");
        },
      });
  }

  pageActions(delta: number): void {
    const next = Math.max(
      0,
      Math.min(
        this.actionOffset() + delta * 50,
        Math.max(0, this.actionTotal() - 1)
      )
    );
    this.actionOffset.set(next);
    this.searchActions(false);
  }

  downloadActions(): void {
    const rows = this.actionRows();
    const columns: (keyof ChecklistActionRow)[] = [
      "date",
      "board",
      "cardName",
      "checklistName",
      "itemName",
      "state",
      "id",
    ];
    const csvCell = (value: string) => {
      const safe = /^[\s]*[=+\-@]/.test(value) ? `'${value}` : value;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const csv = [
      columns.join(","),
      ...rows.map((row) =>
        columns.map((key) => csvCell(String(row[key] || ""))).join(",")
      ),
    ].join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.download = `trello-checklist-actions-${this.selectedYear()}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  monthlyBars(): {
    label: string;
    value: number;
    x: number;
    y: number;
    height: number;
  }[] {
    const counts = this.actionMonths();
    const max = Math.max(1, ...counts);
    return counts.map((value, index) => ({
      label: new Date(2020, index, 1).toLocaleString(undefined, {
        month: "short",
      }),
      value,
      x: 44 + index * 58,
      y: 154 - (value / max) * 120,
      height: (value / max) * 120,
    }));
  }

  changeYear(delta: number): void {
    const year = this.selectedYear() + delta;
    if (year < 1970 || year > this.currentYear) return;
    this.selectedYear.set(year);
    this.metric.set(null);
    this.metricsError.set(null);
    this.refreshMetrics(true);
    this.searchActions();
  }

  refreshMetrics(showLoading = false): void {
    const year = this.selectedYear();
    if (showLoading) this.metricsLoading.set(true);
    this.api.getChecklistCompletions(year).subscribe({
      next: (metric) => {
        if (this.selectedYear() !== year) return;
        this.metric.set(metric);
        this.metricsLoading.set(false);
        this.metricsError.set(null);
      },
      error: (err) => {
        if (this.selectedYear() !== year) return;
        this.metricsLoading.set(false);
        this.metricsError.set(
          err.status === 503
            ? "Metrics collection has not started yet."
            : "Could not load checklist metrics."
        );
      },
    });
  }

  metricBoards(): { name: string; count: number }[] {
    return Object.entries(this.metric()?.boards || {}).map(([name, count]) => ({
      name,
      count,
    }));
  }

  metricSyncLabel(): string {
    const lastSync = this.metric()?.lastSync;
    return lastSync
      ? new Date(lastSync).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : "Not synced yet";
  }

  refresh(): void {
    this.api.getViews().subscribe({
      next: (views) => {
        this.views.set(views);
        this.loading.set(false);
        this.error.set(null);
      },
      error: (err) => {
        this.loading.set(false);
        this.error.set(
          err.status === 503
            ? "No snapshot yet. The groomer has not finished a run."
            : "Could not reach the groomer API."
        );
      },
    });
  }

  /**
   * skip the snapshot and rebuild from Trello. Takes tens of seconds, so the button stays disabled
   * and says so for the duration.
   */
  pullFromTrello(): void {
    if (this.pulling()) return;

    this.pulling.set(true);
    this.error.set(null);
    this.api.pullFromTrello().subscribe({
      next: () => {
        this.pulling.set(false);
        this.refresh();
      },
      error: () => {
        this.pulling.set(false);
        this.error.set(
          "Could not reach Trello. Still showing the last snapshot."
        );
      },
    });
  }

  /** the state to render: optimistic if there is one, otherwise what Trello last told us */
  stateOf(item: ViewCheckItem): CheckItemState {
    return this.optimistic()[item.id] ?? item.state;
  }

  isPending(item: ViewCheckItem): boolean {
    return this.pending().has(item.id);
  }

  completeCount(checklist: { checkItems: ViewCheckItem[] }): number {
    return checklist.checkItems.filter(
      (item) => this.stateOf(item) === "complete"
    ).length;
  }

  progressPercent(checklist: { checkItems: ViewCheckItem[] }): number {
    if (!checklist.checkItems.length) return 0;
    return Math.round(
      (this.completeCount(checklist) / checklist.checkItems.length) * 100
    );
  }

  toggle(cardId: string, item: ViewCheckItem): void {
    if (this.isPending(item)) return;

    const next: CheckItemState =
      this.stateOf(item) === "complete" ? "incomplete" : "complete";

    this.setOptimistic(item.id, next);
    this.setPending(item.id, true);

    this.api.setCheckItemState(cardId, item.id, next).subscribe({
      next: () => {
        /** promote to confirmed, which is what lets the item move */
        this.views.update((views) =>
          views.map((view) => ({
            ...view,
            checklists: view.checklists.map((checklist) => ({
              ...checklist,
              checkItems: checklist.checkItems.map((existing) =>
                existing.id === item.id
                  ? { ...existing, state: next }
                  : existing
              ),
            })),
          }))
        );
        this.clearOptimistic(item.id);
        this.setPending(item.id, false);
        this.error.set(null);
      },
      error: () => {
        this.clearOptimistic(item.id);
        this.setPending(item.id, false);
        this.error.set(`Trello rejected that change. Reverted "${item.name}".`);
      },
    });
  }

  startEdit(item: ViewCheckItem): void {
    if (!this.isPending(item)) this.editing.set(item.id);
  }

  cancelEdit(): void {
    this.editing.set(null);
  }

  /**
   * Enter and blur both land here, and closing the input blurs it, so only the first call for an
   * open edit does anything.
   */
  saveEdit(cardId: string, item: ViewCheckItem, input: HTMLInputElement): void {
    if (this.editing() !== item.id) return;
    this.editing.set(null);

    const name = input.value.trim();
    if (!name || name === item.name) return;

    this.setPending(item.id, true);
    this.api.renameCheckItem(cardId, item.id, name).subscribe({
      next: (renamed) => {
        this.renameLocally(item.id, renamed.name);
        this.setPending(item.id, false);
        this.error.set(null);
      },
      error: () => {
        this.setPending(item.id, false);
        this.error.set(`Trello rejected the rename. Kept "${item.name}".`);
      },
    });
  }

  /** add to the bottom of a checklist. The input keeps its text until Trello accepts the item */
  addItem(checklistId: string, input: HTMLInputElement): void {
    const name = input.value.trim();
    if (!name || this.pending().has(checklistId)) return;

    this.setPending(checklistId, true);
    this.api.addCheckItem(checklistId, name).subscribe({
      next: (created) => {
        this.updateChecklist(checklistId, (items) => [
          ...items,
          { id: created.id, name: created.name, state: created.state },
        ]);
        input.value = "";
        this.setPending(checklistId, false);
        this.error.set(null);
      },
      error: () => {
        this.setPending(checklistId, false);
        this.error.set(`Trello rejected "${name}". It was not added.`);
      },
    });
  }

  isAdding(checklistId: string): boolean {
    return this.pending().has(checklistId);
  }

  freshness(seconds: number | null): string {
    if (seconds === null) return "";
    if (seconds < 90) return `${seconds}s old`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 90) return `${minutes} min old`;
    const hours = Math.round(minutes / 60);
    if (hours < 36) return `${hours} h old`;
    return `${Math.round(hours / 24)} d old`;
  }

  dueLabel(due: string | null): string | null {
    if (!due) return null;
    return new Date(due).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  }

  private renameLocally(checkItemId: string, name: string): void {
    this.views.update((views) =>
      views.map((view) => ({
        ...view,
        checklists: view.checklists.map((checklist) => ({
          ...checklist,
          checkItems: checklist.checkItems.map((existing) =>
            existing.id === checkItemId ? { ...existing, name } : existing
          ),
        })),
      }))
    );
  }

  private updateChecklist(
    checklistId: string,
    change: (items: ViewCheckItem[]) => ViewCheckItem[]
  ): void {
    this.views.update((views) =>
      views.map((view) => ({
        ...view,
        checklists: view.checklists.map((checklist) =>
          checklist.id === checklistId
            ? { ...checklist, checkItems: change(checklist.checkItems) }
            : checklist
        ),
      }))
    );
  }

  private setOptimistic(id: string, state: CheckItemState): void {
    this.optimistic.update((current) => ({ ...current, [id]: state }));
  }

  private clearOptimistic(id: string): void {
    this.optimistic.update((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  private setPending(id: string, isPending: boolean): void {
    this.pending.update((current) => {
      const next = new Set(current);
      if (isPending) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }
}
