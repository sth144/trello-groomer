import { BoardController } from "@base/controller/board.controller";
import { ToDoBoardModel } from "../todo.groomer";
import { CheckItem, Checklist } from "@base/lib/checklist.interface";
import { ICard } from "@base/lib/card.interface";

const ITEM_TAG_PATTERN = /^\[(.*) item\]$/;
const GENERATED_AGGREGATOR_DESCRIPTION =
  "Auto-generated from task-aggregator.ts,";
const GENERATED_DOMAIN_PATTERN =
  /^Auto-generated from task-aggregator\.ts, domain (.+)/;

function itemKey(name: string): string {
  return name.trim().toLowerCase();
}

function shouldRotate(checklist: Checklist): boolean {
  const items = checklist.checkItems;
  return (
    items.length > 20 &&
    items.filter((item) => item.state === "complete").length / items.length >
      0.5
  );
}

async function addVerifiedItem(
  controller: BoardController<ToDoBoardModel>,
  checklistId: string,
  name: string
): Promise<CheckItem> {
  // The shared helper logs API errors and returns undefined. Verify its result
  // here before deleting either a source card or an old checklist item.
  const item = (await controller.addCheckItemToChecklist(
    checklistId,
    name,
    "top"
  )) as unknown as CheckItem;
  if (!item || !item.id) {
    throw new Error(`Failed to copy checklist item to ${checklistId}: ${name}`);
  }
  return item;
}

async function moveIncompleteItems(
  controller: BoardController<ToDoBoardModel>,
  sourceCardId: string,
  sourceChecklists: Checklist[],
  targetCardId: string,
  targetChecklist: Checklist,
  knownItems: Set<string>
): Promise<void> {
  const pending = sourceChecklists.reduce(
    (items, checklist) =>
      items.concat(
        checklist.checkItems
          .filter((item) => item.state === "incomplete")
          .map((item) => ({ checklistId: checklist.id, item }))
      ),
    [] as { checklistId: string; item: CheckItem }[]
  );
  for (const { item } of pending) {
    const key = itemKey(item.name);
    if (!knownItems.has(key)) {
      const added = await addVerifiedItem(
        controller,
        targetChecklist.id,
        item.name
      );
      knownItems.add(key);
      targetChecklist.checkItems.push(added);
    }
  }

  // The create response alone is not enough to justify deleting source items.
  const target = (await controller.getChecklistsForCardId(targetCardId)).find(
    (checklist: Checklist) => checklist.id === targetChecklist.id
  ) as Checklist | undefined;
  if (!target) {
    throw new Error(`Cannot verify checklist on aggregator ${targetCardId}`);
  }
  const targetNames = new Set(
    target.checkItems
      .filter((item) => item.state === "incomplete")
      .map((item) => itemKey(item.name))
  );
  if (pending.some(({ item }) => !targetNames.has(itemKey(item.name)))) {
    throw new Error(`Cannot verify copied items on aggregator ${targetCardId}`);
  }

  for (const { checklistId, item } of pending) {
    await controller.removeCheckItemFromChecklist(checklistId, item.id);
  }
  const source = (await controller.getChecklistsForCardId(
    sourceCardId
  )) as Checklist[];
  if (
    sourceChecklists.some(
      (checklist) => !source.some((current) => current.id === checklist.id)
    )
  ) {
    throw new Error(`Cannot verify checklist on aggregator ${sourceCardId}`);
  }
  const remainingIds = new Set(
    source.reduce(
      (ids, checklist) =>
        ids.concat(checklist.checkItems.map((item) => item.id)),
      [] as string[]
    )
  );
  if (pending.some(({ item }) => remainingIds.has(item.id))) {
    throw new Error(`Cannot verify moved items on aggregator ${sourceCardId}`);
  }
  if (
    source.some((checklist) =>
      checklist.checkItems.some((item) => item.state === "incomplete")
    )
  ) {
    throw new Error(`Unfinished items remain on aggregator ${sourceCardId}`);
  }
}

