// TODO: documentation card in Trello board

import { TrelloHttpClient } from "../lib/http.client";
import { BoardModel } from "../model/board.model";
import { ICard } from "../lib/card.interface";
import { List } from "../lib/list.interface";
import { Checklist, CheckItem } from "../lib/checklist.interface";
import { ReplaySubject } from "rxjs";
import { first } from "rxjs/operators";
import {
  getNDaysFromNow,
  parseDueDate,
  getMidPointBetweenDates,
} from "../lib/date.utils";
import { logger } from "../lib/logger";
import { writeFileSync, existsSync } from "fs";
import {
  removePropsByDotPath,
  detectRemovals,
  ConfigObj,
  syncObjectsWithPreference,
  updateLiteralsByDotPath,
  detectLiteralChanges,
} from "../lib/object.utils";
import { join } from "path";

export const CARD_PAGE_SIZE = 200;

/**
 * the resume point after a page of cards: the oldest card on a full page, or undefined
 *  when the page was the last one (the next run starts again from the newest card)
 */
export function nextCardCursor(
  cards: { id: string }[],
  pageSize: number
): string | undefined {
  if (!Array.isArray(cards) || cards.length < pageSize) return undefined;
  return cards.map((card) => card.id).sort()[0];
}

/********************************************************************************************
 * BoardController exposes public methods which allow updating of Trello board. Enables     *
 *  automation of task dependencies                                                         *
 *******************************************************************************************/
export class BoardController<T extends BoardModel> {
  /**
   * emit a value to alert consumers that controller is initialized
   */
  private isAlive$ = new ReplaySubject<boolean>(1);
  public isAlive = this.isAlive$.pipe(first()).toPromise();

  public get BoardModel() {
    return this.boardModel;
  }

  public get AllLabelNames() {
    return Object.keys(this.boardModel.getLabels());
  }

  private allListsOnBoard: List[] = [];

  private httpClient: TrelloHttpClient = new TrelloHttpClient(this.secrets);
  public get NumRequests(): number {
    return this.httpClient.NumRequests;
  }

  /** where the next run should resume each list that has more cards than one page */
  private nextCardCursors: Record<string, string> = {};
  public get NextCardCursors(): Record<string, string> {
    return this.nextCardCursors;
  }

  /**
   * @param cardCursors per-list resume points (list id -> card id) from the previous run.
   *  Each run loads one page of cards per list; a caller that persists NextCardCursors
   *  and passes them back works through long lists a page per run.
   */
  constructor(
    private boardModel: T,
    private secrets: { key: string; token: string },
    private cardCursors: Record<string, string> = {}
  ) {}

  public async wakeUp() {
    await this.buildModel();

    this.isAlive$.next(true);
  }

  /**
   * asynchronously adds a card to the board (inbox)
   */
  public async addCard(
    opts: any,
    toListId: string = this.boardModel.getLists().hasOwnProperty("inbox")
      ? /* don't rely on / assume existence of inbox list... */
        (this.boardModel.getLists() as { inbox: { id: string } }).inbox.id
      : undefined,
    idListAsQueryParam = true
  ): Promise<ICard> {
    let url = "/cards";
    /** send idList exactly once: Trello answers 400 "invalid value for idList" to a repeated param */
    if (idListAsQueryParam) {
      url += `?idList=${toListId}`;
      delete opts.idList;
    } else {
      Object.assign(opts, {
        idList: toListId,
      });
    }
    return await this.httpClient.asyncPost(url, opts);
  }

  public hasLabelFilterFactory(labelName: string) {
    const targetLabelId = this.boardModel.getLabels()[labelName];

    return (card: ICard) => {
      if (
        card.idLabels.filter((idLabel) => idLabel === targetLabelId).length > 0
      )
        return true;
      return false;
    };
  }
  /**
   * create and modify cards according to task dependency system
   *  - if a card is marked done, and exists in a checklist in another card, mark the checklist item on that other
   *      card done
   *  - if a checklist item is marked done, and that checklist item is linked to a card, mark that card done
   */
  public async updateTaskDependencies(
    checklistName: string,
    ignoreLists: List[] = []
  ) {
    /**
     * create cards for items in checklists named "checklistName"
     */
    const checklists = this.boardModel.getChecklists();
    for (const checklistId of Object.keys(checklists)) {
      /** find target checklist */
      if (checklists[checklistId].name === checklistName) {
        /** go through items */
        for (const checklistItem of checklists[checklistId].checkItems) {
          /** check if item already has a card */
          let alreadyExists = false;
          for (const name of this.boardModel.getAllCardNames()) {
            if (checklistItem.name.indexOf(name) !== -1) {
              alreadyExists = true;
            }
          }

          let parentCard;

          /** if doesn't exist as card, and isn't complete */
          if (
            !alreadyExists &&
            checklistItem.state !== "complete" &&
            checklistItem.name.indexOf("https://") === -1 &&
            /** get reference to parent card, abort if undefined */
            (parentCard = this.boardModel.getCardById(
              checklists[checklistId].idCard
            )) !== undefined
          ) {
            let parsedResult = parseDueDate(checklistItem.name, parentCard.due);

            /** create a new card */
            const childCard = await this.addCard({
              name: parsedResult.processedInputStr,
              due: parsedResult.dueDateStr,
              idLabels: parentCard.idLabels,
            });

            /** change name of checklist item to include link */
            await this.httpClient.asyncDelete(
              `/checklists/${checklistId}/checkItems/${checklistItem.id}/`
            );
            const replacedCheckItem = await this.httpClient.asyncPost(
              `/checklists/${checklistId}/checkItems/`,
              {
                /** prevents multiple URLs from being inserted */
                name: `${checklistItem.name.split("https://")[0]} ${
                  childCard.shortUrl
                }`,
              }
            );

            /** link added card to parent @1 */
            await this.httpClient.asyncPost(
              `/cards/${childCard.id}/attachments`,
              {
                name: `parent:${parentCard.id}|checklistId:${checklistId}|checkItemId:${replacedCheckItem.id}`,
                url: parentCard.shortUrl,
              }
            );
          }
        }
      }
    }

    /**
     * if card completed, and part of checklist, check on checklist
     */
    for (const card of this.boardModel
      .getAllCards()
      .filter((x) => !ignoreLists.some((l) => l.id === x.idList))) {
      /** ensure card is not complete and has attachments */
      if (card.dueComplete && card.badges.attachments > 0) {
        /**
         * previously fetched attachments here, no longer necessary as attachments retrieved with
         *  initial GET request
         */

        /** for each attachment */
        for (const attachment of card.attachments) {
          /** if attachment has substring "parent" (meaning it is a subtask) */
          if (attachment.name.indexOf("parent") !== -1) {
            /** split by delimiter "|" (see @1 above) and parse */
            let info = attachment.name.split("|");
            const parsed: any = {};
            for (const item of info) {
              const split = item.split(":");
              const prop = split[0];
              const val = split[1];
              Object.assign(parsed, { [prop]: val });
            }
            /** find checklist corresponding to card and mark item complete */
            if (
              parsed.hasOwnProperty("checklistId") &&
              parsed.hasOwnProperty("checkItemId") &&
              this.boardModel.getAllChecklistItems().filter((x) => {
                x.id === parsed["checkItemId"] && x.state !== "complete";
              }).length > 0
            ) {
              this.httpClient
                .asyncPut(
                  `/cards/${parsed.parent}/checkItem/${parsed.checkItemId}?state=complete`
                )
                .catch((err) => {
                  logger.info(err);
                });
            }
          }
        }
      }
    }
  }

