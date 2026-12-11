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
  let nextId = 0;
  const controller: any = {
    BoardModel: {
      getAllCards: () => [old, ...incoming],
      getListByName: (name: string) => ({
        id: name === "Done" ? "done" : "month",
      }),
    },
    getChecklistsForCardId: async (cardId: string) =>
      cardId === old.id
        ? [checklist]
        : [{ id: "new-list", name: "Checklist", checkItems: [] as any[] }],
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
      return { id: `new-${++nextId}`, name, state: "incomplete" };
    },
    removeCheckItemFromChecklist: async (_id: string, itemId: string) =>
      calls.push(`remove:${itemId}`),
    deleteCardByID: async (id: string) => calls.push(`delete:${id}`),
    sortChecklistIncompleteFirst: async (cardId: string) =>
      calls.push(`sort:${cardId}`),
  };
  return { controller, calls };
}

describe("processTaskAggregatorItems", () => {
  it("rotates a generated card with no incoming item cards", async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      id: `item-${i}`,
      name: `Task ${i}`,
      state: i < 20 ? "complete" : "incomplete",
    }));
    const { controller, calls } = setup(items);
    await processTaskAggregatorItems(controller);
    expect(calls.filter((x) => x === "create")).to.have.length(1);
    expect(calls.filter((x) => x.startsWith("add:new-list:"))).to.have.length(
      5
    );
    expect(calls.filter((x) => x.startsWith("remove:"))).to.have.length(5);
    expect(calls.findIndex((x) => x.startsWith("remove:"))).to.be.greaterThan(
      Math.max(...calls.map((x, i) => (x.startsWith("add:new-list:") ? i : -1)))
    );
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
    expect(calls).to.deep.equal(["sort:6bbb"]);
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
    expect(calls).to.include("delete:6bbb");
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