export async function processTaskAggregatorItems(
  todoController: BoardController<ToDoBoardModel>
): Promise<void> {
  const allCards = await todoController.BoardModel.getAllCards();
  const doneListId = todoController.BoardModel.getListByName("Done")?.id;
  const activeListIds = [
    "Today",
    "Tomorrow",
    "This Week",
    "This Month",
    "Inbox",
    "Backlog",
  ]
    .map((name) => todoController.BoardModel.getListByName(name)?.id)
    .filter((id) => !!id);
  const listRank = (card: ICard) => {
    const index = activeListIds.indexOf(card.idList);
    return index < 0 ? activeListIds.length : index;
  };
  const groupedItems: Record<string, ICard[]> = {};
  const groups = new Set<string>();

  for (const card of allCards) {
    if (card.dueComplete || (doneListId && card.idList === doneListId))
      continue;
    const itemMatch = ITEM_TAG_PATTERN.exec(card.name);
    if (itemMatch) {
      const key = itemKey(itemMatch[1]);
      (groupedItems[key] || (groupedItems[key] = [])).push(card);
      groups.add(key);
    }
    const domainMatch = GENERATED_DOMAIN_PATTERN.exec(card.desc || "");
    if (domainMatch) groups.add(itemKey(domainMatch[1]));
  }

  const aggregatorCardIds = new Set<string>();
  for (const groupKey of Array.from(groups)) {
    const cardsInGroup = groupedItems[groupKey] || [];
    const matching = allCards.filter(
      (card) =>
        !card.dueComplete &&
        card.idList !== doneListId &&
        itemKey(card.name) === groupKey
    );
    // Prefer the card in the nearest active list. Within that list, Trello IDs
    // select the newest card so an older completed checklist is not reused.
    const generated = matching.filter(
      (card) =>
        itemKey(
          (GENERATED_DOMAIN_PATTERN.exec(card.desc || "") || [])[1] || ""
        ) === groupKey
    );
    let aggregatorCard = (generated.length ? generated : matching).sort(
      (a, b) => listRank(a) - listRank(b) || b.id.localeCompare(a.id)
    )[0];
    if (!aggregatorCard) {
      aggregatorCard = await createNewTaskAggregatorFromTemplate(
        todoController,
        groupKey.charAt(0).toUpperCase() + groupKey.slice(1),
        todoController.BoardModel.getListByName("This Month").id
      );
    }

    const checklists = await todoController.getChecklistsForCardId(
      aggregatorCard.id
    );
    let targetChecklist: Checklist = checklists.length
      ? checklists[0]
      : ((await todoController.addChecklistToCard(
          aggregatorCard.id,
          "Checklist"
        )) as unknown as Checklist);
    const knownItems = new Set(
      targetChecklist.checkItems
        .filter((item) => item.state === "incomplete")
        .map((item) => itemKey(item.name))
    );

    // A previous rotation (or a copied generated card) can leave several live
    // cards for one domain. Keep completed history on the older cards, but carry
    // their unfinished work into the current card before moving them to Done.
    for (const oldCard of generated) {
      if (oldCard.id === aggregatorCard.id) continue;
      const oldChecklists = (await todoController.getChecklistsForCardId(
        oldCard.id
      )) as Checklist[];
      await moveIncompleteItems(
        todoController,
        oldCard.id,
        oldChecklists,
        aggregatorCard.id,
        targetChecklist,
        knownItems
      );
      if (doneListId)
        await todoController.moveCardToList(oldCard.id, doneListId);
    }

    for (const card of cardsInGroup) {
      const name = card.desc.trim();
      if (!name)
        throw new Error(`Cannot aggregate card ${card.id}: empty description`);
      if (!knownItems.has(itemKey(name))) {
        const added = await addVerifiedItem(
          todoController,
          targetChecklist.id,
          name
        );
        knownItems.add(itemKey(name));
        targetChecklist.checkItems.push(added);
      }
      await todoController.deleteCardByID(card.id);
    }

    if (shouldRotate(targetChecklist)) {
      const newCard = await createNewTaskAggregatorFromTemplate(
        todoController,
        aggregatorCard.name,
        todoController.BoardModel.getListByName("This Month").id
      );
      const newChecklist = (
        await todoController.getChecklistsForCardId(newCard.id)
      )[0];
      if (!newChecklist) {
        throw new Error(`New aggregator ${newCard.id} has no checklist`);
      }

      await moveIncompleteItems(
        todoController,
        aggregatorCard.id,
        [targetChecklist],
        newCard.id,
        newChecklist,
        new Set<string>()
      );
      if (doneListId)
        await todoController.moveCardToList(aggregatorCard.id, doneListId);
      aggregatorCard = newCard;
    }
    aggregatorCardIds.add(aggregatorCard.id);
  }

  for (const cardId of Array.from(aggregatorCardIds)) {
    const checklists = await todoController.getChecklistsForCardId(cardId);
    for (const checklist of checklists) {
      await todoController.sortChecklistIncompleteFirst(cardId, checklist.id);
    }
  }
}

async function createNewTaskAggregatorFromTemplate(
  todoController: BoardController<ToDoBoardModel>,
  domainName: string,
  thisMonthListId: string
) {
  const newCard = await todoController.addCard(
    {
      name: domainName,
      desc: `${GENERATED_AGGREGATOR_DESCRIPTION} domain ${domainName}`,
      idList: thisMonthListId,
      pos: "top",
    },
    thisMonthListId,
    false
  );
  await todoController.addChecklistToCard(newCard.id, "Checklist");
  return newCard;
}