  /**
   * update cards according to prep dependency rules
   * TODO: document rules
   */
  public async updatePrepDependencies(
    targetChecklistName: string,
    ignoreLists: List[] = []
  ): Promise<void> {
    const checklists = this.boardModel.getChecklists();
    const allCards = this.boardModel.getAllCards();
    let targetChecklist = null;

    /** go through all checklists */
    Object.keys(checklists).map((checklistId) => {
      /** find target checklist */
      if (checklists[checklistId].name === targetChecklistName) {
        targetChecklist = checklists[checklistId];
        targetChecklist.checkItems.map((checklistItem) => {
          allCards.map(async (prepCard) => {
            /** if card (prep card) exists with name */
            if (checklistItem.name === prepCard.name) {
              /** insert prep card shortURL into check item name */
              await this.httpClient.asyncDelete(
                `/checklists/${checklistId}/checkItems/${checklistItem.id}/`
              );
              const replacedCheckItem = await this.httpClient.asyncPost(
                `/checklists/${checklistId}/checkItems/`,
                {
                  /** split()[] prevents multiple URLs from being inserted */
                  name: `${checklistItem.name.split("https://")[0]} ${
                    prepCard.shortUrl
                  }`,
                }
              );

              const dependentCard = this.boardModel.getCardById(
                checklists[checklistId].idCard
              );
              /** provide link to dependent card in prep card */
              await this.httpClient.asyncPost(
                `/cards/${prepCard.id}/attachments`,
                {
                  name: `dependent:${dependentCard.id}|checklistId:${checklistId}|checkItemId:${replacedCheckItem.id}`,
                  url: dependentCard.shortUrl,
                }
              );
            }
          });
        });
      }
    });

    /** go through all cards */
    if (targetChecklist !== null) {
      /** if card completed, and part of a prep list, check item on prep list */
      allCards
        .filter((card) => card.dueComplete && card.badges.attachments > 0)
        .filter((card) => !ignoreLists.some((l) => l.id === card.idList))
        .map(async (card) => {
          card.attachments.map((attachment: any) => {
            if (
              attachment.name !== undefined &&
              attachment.name.indexOf("dependent") !== -1
            ) {
              const parsed: any = {};
              const info = attachment.name.split("|");
              for (const item of info) {
                let split = item.split(":");
                if (split.length === 2) {
                  Object.assign(parsed, { [split[0]]: split[1] });
                }
              }
              /** find checklist corresponding dependent to card and mark item complete */
              if (
                parsed.hasOwnProperty("checklistId") &&
                parsed.hasOwnProperty("checkItemId") &&
                this.boardModel.getAllChecklistItems().filter((x) => {
                  x.id === parsed["checkItemId"] && x.state !== "complete";
                }).length > 0
              ) {
                this.httpClient
                  .asyncPut(
                    `/cards/${parsed.dependent}/checkItem/${parsed.checkItemId}?` +
                      `state=complete`
                  )
                  .catch((err) => {
                    logger.info(err);
                  });
              }
            }
          });
        });
    }
  }

