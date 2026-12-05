import { BoardController } from "../../controller/board.controller";
import { ToDoBoardModel } from "../todo.groomer";
import { logger } from "../../lib/logger";

/*************************************************************************************************
 * The Repeats list holds the originals of recurring cards. Two mechanisms exist:               *
 *  - Card Repeater power-up: copies the original into a target list. When the target list is   *
 *    Repeats, the copy lands next to its original with no due date.                             *
 *  - Built-in Trello recurrence (`recurrenceRule`): makes no copy. Trello moves the due date    *
 *    of the card to the next occurrence when the card is marked complete.                       *
 * This module puts one card per occurrence in Inbox and leaves the originals in Repeats.        *
 *************************************************************************************************/

const REPEATS_LIST_NAME = "Repeats";
const CARD_REPEATER_PLUGIN_ID = "57b47fb862d25a30298459b1";
/** copy a built-in recurring card when its due date is this near (the horizon of the Tomorrow list) */
const NATIVE_COPY_HORIZON_DAYS = 2;
/** `due` and `start` are left out: the copy gets the due date of the occurrence explicitly */
const KEEP_FROM_SOURCE = "attachments,checklists,customFields,labels,members,stickers";

export interface RepeatCard {
  id: string;
  name: string;
  due: string | null;
  recurrenceRule?: unknown;
  pluginData?: { idPlugin: string; value: string }[];
}

/** the list that the Card Repeater schedule of a card copies into, or null if the card has no schedule */
export function repeaterTargetListId(card: RepeatCard): string | null {
  const data = (card.pluginData || []).find(
    (x) => x.idPlugin === CARD_REPEATER_PLUGIN_ID
  );
  if (!data) return null;
  try {
    return JSON.parse(data.value)?.recurrence?.idTargetList || null;
  } catch (e) {
    logger.warn(`Card Repeater data on "${card.name}" is not JSON: ${e}`);
    return null;
  }
}

/**
 * Card Repeater copies that landed in the Repeats list: cards with no schedule of their own
 * that share a name with an original whose target list is Repeats.
 */
export function findRepeaterCopies(
  cards: RepeatCard[],
  repeatsListId: string
): RepeatCard[] {
  const originalNames = new Set(
    cards
      .filter((card) => repeaterTargetListId(card) === repeatsListId)
      .map((card) => card.name)
  );
  return cards.filter(
    (card) =>
      originalNames.has(card.name) &&
      repeaterTargetListId(card) === null &&
      !card.recurrenceRule
  );
}

/** a Trello id starts with the creation time, in seconds, as 8 hex digits */
export function cardCreationDate(cardId: string): Date {
  return new Date(parseInt(cardId.substring(0, 8), 16) * 1000);
}

/** cards with a built-in recurrence whose next occurrence is inside the copy horizon */
export function findNativeRepeatsDue(
  cards: RepeatCard[],
  now: Date
): RepeatCard[] {
  const horizon = new Date(now);
  horizon.setDate(horizon.getDate() + NATIVE_COPY_HORIZON_DAYS);
  return cards.filter(
    (card) => card.recurrenceRule && card.due && +new Date(card.due) <= +horizon
  );
}

export async function processRepeatCards(
  todoController: BoardController<ToDoBoardModel>,
  now: Date = new Date()
): Promise<void> {
  const repeats = await todoController.fetchCardsInListNamed(REPEATS_LIST_NAME);
  const inboxId = todoController.BoardModel.getListByName("Inbox")?.id;
  if (!repeats || !inboxId) {
    logger.warn("Repeats or Inbox list not found, skipping repeat cards");
    return;
  }
  const cards: RepeatCard[] = repeats.cards;

  for (const copy of findRepeaterCopies(cards, repeats.id)) {
    logger.info(`Moving repeat copy "${copy.name}" (${copy.id}) to Inbox`);
    await todoController.updateCard(copy.id, {
      idList: inboxId,
      pos: "top",
      due: copy.due || cardCreationDate(copy.id).toISOString(),
    });
  }

  const nativeDue = findNativeRepeatsDue(cards, now);
  if (nativeDue.length === 0) return;

  /** the whole board, so that a copy is found wherever it moved to */
  const cardIndex = await todoController.fetchCardIndex();
  for (const original of nativeDue) {
    const copyExists = cardIndex.some(
      (card) =>
        card.id !== original.id &&
        card.name === original.name &&
        card.due !== null &&
        +new Date(card.due) === +new Date(original.due)
    );
    if (!copyExists) {
      logger.info(`Copying "${original.name}" due ${original.due} to Inbox`);
      await todoController.addCard(
        {
          idCardSource: original.id,
          keepFromSource: KEEP_FROM_SOURCE,
          due: original.due,
          pos: "top",
        },
        inboxId
      );
    }
    /** Trello answers a completed recurring card by moving its due date to the next occurrence */
    await todoController.updateCard(original.id, { dueComplete: true });
  }
}
