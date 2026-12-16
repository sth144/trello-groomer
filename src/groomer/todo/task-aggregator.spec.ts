import { expect } from "chai";
import { processTaskAggregatorItems } from "./task-aggregator";

function setup(
  items: { id: string; name: string; state: string }[],
  incoming: any[] = []
) {
  const calls: string[] = [];
  const old = {
    id: "6aaa",
    name: "Amy conversation backlog",
    desc: "Auto-generated from task-aggregator.ts, domain Amy conversation backlog",
    dueComplete: false,
  };
  const checklist = { id: "old-list", name: "Checklist", checkItems: items };
  const newChecklist = {
    id: "new-list",
    name: "Checklist",
    checkItems: [] as any[],
  };
  let nextId = 0;
  const controller: any = {
    BoardModel: {
      getAllCards: () => [old, ...incoming],
      getListByName: (name: string) => ({
        id: name === "Done" ? "done" : "month",
      }),
    },
    getChecklistsForCardId: async (cardId: string) =>
      cardId === old.id ? [checklist] : [newChecklist],
    addCard: async () => {
      calls.push("create");
      return { id: "6bbb", name: old.name };
    },
    addChecklistToCard: async () => {
      calls.push("checklist");
      return { id: "new-list", checkItems: [] as any[] };
    },
    addCheckItemToChecklist: async (id: string, name: string) => {
      calls.push(`add:${id}:${name}`);
      const item = { id: `new-${++nextId}`, name, state: "incomplete" };
      return item;
    },
    removeCheckItemFromChecklist: async (_id: string, itemId: string) => {
      calls.push(`remove:${itemId}`);
      checklist.checkItems = checklist.checkItems.filter(
        (item) => item.id !== itemId
      );
    },
    deleteCardByID: async (id: string) => calls.push(`delete:${id}`),
    moveCardToList: async (id: string, listId: string) =>
      calls.push(`move:${id}:${listId}`),
    sortChecklistIncompleteFirst: async (cardId: string) =>
      calls.push(`sort:${cardId}`),
  };
  return { controller, calls, checklist, newChecklist };
}