  public async updateFollowupDependencies(
    targetChecklistName: string,
    ignoreLists: List[] = []
  ): Promise<void> {
    const checklists = this.boardModel.getChecklists();
    const allCards = this.boardModel.getAllCards();
    let targetChecklist = null;

    /** go through all checklists and find target*/
    Object.keys(checklists)
      .filter(
        (checklistId) => checklists[checklistId].name === targetChecklistName
      )
      .forEach((checklistId) => {
        targetChecklist = checklists[checklistId];
        targetChecklist.checkItems.forEach(async (checklistItem: CheckItem) => {
          /** if doesn't exist as card, and isn't complete */
          if (
            checklistItem.state !== "complete" &&
            !allCards.some((x) => x.name.indexOf(checklistItem.name) !== -1) &&
            checklistItem.name.indexOf("https://") === -1
          ) {
            const parentCard = this.boardModel.getCardById(
              checklists[checklistId].idCard
            );

            let parsedResult = parseDueDate(checklistItem.name, parentCard.due);

            /** create a new card */
            const childCard = await this.addCard({
              name: parsedResult.processedInputStr,
              due: parsedResult.dueDateStr,
              idLabels: parentCard.idLabels,
            });

            /** change name of checklist item to include link */
            await this.httpClient.asyncDelete(
              `/checklists/${checklistId}/checkItems/${checklistItem.id}/`
            );
            const replacedCheckItem = await this.httpClient.asyncPost(
              `/checklists/${checklistId}/checkItems/`,
              {
                /** prevents multiple URLs from being inserted */
                name: `${checklistItem.name.split("https://")[0]} ${
                  childCard.shortUrl
                }`,
              }
            );

            /** link added card to parent @1 */
            await this.httpClient.asyncPost(
              `/cards/${childCard.id}/attachments`,
              {
                name: `parent:${parentCard.id}|checklistId:${checklistId}|checkItemId:${replacedCheckItem.id}`,
                url: parentCard.shortUrl,
              }
            );
          }
        });
      });

    /** go through all cards */
    if (targetChecklist !== null) {
      /** if card completed, and part of a followup list, check item on followup list */
      allCards
        .filter((card) => card.dueComplete && card.badges.attachments > 0)
        .filter((card) => !ignoreLists.some((l) => l.id === card.idList))
        .map(async (card) => {
          card.attachments.map((attachment: any) => {
            if (
              attachment.name !== undefined &&
              attachment.name.indexOf("dependent") !== -1
            ) {
              const parsed: any = {};
              const info = attachment.name.split("|");
              for (const item of info) {
                let split = item.split(":");
                if (split.length === 2) {
                  Object.assign(parsed, { [split[0]]: split[1] });
                }
              }
              /** find checklist corresponding dependent to card and mark item complete */
              if (
                parsed.hasOwnProperty("checklistId") &&
                parsed.hasOwnProperty("checkItemId") &&
                this.boardModel.getAllChecklistItems().filter((x) => {
                  x.id === parsed["checkItemId"] && x.state !== "complete";
                }).length > 0
              ) {
                this.httpClient
                  .asyncPut(
                    `/cards/${parsed.dependent}/checkItem/${parsed.checkItemId}?` +
                      `state=complete`
                  )
                  .catch((err) => {
                    logger.info(err);
                  });
              }
            }
          });
        });
    }
  }

  public async markCardsDoneIfLinkedCheckItemsDone() {
    /**
     * if checklist item completed, and has card, complete card
     */
    for (const checklistItem of this.boardModel.getAllChecklistItems()) {
      if (checklistItem.state === "complete") {
        /** check that name includes link to card */
        const splitCheckItemName = checklistItem.name.split(" https://");
        if (splitCheckItemName.length > 1) {
          for (const card of this.boardModel.getAllCards()) {
            if (
              !card.dueComplete &&
              checklistItem.name.indexOf(card.shortUrl) !== -1
            ) {
              await this.httpClient.asyncPut(
                `/cards/${card.id}?dueComplete=true`
              );
            }
          }
        }
      }
    }
  }

  /**
   * move all cards from list to list if pass filter
   * @param fromListIds source list
   * @param toListId destination list
   * @param filter the function through which to filter all cards to determine whether or not they should
   *                  be moved
   */
  public async moveCardsFromToIf(
    fromListIds: string[],
    toListId: string,
    filter: (card: ICard) => boolean
  ): Promise<void> {
    for (const fromListId of fromListIds) {
      const from: List = this.boardModel.getListById(fromListId);
      const fromListCards = from.getCards();
      for (const card of fromListCards) {
        if (
          filter(card) &&
          card.idList === fromListId /** this double check may prevent a bug */
        ) {
          // TODO: this should be encapsulated in a moveCard operation
          await this.httpClient.asyncPut(
            `/cards/${card.id}?idList=${toListId}&pos=top`
          );

          /** update local model */
          [fromListId, toListId].forEach(async (id) => {
            this.boardModel.getListById(id).cards =
              await this.httpClient.asyncGet(`/lists/${id}/cards`);
          });

          card.idList = toListId;
        }
      }
    }
  }

