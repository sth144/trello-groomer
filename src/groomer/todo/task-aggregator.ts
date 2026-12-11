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

export async function processTaskAggregatorItems(
  todoController: BoardController<ToDoBoardModel>
): Promise<void> {
  const allCards = await todoController.BoardModel.getAllCards();
  const doneListId = todoController.BoardModel.getListByName("Done")?.id;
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
    // Trello card IDs encode creation time. Select the newest card so an older
    // completed checklist cannot be rotated again on every run.
    const generated = matching.filter((card) =>
      (card.desc || "").startsWith(GENERATED_AGGREGATOR_DESCRIPTION)
    );
    let aggregatorCard = (generated.length ? generated : matching).sort(
      (a, b) => b.id.localeCompare(a.id)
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
        await todoController.deleteCardByID(newCard.id);
        throw new Error(`New aggregator ${newCard.id} has no checklist`);
      }

      const remaining = targetChecklist.checkItems.filter(
        (item) => item.state === "incomplete"
      );
      try {
        for (const item of remaining) {
          await addVerifiedItem(todoController, newChecklist.id, item.name);
        }
      } catch (error) {
        // Leave the original intact if the new checklist is incomplete.
        await todoController.deleteCardByID(newCard.id);
        throw error;
      }
      for (const item of remaining) {
        await todoController.removeCheckItemFromChecklist(
          targetChecklist.id,
          item.id
        );
      }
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
