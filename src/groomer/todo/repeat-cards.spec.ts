import { expect } from "chai";
import {
  RepeatCard,
  cardCreationDate,
  findNativeRepeatsDue,
  findRepeaterCopies,
  processRepeatCards,
  repeaterTargetListId,
} from "./repeat-cards";

const REPEATER = "57b47fb862d25a30298459b1";
const REPEATS = "list-repeats";

const card = (over: Partial<RepeatCard>): RepeatCard => ({
  id: "6a890dff0000000000000000",
  name: "Card",
  due: null,
  ...over,
});
const original = (name: string, idTargetList: string): RepeatCard =>
  card({
    id: `orig-${name}`,
    name,
    pluginData: [
      { idPlugin: REPEATER, value: JSON.stringify({ recurrence: { idTargetList } }) },
    ],
  });
/** Card Repeater leaves an empty object on the cards that it creates */
const copy = (id: string, name: string, due: string | null = null): RepeatCard =>
  card({ id, name, due, pluginData: [{ idPlugin: REPEATER, value: "{}" }] });

describe("repeaterTargetListId", () => {
  it("reads the target list of a Card Repeater original", () => {
    expect(repeaterTargetListId(original("A", "list-x"))).to.equal("list-x");
  });
  it("returns null for copies, other plugins and bad JSON", () => {
    expect(repeaterTargetListId(copy("c", "A"))).to.equal(null);
    expect(repeaterTargetListId(card({}))).to.equal(null);
    expect(
      repeaterTargetListId(card({ pluginData: [{ idPlugin: REPEATER, value: "{" }] }))
    ).to.equal(null);
  });
});

describe("findRepeaterCopies", () => {
  it("finds copies of originals that target the Repeats list, and nothing else", () => {
    const cards = [
      original("Air Fresheners", REPEATS),
      copy("copy-1", "Air Fresheners"),
      original("Trash", "list-today"),
      /** same name as an original that targets a different list: not a stray copy */
      copy("lookalike", "Trash"),
      /** no original at all: a repeat that was switched off */
      copy("orphan", "Climb"),
      card({ id: "native", name: "Air Fresheners", recurrenceRule: { rule: "x" } }),
    ];
    expect(findRepeaterCopies(cards, REPEATS).map((x) => x.id)).to.deep.equal([
      "copy-1",
    ]);
  });
});

describe("cardCreationDate", () => {
  it("decodes the creation time from the card id", () => {
    expect(cardCreationDate("6a890dff773815973ad514fd").toISOString()).to.equal(
      "2026-08-22T02:48:31.000Z"
    );
  });
});

describe("findNativeRepeatsDue", () => {
  const now = new Date("2026-12-05T12:00:00.000Z");
  const native = (id: string, due: string | null): RepeatCard =>
    card({ id, due, recurrenceRule: { rule: "RRULE:FREQ=WEEKLY" } });
  it("keeps built-in recurring cards due within two days, overdue included", () => {
    const cards = [
      native("soon", "2026-12-07T01:00:00.000Z"),
      native("overdue", "2026-12-01T01:00:00.000Z"),
      native("later", "2026-12-12T01:00:00.000Z"),
      native("no-due", null),
      card({ id: "plain", due: "2026-12-06T01:00:00.000Z" }),
    ];
    expect(findNativeRepeatsDue(cards, now).map((x) => x.id)).to.deep.equal([
      "soon",
      "overdue",
    ]);
  });
});

describe("processRepeatCards", () => {
  const now = new Date("2026-12-05T12:00:00.000Z");
  const shift = card({
    id: "shift",
    name: "Work Shift",
    due: "2026-12-07T01:00:00.000Z",
    recurrenceRule: { rule: "RRULE:FREQ=WEEKLY" },
  });
  const fakeController = (cards: RepeatCard[], index: object[] = []) => {
    const calls: unknown[] = [];
    const controller: any = {
      BoardModel: { getListByName: () => ({ id: "list-inbox" }) },
      fetchCardsInListNamed: async () => ({ id: REPEATS, cards }),
      fetchCardIndex: async () => index,
      updateCard: async (id: string, fields: object) =>
        calls.push(["update", id, fields]),
      addCard: async (opts: object, listId: string) =>
        calls.push(["add", opts, listId]),
    };
    return { controller, calls };
  };

  it("moves a stray copy to Inbox with its creation date as the due date", async () => {
    const { controller, calls } = fakeController([
      original("Air Fresheners", REPEATS),
      copy("6a890dff773815973ad514fd", "Air Fresheners"),
    ]);
    await processRepeatCards(controller, now);
    expect(calls).to.deep.equal([
      [
        "update",
        "6a890dff773815973ad514fd",
        { idList: "list-inbox", pos: "top", due: "2026-08-22T02:48:31.000Z" },
      ],
    ]);
  });

  it("keeps a due date that the copy already has", async () => {
    const { controller, calls } = fakeController([
      original("Air Fresheners", REPEATS),
      copy("copy-1", "Air Fresheners", "2026-09-01T00:00:00.000Z"),
    ]);
    await processRepeatCards(controller, now);
    expect((calls[0] as any)[2].due).to.equal("2026-09-01T00:00:00.000Z");
  });

  it("copies a due built-in recurring card to Inbox, then completes the original", async () => {
    const { controller, calls } = fakeController([shift]);
    await processRepeatCards(controller, now);
    expect(calls).to.deep.equal([
      [
        "add",
        {
          idCardSource: "shift",
          keepFromSource: "attachments,checklists,customFields,labels,members,stickers",
          due: "2026-12-07T01:00:00.000Z",
          pos: "top",
        },
        "list-inbox",
      ],
      ["update", "shift", { dueComplete: true }],
    ]);
  });

  it("does not copy again when the copy of that occurrence is on the board", async () => {
    const { controller, calls } = fakeController(
      [shift],
      [
        { id: "shift", name: "Work Shift", due: "2026-12-07T01:00:00.000Z" },
        { id: "copy", name: "Work Shift", due: "2026-12-07T01:00:00Z" },
      ]
    );
    await processRepeatCards(controller, now);
    expect(calls).to.deep.equal([["update", "shift", { dueComplete: true }]]);
  });

  it("does nothing when the Repeats list is missing", async () => {
    const { controller, calls } = fakeController([]);
    controller.fetchCardsInListNamed = async (): Promise<null> => null;
    await processRepeatCards(controller, now);
    expect(calls).to.deep.equal([]);
  });
});