  /**
   * assign due dates to all cards in list meating a condition filter
   * @param listId target list
   * @param dueInDays number of days in the future to assign due date. Only used if card not placed
   *                  between two existing cards with due dates (in that case, the midpoint between
   *                  those due dates will be used)
   * @param conditionFilter assign due dates for all cards in list meeting condition
   * @param randomStagger random number of days by which to modify each due date
   */
  public async assignDueDatesIf(
    listId: string,
    dueInDays: number,
    conditionFilter: (card: ICard) => boolean,
    randomStagger: number = null
  ): Promise<void> {
    const createDueDate = () => {
      if (randomStagger !== null) {
        let staggerNDays = Math.floor(Math.random() * (randomStagger + 1));
        if (Math.random() < 0.5) {
          staggerNDays *= -1;
        }
        dueInDays = Math.max(dueInDays + staggerNDays, 0);
      }
      return getNDaysFromNow(dueInDays);
    };

    const batch: Promise<any>[] = [];

    const targetListCards = this.boardModel.getListById(listId).cards;

    for (let i = 0; i < targetListCards.length; i++) {
      if (conditionFilter(targetListCards[i])) {
        let newDueDate: Date = null;
        const card = targetListCards[i];

        if (i > 0 && i < targetListCards.length - 1) {
          const cardAbove = targetListCards[i - 1];
          const cardBelow = targetListCards[i + 1];

          if (
            cardAbove.hasOwnProperty("due") &&
            cardAbove.due !== null &&
            cardAbove.due !== undefined &&
            cardBelow.hasOwnProperty("due") &&
            cardBelow.due !== null &&
            cardBelow.due !== undefined
          ) {
            /**
             * if placed in between two cards with due dates, use the average
             *  of these two due dates
             */
            newDueDate = getMidPointBetweenDates(
              new Date(cardAbove.due),
              new Date(cardBelow.due)
            );
          }
        }

        /** if not assigned above (card is not between two cards with due dates) */
        if (newDueDate === null) {
          newDueDate = createDueDate();
        }

        logger.info(`Assigning due date to ${card.name}: ${newDueDate}`);
        batch.push(
          this.httpClient.asyncPut(`/cards/${card.id}?due=${newDueDate}`)
        );
        card.due = newDueDate.toUTCString();
      }
    }

    await Promise.all(batch);
  }

  public async addLabelToCardsIfTextContains(
    labelName: string,
    checkFor: string[],
    maxCardCount: number = Infinity,
    intervalMs: number | null = null
  ): Promise<void> {
    checkFor = checkFor
      .filter((x) => x !== undefined && x !== null)
      .map((x) => x.toLowerCase());

    const allLabels = this.boardModel.getLabels();
    if (
      allLabels.hasOwnProperty(labelName) &&
      allLabels[labelName].length > 0
    ) {
      const labelId = this.boardModel.getLabels()[labelName];

      let cardCount: number = 0;

      for (const card of this.boardModel.getAllCards()) {
        if (cardCount >= maxCardCount) break;
        if (card.name === undefined) continue;

        const cardNameLowerCase = card.name.toLowerCase();
        const cardDescLowerCase = (card.desc || "").toLowerCase();
        const cardText = `${cardNameLowerCase} ${cardDescLowerCase}`;

        if (
          checkFor.some((x) => cardText.indexOf(x) !== -1) &&
          card.idLabels.indexOf(labelId) === -1
        ) {
          console.log(
            `LABEL ${cardCount} ${labelName} ${labelId} ${
              card.name
            } ${JSON.stringify(card.idLabels)}`
          );
          await this.httpClient.asyncPost(`/cards/${card.id}/idLabels?`, {
            value: labelId,
          });
          card.idLabels = card.idLabels || [];
          card.idLabels.push(labelId);
          cardCount++;
          if (intervalMs !== null) {
            await new Promise<void>((res) => {
              setTimeout(() => {
                res();
              }, intervalMs);
            });
          }
        }
      }
    }
  }

  public async markCardsInListDone(listId: string): Promise<void> {
    this.boardModel
      .getListById(listId)
      .getCards()
      .filter((card) => card.due !== null)
      .filter((card) => card.dueComplete === false)
      .map(async (card) => {
        await this.httpClient.asyncPut(`/cards/${card.id}?dueComplete=true`);
      });
  }

  public async deleteCardsInListIfLabeled(
    listId: string,
    labelName: string
  ): Promise<void> {
    this.boardModel
      .getListById(listId)
      .cards.filter((card: any) => {
        return card.labels.some((l: any) => l.name === labelName);
      })
      .forEach(async (cardWithLabel) => {
        await this.httpClient.asyncDelete(`/cards/${cardWithLabel.id}`);
      });
  }

  public async deleteCardByID(cardID: string) {
    await this.httpClient.asyncDelete(`/cards/${cardID}`);
  }

  public async addLabelToCard(cardId: string, labelId: string): Promise<void> {
    await this.httpClient.asyncPost(`/cards/${cardId}/idLabels`, {
      value: labelId,
    });
  }

  public async removeLabelFromCard(
    cardId: string,
    labelId: string
  ): Promise<void> {
    await this.httpClient.asyncDelete(`/cards/${cardId}/idLabels/${labelId}`);
  }

  public async moveCardToList(
    cardId: string,
    listId: string,
    pos: "top" | "bottom" | number = "top"
  ): Promise<void> {
    await this.httpClient.asyncPut(
      `/cards/${cardId}?idList=${encodeURIComponent(
        listId
      )}&pos=${encodeURIComponent(pos)}`
    );
  }

  public async attachUrlToCard(
    cardId: string,
    url: string,
    name: string,
    setCover: boolean = false
  ): Promise<any> {
    return await this.httpClient.asyncPost(`/cards/${cardId}/attachments`, {
      url,
      name,
      setCover,
    });
  }

  /**
   * set a solid color cover on a card (does not affect cards that already have an
   * image cover). `color` must be one of Trello's accepted cover colors.
   */
  public async setCardCoverColor(
    cardId: string,
    color: string,
    brightness: "light" | "dark" = "dark"
  ): Promise<void> {
    await this.httpClient.asyncPut(`/cards/${cardId}`, {
      cover: { color, brightness, size: "normal" },
    });
  }

  public async updateCardDescription(
    cardId: string,
    description: string
  ): Promise<void> {
    /** in the body, not the query string: Trello rejects the request once the URL gets long */
    await this.httpClient.asyncPut(`/cards/${cardId}`, { desc: description });
  }