describe("processTaskAggregatorItems", () => {
  it("keeps the current Today card ahead of newer cards due later", async () => {
    const domain = "House projects";
    const cards = [
      { id: "6aaa", idList: "today" },
      { id: "6bbb", idList: "today" },
      { id: "6ccc", idList: "week" },
    ].map((card) => ({
      ...card,
      name: domain,
      desc: `Auto-generated from task-aggregator.ts, domain ${domain}`,
      dueComplete: false,
    }));
    const calls: string[] = [];
    const controller: any = {
      BoardModel: {
        getAllCards: () => cards,
        getListByName: (name: string) => ({
          id:
            ({ Done: "done", Today: "today", "This Week": "week" } as any)[
              name
            ] || "month",
        }),
      },
      getChecklistsForCardId: async (cardId: string) => [
        {
          id: `${cardId}-list`,
          checkItems: [] as any[],
        },
      ],
      moveCardToList: async (cardId: string) => calls.push(`move:${cardId}`),
      sortChecklistIncompleteFirst: async (cardId: string) =>
        calls.push(`sort:${cardId}`),
    };
    await processTaskAggregatorItems(controller);
    expect(calls).to.include("sort:6bbb");
    expect(calls).not.to.include("move:6bbb");
  });

  for (const domain of ["Amy conversation backlog", "House projects"]) {
    it(`consolidates older generated ${domain} cards without touching unrelated cards`, async () => {
      const cards = [
        {
          id: "6aaa",
          name: domain,
          desc: `Auto-generated from task-aggregator.ts, domain ${domain}`,
          dueComplete: false,
          idList: "today",
        },
        {
          id: "6bbb",
          name: domain,
          desc: `Auto-generated from task-aggregator.ts, domain ${domain}`,
          dueComplete: false,
          idList: "tomorrow",
        },
        {
          id: "6ccc",
          name: domain,
          desc: "A separately created card with the same title",
          dueComplete: false,
          idList: "today",
        },
      ];
      const calls: string[] = [];
      const checklists: Record<string, any> = {
        "6aaa": {
          id: "6aaa-list",
          checkItems: [
            { id: "one", name: "Call contractor", state: "incomplete" },
            { id: "four", name: "Buy supplies", state: "incomplete" },
            { id: "two", name: "Finished work", state: "complete" },
          ],
        },
        "6bbb": {
          id: "6bbb-list",
          checkItems: [
            { id: "three", name: "call contractor", state: "incomplete" },
          ],
        },
      };
      const controller: any = {
        BoardModel: {
          getAllCards: () => cards,
          getListByName: (name: string) => ({
            id: name === "Done" ? "done" : "month",
          }),
        },
        getChecklistsForCardId: async (cardId: string) => [checklists[cardId]],
        moveCardToList: async (id: string, listId: string) =>
          calls.push(`move:${id}:${listId}`),
        addCheckItemToChecklist: async (_id: string, name: string) => {
          calls.push(`add:${name}`);
          return { id: "added", name, state: "incomplete" };
        },
        removeCheckItemFromChecklist: async (_id: string, itemId: string) => {
          calls.push(`remove:${itemId}`);
          checklists["6aaa"].checkItems = checklists["6aaa"].checkItems.filter(
            (item: any) => item.id !== itemId
          );
        },
        sortChecklistIncompleteFirst: async (id: string) =>
          calls.push(`sort:${id}`),
      };
      await processTaskAggregatorItems(controller);
      expect(calls).to.deep.equal([
        "add:Buy supplies",
        "remove:one",
        "remove:four",
        "move:6aaa:done",
        "sort:6bbb",
      ]);
      expect(
        checklists["6aaa"].checkItems.map((item: any) => item.name)
      ).to.deep.equal(["Finished work"]);
    });
  }

  it("keeps an older card visible when copying its unfinished item fails", async () => {
    const { controller, calls } = setup([]);
    controller.BoardModel.getAllCards = () => [
      {
        id: "6aaa",
        name: "House projects",
        desc: "Auto-generated from task-aggregator.ts, domain House projects",
        dueComplete: false,
      },
      {
        id: "6bbb",
        name: "House projects",
        desc: "Auto-generated from task-aggregator.ts, domain House projects",
        dueComplete: false,
      },
    ];
    controller.getChecklistsForCardId = async (id: string) => [
      {
        id: `${id}-list`,
        checkItems:
          id === "6aaa"
            ? [{ id: "source-item", name: "Buy supplies", state: "incomplete" }]
            : [],
      },
    ];
    controller.addCheckItemToChecklist = async (): Promise<void> => undefined;
    try {
      await processTaskAggregatorItems(controller);
      throw new Error("expected failure");
    } catch (error) {
      expect((error as Error).message).to.contain(
        "Failed to copy checklist item"
      );
    }
    expect(calls).to.deep.equal([]);
  });

  it("does not move the old card to Done if item removal fails", async () => {
    const { controller, calls } = setup([
      { id: "source-item", name: "Buy supplies", state: "incomplete" },
    ]);
    controller.BoardModel.getAllCards = () => [
      {
        id: "6aaa",
        name: "House projects",
        desc: "Auto-generated from task-aggregator.ts, domain House projects",
        dueComplete: false,
      },
      {
        id: "6bbb",
        name: "House projects",
        desc: "Auto-generated from task-aggregator.ts, domain House projects",
        dueComplete: false,
      },
    ];
    controller.removeCheckItemFromChecklist = async () => {
      calls.push("remove-failed");
    };
    try {
      await processTaskAggregatorItems(controller);
      throw new Error("expected failure");
    } catch (error) {
      expect((error as Error).message).to.contain("Cannot verify moved items");
    }
    expect(calls).to.include("remove-failed");
    expect(calls).not.to.include("move:6aaa:done");
  });

  it("rotates a generated card with no incoming item cards", async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      id: `item-${i}`,
      name: `Task ${i}`,
      state: i < 20 ? "complete" : "incomplete",
    }));
    const { controller, calls, checklist, newChecklist } = setup(items);
    await processTaskAggregatorItems(controller);
    expect(calls.filter((x) => x === "create")).to.have.length(1);
    expect(calls.filter((x) => x.startsWith("add:new-list:"))).to.have.length(
      5
    );
    expect(calls.filter((x) => x.startsWith("remove:"))).to.have.length(5);
    expect(checklist.checkItems.map((item) => item.state)).to.deep.equal(
      Array(20).fill("complete")
    );
    expect(newChecklist.checkItems.map((item) => item.state)).to.deep.equal(
      Array(5).fill("incomplete")
    );
    expect(calls).to.include("move:6aaa:done");
    expect(calls[calls.length - 1]).to.equal("sort:6bbb");
  });

  it("does not add duplicate item text or rotate the older generated card", async () => {
    const { controller, calls } = setup(
      [{ id: "existing", name: "Call Amy", state: "incomplete" }],
      [
        {
          id: "source",
          name: "[Amy conversation backlog item]",
          desc: "Call Amy",
          dueComplete: false,
        },
      ]
    );
    await processTaskAggregatorItems(controller);
    expect(calls).to.deep.equal(["delete:source", "sort:6aaa"]);
  });

  it("selects the newest generated card on the next run", async () => {
    const oldItems = Array.from({ length: 25 }, (_, i) => ({
      id: `old-${i}`,
      name: `Old ${i}`,
      state: i < 20 ? "complete" : "incomplete",
    }));
    const { controller, calls } = setup(oldItems);
    const originalGetAllCards = controller.BoardModel.getAllCards;
    controller.BoardModel.getAllCards = () => [
      ...originalGetAllCards(),
      {
        id: "6bbb",
        name: "Amy conversation backlog",
        desc: "Auto-generated from task-aggregator.ts, domain Amy conversation backlog",
        dueComplete: false,
      },
    ];
    await processTaskAggregatorItems(controller);
    expect(calls.filter((x) => x.startsWith("add:new-list:"))).to.have.length(
      5
    );
    expect(calls.slice(-2)).to.deep.equal(["move:6aaa:done", "sort:6bbb"]);
  });

  it("leaves generated cards in Done alone", async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      id: `item-${i}`,
      name: `Task ${i}`,
      state: i < 20 ? "complete" : "incomplete",
    }));
    const { controller, calls } = setup(items);
    controller.BoardModel.getAllCards = () => [
      {
        id: "6aaa",
        name: "Amy conversation backlog",
        desc: "Auto-generated from task-aggregator.ts, domain Amy conversation backlog",
        dueComplete: false,
        idList: "done",
      },
    ];
    await processTaskAggregatorItems(controller);
    expect(calls).to.deep.equal([]);
  });

  it("keeps the source item if the copy fails", async () => {
    const items = Array.from({ length: 21 }, (_, i) => ({
      id: `item-${i}`,
      name: `Task ${i}`,
      state: i < 11 ? "complete" : "incomplete",
    }));
    const { controller, calls } = setup(items);
    controller.addCheckItemToChecklist = async () => {
      throw new Error("Trello failed");
    };
    try {
      await processTaskAggregatorItems(controller);
      throw new Error("expected failure");
    } catch (error) {
      expect((error as Error).message).to.equal("Trello failed");
    }
    expect(calls.some((x) => x.startsWith("remove:"))).to.equal(false);
    expect(calls).not.to.include("move:6aaa:done");
    expect(calls).not.to.include("delete:6bbb");
  });

  it("does not delete an incoming card when the shared helper swallows an API failure", async () => {
    const { controller, calls } = setup(
      [],
      [
        {
          id: "source",
          name: "[Amy conversation backlog item]",
          desc: "Call Amy",
          dueComplete: false,
        },
      ]
    );
    controller.addCheckItemToChecklist = async (): Promise<void> => undefined;
    try {
      await processTaskAggregatorItems(controller);
      throw new Error("expected failure");
    } catch (error) {
      expect((error as Error).message).to.contain(
        "Failed to copy checklist item"
      );
    }
    expect(calls).not.to.include("delete:source");
  });
});