  public async ensureLabel(
    labelName: string,
    color: string
  ): Promise<string> {
    const existingLabel = this.boardModel.getLabels()[labelName];
    if (existingLabel) {
      return existingLabel;
    }

    const label = await this.httpClient.asyncPost(
      `/boards/${this.boardModel.id}/labels`,
      {
        name: labelName,
        color,
      }
    );
    if (!label?.id) {
      throw new Error(`Failed to create Trello label ${labelName}`);
    }

    this.boardModel.Labels = {
      ...this.boardModel.getLabels(),
      [labelName]: label.id,
    };
    this.boardModel.LabelColors = {
      ...this.boardModel.getLabelColors(),
      [labelName]: label.color || color,
    };
    return label.id;
  }

  /** delete a label from the board, which also removes it from every card */
  public async deleteLabel(labelName: string): Promise<void> {
    const labels = { ...this.boardModel.getLabels() };
    const labelId = labels[labelName];
    if (!labelId) return;
    await this.httpClient.asyncDelete(`/labels/${labelId}`);
    delete labels[labelName];
    this.boardModel.Labels = labels;
    const colors = { ...this.boardModel.getLabelColors() };
    delete colors[labelName];
    this.boardModel.LabelColors = colors;
  }

  /** return the model list under `modelKey`, creating it at the left of the board if missing */
  public async ensureList(modelKey: string, listName: string): Promise<List> {
    const lists = this.boardModel.getLists() as Record<string, List>;
    if (lists[modelKey]?.id) return lists[modelKey];

    const created = await this.httpClient.asyncPost(
      `/boards/${this.boardModel.id}/lists?name=${encodeURIComponent(listName)}&pos=top`,
      {}
    );
    if (!created?.id) {
      throw new Error(`Failed to create Trello list ${listName}`);
    }
    lists[modelKey] = Object.assign(lists[modelKey] || new List(), {
      id: created.id,
      name: created.name,
      cards: [],
    });
    return lists[modelKey];
  }

  public async autoLinkRelatedCards(ignorePatterns: string[]): Promise<void> {
    const allCards = this.boardModel.getAllCards();

    const labelAssociations: { [labelId: string]: ICard[] } = {};

    /** create a data structure mapping labels to cards with those label IDs */
    allCards.forEach((card) => {
      for (let labelId of card.idLabels) {
        if (!labelAssociations.hasOwnProperty(labelId)) {
          Object.assign(labelAssociations, {
            [labelId]: [],
          });
        }
        labelAssociations[labelId].push(card);
      }
    });

    const maxLinksAdded = 100;
    let totalLinksAdded = 0;

    Object.keys(labelAssociations).forEach(async (key) => {
      for (let cardA of labelAssociations[key]) {
        const potentialLinksForCardA: ICard[] = [];
        for (let cardB of labelAssociations[key].filter(
          (x) => x.name !== cardA.name
        )) {
          /** compute common words with length > 3 */
          const wordsInCommon: string[] = [];
          const [wordsA, wordsB] = [cardA.name, cardB.name].map((y) =>
            y
              .split(" ")
              .map((x) => x.toLowerCase())
              .filter((x) => x.length > 3)
              .filter((x) => ignorePatterns.indexOf(x) === -1)
          );

          wordsA.forEach((wordA) => {
            wordsB.forEach((wordB) => {
              if (wordA === wordB && wordsInCommon.indexOf(wordA) === -1) {
                wordsInCommon.push(wordA);
              }
            });
          });

          if (wordsInCommon.length > 0) {
            potentialLinksForCardA.push(cardB);
          }
        }

        const maxTrelloAttachments = 10;
        const numPreExistingTrelloAttachments =
          cardA.badges.attachmentsByType.trello.card;
        /**
         * if for each card for which titles share a common word > 3 characters
         */
        if (
          potentialLinksForCardA.length > 0 &&
          numPreExistingTrelloAttachments < maxTrelloAttachments
        ) {
          const numAttachmentsCanAdd =
            maxTrelloAttachments - numPreExistingTrelloAttachments;

          /** sort linksNeeded by date (will link most recently updated cards if limited) */
          potentialLinksForCardA.sort((a: ICard, b: ICard) => {
            if (a.dateLastActivity === b.dateLastActivity) return 0;
            const dateA = new Date(a.dateLastActivity),
              dateB = new Date(b.dateLastActivity);
            if (+dateA > +dateB) return -1;
            return 1;
          });

          let numAddedThisCard = 0;

          const linksToAdd: ICard[] = [];

          /** generate linksToAdd list synchronously in order to obey constraints */
          potentialLinksForCardA.forEach((cardToLink: ICard) => {
            /** if cards not already linked */
            if (
              !cardA.attachments.some((x: unknown): boolean => {
                return (
                  (x as { url: string }).url.indexOf(cardToLink.shortUrl) !== -1
                );
              })
            ) {
              /** link cards (up to 10 trello attachments) */
              if (
                numAddedThisCard < numAttachmentsCanAdd &&
                totalLinksAdded < maxLinksAdded &&
                !cardA.actions.some((a: any) => {
                  if (a.data.hasOwnProperty("attachment")) {
                    /** do not re-link a card which has already been linked and removed */
                    return (
                      cardToLink.shortUrl.indexOf(a.data.attachment.name) !== -1
                    );
                  }
                  return false;
                }) &&
                !cardToLink.dueComplete
              ) {
                linksToAdd.push(cardToLink);

                numAddedThisCard++;
                /** increment badge value on card to affect iterations for other labels */
                cardA.badges.attachmentsByType.trello.card++;
                totalLinksAdded++;
              }
            }
          });

          /** post links asynchronously */
          linksToAdd.forEach(async (cardToLink: ICard) => {
            await this.httpClient.asyncPost(`/cards/${cardA.id}/attachments`, {
              url: cardToLink.shortUrl,
            });
          });
        }
      }
    });
  }

  public async removeDueDateFromCardsInList(listId: string): Promise<void> {
    this.boardModel
      .getListById(listId)
      .getCards()
      .filter(
        (card) =>
          card.hasOwnProperty("due") &&
          card.due !== null &&
          card.due !== undefined
      )
      .forEach(async (card) => {
        await this.httpClient.asyncPut(`/cards/${card.id}?due=null`);
      });
  }

  public async parseDueDatesFromCardNames(): Promise<void> {
    for (const card of this.boardModel.getAllCards()) {
      let parsedResult = parseDueDate(card.name, null),
        dueDate,
        parsedName;
      if (
        card.due === null &&
        (dueDate = parsedResult.dueDateStr) !== null &&
        (parsedName = parsedResult.processedInputStr) !== null
      ) {
        await this.httpClient.asyncPut(
          `/cards/${card.id}?due=${dueDate}&name=${parsedName}`
        );
      }
    }
  }

  public async getChecklistsForCardId(cardId: string) {
    return await this.httpClient.asyncGet(`/cards/${cardId}/checklists`);
  }

  public async addChecklistToCard(
    cardId: string,
    checklistName: string
  ): Promise<void> {
    const checklist = await this.httpClient.asyncPost(
      `/cards/${cardId}/checklists`,
      { name: checklistName }
    );

    if (checklist) {
      return checklist;
    } else {
      throw new Error("Failed to add checklist to the card.");
    }
  }

  public async addCheckItemToChecklist(
    checklistId: string,
    itemName: string,
    pos: "top" | "bottom" = "bottom"
  ): Promise<void> {
    return await this.httpClient
      .asyncPost(`/checklists/${checklistId}/checkItems`, {
        name: itemName,
        pos, // Use the pos parameter
        checked: false, // Set checked to false for an unchecked item
      })
      .catch((error) => {
        console.error("Error adding item to the checklist:", error);
      });
  }

  public async removeCheckItemFromChecklist(
    checklistId: string,
    checkItemId: string
  ): Promise<void> {
    return await this.httpClient
      .asyncDelete(`/checklists/${checklistId}/checkItems/${checkItemId}/`)
      .catch((error) => {
        console.error(`Failed to delete checklist item ${error}`);
      });
  }

  public async syncConfigJsonWithCard(jsonFileName: string, cardName: string) {
    const targetConfigSyncCard = this.boardModel.getCardByName(cardName);
    const configPath = join(process.cwd(), "config", jsonFileName);
    const loadedConfig = require(configPath);

    /** validate */
    if (
      [targetConfigSyncCard, loadedConfig].some((x) => {
        return x === undefined || typeof x !== "object";
      })
    ) {
      return;
    }

    const updateFromCard: ConfigObj = JSON.parse(targetConfigSyncCard.desc);

    const prevConfigUpdatePath = join(
      process.cwd(),
      "cache/",
      `old.${jsonFileName}`
    );
    let prevConfigUpdate = {};

    /** check cached previous configs to check for removals */
    if (existsSync(prevConfigUpdatePath))
      prevConfigUpdate = require(prevConfigUpdatePath);

    /** if literal updated in config file, and not in card, overwrite card value */
    updateLiteralsByDotPath(
      updateFromCard,
      detectLiteralChanges(
        loadedConfig as ConfigObj,
        prevConfigUpdate as ConfigObj
      )
    );

    removePropsByDotPath(
      loadedConfig,
      detectRemovals(updateFromCard, prevConfigUpdate).map(
        (removal) => removal.path
      )
    );
    removePropsByDotPath(
      updateFromCard,
      detectRemovals(loadedConfig, prevConfigUpdate).map(
        (removal) => removal.path
      )
    );

    const configUpdate = syncObjectsWithPreference(
      updateFromCard,
      loadedConfig
    );

    await this.httpClient.asyncPut(
      `/cards/${targetConfigSyncCard.id}?desc=${JSON.stringify(configUpdate)}`
    );

    // TODO: cache these with redis?

    /** cache update from merged objects to enable detection of deletions on next pass */
    writeFileSync(prevConfigUpdatePath, JSON.stringify(configUpdate));
    writeFileSync(configPath, JSON.stringify(configUpdate, null, 4));
  }

  async sortChecklistIncompleteFirst(
    cardId: string,
    checklistId: string
  ): Promise<void> {
    // 1. Fetch all check items
    const checklist = await this.httpClient.asyncGet(
      `/checklists/${checklistId}?checkItems=all`
    );

    console.log(`Sorting Checklist: ${checklist}`);
    if (!checklist?.checkItems?.length) return;

    const firstCompleteIndex = checklist.checkItems.findIndex(
      (item: CheckItem) => item.state === "complete"
    );
    if (
      firstCompleteIndex < 0 ||
      checklist.checkItems
        .slice(firstCompleteIndex)
        .every((item: CheckItem) => item.state === "complete")
    ) {
      return;
    }

    // 2. Partition items into incomplete and complete
    const incomplete = checklist.checkItems.filter(
      (i: CheckItem) => i.state === "incomplete"
    );
    const complete = checklist.checkItems.filter(
      (i: CheckItem) => i.state === "complete"
    );

    // 3. Merge back — incomplete first
    const sortedItems = [...incomplete, ...complete];

    console.log(`Sorted Items: ${JSON.stringify(sortedItems)}`);

    // 4. Update Trello positions
    for (let i = 0; i < sortedItems.length; i++) {
      const item = sortedItems[i];
      const pos = (i + 1) * 1000;
      console.log(sortedItems[i].name);
      await this.httpClient.asyncPut(
        `/cards/${cardId}/checklist/${checklistId}/checkItem/${item.id}?pos=${pos}`,
        { pos }
      );
    }
  }
  async deduplicateChecklistItems(checklistId: string): Promise<void> {
    // 1. Fetch all check items
    const checklist = await this.httpClient.asyncGet(
      `/checklists/${checklistId}?checkItems=all`
    );

    if (!checklist?.checkItems?.length) return;

    // 2. Track seen names (case-insensitive)
    const seen = new Set<string>();
    const duplicates: typeof checklist.checkItems = [];

    for (const item of checklist.checkItems) {
      const normalized = item.name.trim().toLowerCase();
      if (seen.has(normalized)) {
        console.log(`Found duplicate checklist item: ${item.name}`);
        duplicates.push(item);
      } else {
        seen.add(normalized);
      }
    }

    // 3. Delete duplicates from Trello
    for (const dup of duplicates) {
      await this.httpClient.asyncDelete(
        `/checklists/${checklistId}/checkItems/${dup.id}`
      );
    }

    if (duplicates.length > 0) {
      console.log(
        `✅ Removed ${duplicates.length} duplicate checklist item(s) from ${checklist.name}`
      );
    }
  }

  /**
   * every open card on the board, names only (one cheap request, not paged)
   */
  public async fetchCardIndex(): Promise<
    { id: string; name: string; idList: string; due: string | null }[]
  > {
    const cards = await this.httpClient.asyncGet(
      `/boards/${this.boardModel.id}/cards?fields=name,idList,due`
    );
    if (!Array.isArray(cards)) {
      throw new Error("Trello did not return the board's card index");
    }
    return cards;
  }

  /**
   * all cards of a list that is not part of the board model, with power-up data,
   *  or null when the board has no list with that name
   */
  public async fetchCardsInListNamed(
    listName: string
  ): Promise<{ id: string; cards: any[] } | null> {
    const list = this.allListsOnBoard.find((x) => x.name === listName);
    if (!list) return null;
    const cards = await this.httpClient.asyncGet(
      `/lists/${list.id}/cards?fields=name,due,recurrenceRule&pluginData=true`
    );
    if (!Array.isArray(cards)) {
      throw new Error(`Trello did not return the cards of list ${listName}`);
    }
    return { id: list.id, cards };
  }

  /** update fields of a card, sent as a JSON body */
  public async updateCard(
    cardId: string,
    fields: Record<string, unknown>
  ): Promise<void> {
    await this.httpClient.asyncPut(`/cards/${cardId}`, fields);
  }

  /**
   * load one page of a list's cards, newest first, resuming after the previous run's page
   */
  private async fetchCardPage(listId: string): Promise<ICard[]> {
    const url =
      `/lists/${listId}/cards` +
      `?attachments=true` +
      `&actions=deleteAttachmentFromCard,updateCard` +
      `&limit=${CARD_PAGE_SIZE}`;
    const cursor = this.cardCursors[listId];
    let cards = cursor ? await this.httpClient.asyncGet(`${url}&before=${cursor}`) : null;
    if (!Array.isArray(cards) || cards.length === 0) {
      /** no resume point, or nothing left past it: start again from the newest card */
      cards = await this.httpClient.asyncGet(url);
    }
    const next = nextCardCursor(cards, CARD_PAGE_SIZE);
    if (next) {
      this.nextCardCursors[listId] = next;
    }
    return cards;
  }

  /**
   * initialize the board model (pull data from Trello)
   */
  private async buildModel(): Promise<void> {
    logger.info(`Retrieving lists /board/${this.boardModel.id}/lists`);
    // TODO: can these requests be batched?
    /**
     * get all lists on board, map to lists specified on BoardModel
     */
    this.allListsOnBoard = await this.httpClient
      .asyncGet(`/board/${this.boardModel.id}/lists`)
      .catch((err) => console.error(err));
    if (typeof this.allListsOnBoard === "string") {
      this.allListsOnBoard = JSON.parse(this.allListsOnBoard);
    }

    const modelListsHandle = this.boardModel.getLists() as Record<string, List>;
    for (const responseList of this.allListsOnBoard) {
      logger.info(`handling response list ${JSON.stringify(responseList)}`);
      for (const listNameToFetch of this.boardModel.getListNames()) {
        logger.info(`fetching list ${listNameToFetch}`);
        if (
          responseList.name !== undefined &&
          responseList.name.toLowerCase().indexOf(listNameToFetch) !== -1
        ) {
          /** create a new list object in memory for each desired list */
          Object.assign(modelListsHandle[listNameToFetch], {
            id: responseList.id,
            name: responseList.name,
            cards: [],
          });
          /** fetch cards for list */
          modelListsHandle[listNameToFetch].cards = await this.fetchCardPage(
            responseList.id
          );
        }
      }
    }

    /**
     * get all checklists on board
     */
    const checklistsOnBoard = await this.httpClient.asyncGet(
      `/boards/${this.boardModel.id}/checklists`
    );

    for (const responseChecklist of checklistsOnBoard) {
      if (
        responseChecklist.hasOwnProperty("id") &&
        responseChecklist.id !== undefined
      ) {
        /** create a new checklist model in memory */
        (this.boardModel.getChecklists() as Record<string, Checklist>)[
          responseChecklist.id
        ] = new Checklist();
        Object.assign(
          (this.boardModel.getChecklists() as Record<string, Checklist>)[
            responseChecklist.id
          ],
          {
            id: responseChecklist.id,
            name: responseChecklist.name,
            idCard: responseChecklist.idCard,
          }
        );

        if (responseChecklist) {
          /** populate in memory checklist model with checklist items */
          for (const responseCheckItem of responseChecklist.checkItems) {
            const newCheckItem = new CheckItem();
            Object.assign(newCheckItem, {
              id: responseCheckItem.id,
              idChecklist: responseCheckItem.idChecklist,
              name: responseCheckItem.name,
              state: responseCheckItem.state,
            });
            this.boardModel
              .getChecklists()
              [responseChecklist.id].checkItems.push(newCheckItem);
          }
        }
      }
    }

    /**
     * get all labels on board
     */
    const allLabels: Record<string, string> = {};
    const allLabelColors: Record<string, string> = {};
    let labelResponse: Array<Record<string, string>> =
      await this.httpClient.asyncGet(`/boards/${this.boardModel.id}/labels`);
    if (typeof labelResponse === "string") {
      labelResponse = JSON.parse(labelResponse);
    }

    console.log(`Got labels ${JSON.stringify(labelResponse)}`);

    labelResponse.forEach((label: Record<string, string>) => {
      if (
        label.hasOwnProperty("id") &&
        label.hasOwnProperty("name") &&
        label.name.length > 0 &&
        label.hasOwnProperty("color") &&
        label.color !== null
      ) {
        allLabels[label.name] = label.id;
        allLabelColors[label.name] = label.color;
      }
    });

    this.boardModel.Labels = allLabels;
    this.boardModel.LabelColors = allLabelColors;
  }

  public async addListsToModelIfNameMeetsConditions(
    conditions: ((a: any) => boolean)[]
  ): Promise<List[]> {
    const result = [];

    const modelListsHandle: any = this.boardModel.getLists();
    for (const responseList of this.allListsOnBoard) {
      let qualifies = true;
      for (const condition of conditions) {
        if (!condition(responseList)) {
          qualifies = false;
        }
      }
      if (qualifies && !modelListsHandle.hasOwnProperty(responseList.name)) {
        /** create a new list object in memory for each desired list */
        const newList = new List();
        Object.assign(modelListsHandle, {
          [responseList.name]: Object.assign(newList, {
            id: responseList.id,
            name: responseList.name,
            cards: [],
          }),
        });

        /** fetch cards for list */
        modelListsHandle[responseList.name].cards =
          await this.httpClient.asyncGet(
            `/lists/${responseList.id}/cards?attachments=true&actions=deleteAttachmentFromCard,updateCard`
          );
        result.push(newList);
      }
    }

    return result;
  }

  /** can be used to pass lists from one BoardController to another */
  public importListsFromController(
    fromController: BoardController<BoardModel>
  ): List[] {
    const result: List[] = [];
    const fromControllerLists: Record<string, List> = <Record<string, List>>(
      fromController.boardModel.getLists()
    );
    for (const listIdx in fromControllerLists) {
      const fromList = fromControllerLists[listIdx];
      const copiedListWithTranslatedLabels: List = Object.assign(
        new List(),
        fromList
      );

      fromList.cards.forEach((x) => {
        x.idLabels = this.translateLabels(
          x.idLabels,
          fromController.boardModel.getLabels()
        );
      });

      result.push(copiedListWithTranslatedLabels);
    }
    result.forEach((resultList) => {
      this.boardModel.addList(resultList.name, resultList);
    });
    return result;
  }

  /** lists imported from another board will not share the same label IDs */
  private translateLabels(
    inputLabels: string[],
    inputLabelDict: Record<string, string>
  ): string[] {
    const result: string[] = [];
    inputLabels.forEach((inputLabelId) => {
      const allLabels = this.boardModel.getLabels();
      for (const i in allLabels) {
        for (const j in inputLabelDict) {
          if (inputLabelDict[j] === inputLabelId && i === j) {
            result.push(allLabels[i]);
          }
        }
      }
    });
    return result;
  }

  public dump(whichGroomer: string): void {
    // TODO: merge all this label stuff into a single json file

    logger.info("Caching labels");

    writeFileSync(
      join(process.cwd(), `cache/labels.${whichGroomer}.json`),
      JSON.stringify(this.boardModel.getLabels())
    );

    const labelData: any[] = [];
    this.boardModel.getAllCards().forEach((x) => {
      if (x.idLabels.length > 0) {
        labelData.push({ name: x.name, labels: x.idLabels });
      }
    });

    logger.info("Caching label data");
    writeFileSync(
      join(process.cwd(), `cache/label-data.${whichGroomer}.json`),
      JSON.stringify(labelData)
    );

    logger.info("Caching unlabeled cards");
    const unlabeledCards: any[] = this.boardModel
      .getAllCards()
      .filter((x) => x.idLabels.length === 0)
      .map((x) => x.name);
    writeFileSync(
      join(process.cwd(), `cache/unlabeled.${whichGroomer}.json`),
      JSON.stringify(unlabeledCards)
    );

    logger.info("Caching model");
    writeFileSync(
      join(process.cwd(), `cache/model.${whichGroomer}.json`),
      JSON.stringify(this.boardModel, null, 4)
    );
  }
}
