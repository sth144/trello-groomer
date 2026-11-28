import { assert, expect } from "chai";
import { existsSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import {
  loadMediaCache,
  duplicateCardIds,
  heuristicClassify,
  mediaCacheEntryIsFresh,
  normalizeTitle,
  shouldFetchArtworkForLabeledCard,
  shouldMoveNewlyClassifiedCard,
  streamingLabelName,
  canonicalStreamingService,
  tmdbGenreNames,
  bookGenreNames,
  musicGenreNames,
  genreEntryIsFresh,
  buildStreamingSummary,
  streamingProvidersFromDescription,
  typeToLabelName,
  typeToListName,
  upsertMediaDescriptionBlock,
} from "./media.groomer";
import { nextCardCursor } from "../controller/board.controller";

describe("Media groomer", () => {
  describe("type mappings", () => {
    it("maps media types to the live board list aliases", () => {
      expect(typeToListName("book")).to.equal("books");
      expect(typeToListName("movie")).to.equal("movies");
      expect(typeToListName("tv")).to.equal("tv");
      expect(typeToListName("music")).to.equal("music");
      expect(typeToListName("game")).to.equal("games");
      expect(typeToListName("food")).to.equal("food");
      expect(typeToListName("unknown")).to.equal(null);
    });

    it("maps media types to the live board label names", () => {
      expect(typeToLabelName("book")).to.equal("Books");
      expect(typeToLabelName("movie")).to.equal("Movies");
      expect(typeToLabelName("tv")).to.equal("Television");
      expect(typeToLabelName("music")).to.equal("Music");
      expect(typeToLabelName("game")).to.equal("Games");
      expect(typeToLabelName("food")).to.equal("Food & Restaurants");
      expect(typeToLabelName("unknown")).to.equal(null);
    });
  });

  describe("cache", () => {
    const cachePath = join(process.cwd(), "cache", "media-groomer-test-cache.json");

    afterEach(() => {
      if (existsSync(cachePath)) {
        unlinkSync(cachePath);
      }
    });

    it("ignores old cache versions", () => {
      writeFileSync(
        cachePath,
        JSON.stringify({
          version: 1,
          byTitle: {
            "andor season ii": {
              classification: {
                type: "book",
                confidence: 0.78,
                source: "google_books",
              },
              decidedAt: new Date().toISOString(),
            },
          },
        })
      );

      const cache = loadMediaCache(cachePath);
      expect(cache.version).to.equal(6);
      expect(Object.keys(cache.byTitle)).to.deep.equal([]);
    });

    it("expires low-confidence unknown entries quickly", () => {
      const staleUnknown = {
        classification: {
          type: "unknown" as const,
          confidence: 0.5,
          source: "heuristic" as const,
        },
        decidedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      };
      const staleMovie = {
        classification: {
          type: "movie" as const,
          confidence: 0.9,
          source: "omdb" as const,
        },
        decidedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      };

      expect(mediaCacheEntryIsFresh(staleUnknown, 3650)).to.equal(false);
      expect(mediaCacheEntryIsFresh(staleMovie, 3650)).to.equal(true);
    });
  });

  describe("movement decisions", () => {
    it("moves newly classified Inbox cards in the same pass", () => {
      expect(
        shouldMoveNewlyClassifiedCard({
          shouldClassifyUnlabeled: true,
          isProtectedList: false,
          isInboxCard: true,
          moveLabeledCardsAcrossBoard: false,
        })
      ).to.equal(true);
    });

    it("does not move newly classified cards out of protected lists", () => {
      expect(
        shouldMoveNewlyClassifiedCard({
          shouldClassifyUnlabeled: true,
          isProtectedList: true,
          isInboxCard: true,
          moveLabeledCardsAcrossBoard: true,
        })
      ).to.equal(false);
    });

    it("does not spend artwork lookup budget while a labeled card still needs moving", () => {
      expect(
        shouldFetchArtworkForLabeledCard({
          needsArtwork: true,
          shouldMoveByLabel: true,
          shouldCorrectManaged: false,
        })
      ).to.equal(false);
    });

    it("allows artwork lookup for labeled cards that are already in place", () => {
      expect(
        shouldFetchArtworkForLabeledCard({
          needsArtwork: true,
          shouldMoveByLabel: false,
          shouldCorrectManaged: false,
        })
      ).to.equal(true);
    });
  });

  describe("heuristics", () => {
    it("treats explicit movie hints as movie even when the title contains by", () => {
      const result = heuristicClassify("[movie] North by northwest");
      expect(result?.type).to.equal("movie");
      expect(result?.confidence).to.be.greaterThan(0.9);
    });

    it("treats season shorthand as television", () => {
      const result = heuristicClassify("South Park S27");
      expect(result?.type).to.equal("tv");
      expect(result?.confidence).to.be.greaterThan(0.8);
    });

    it("treats show wording as television", () => {
      const result = heuristicClassify("Mr. Show");
      expect(result?.type).to.equal("tv");
      expect(result?.confidence).to.be.greaterThan(0.9);
    });

    it("does not infer book from a plain movie title", () => {
      const result = heuristicClassify("The Matrix");
      expect(result?.type).to.not.equal("book");
    });
  });

  describe("descriptions", () => {
    it("extracts streaming services only from managed movie and TV metadata", () => {
      const description = upsertMediaDescriptionBlock(
        "Streaming: Manual note",
        { type: "movie", confidence: 0.93, source: "tmdb" },
        { streamingProviders: ["Max", "Criterion Channel"] }
      );
      expect(streamingProvidersFromDescription(description)).to.deep.equal([
        "Max",
        "Criterion Channel",
      ]);
      expect(streamingLabelName(" Max ")).to.equal("Streaming: Max");
      expect(streamingProvidersFromDescription("Streaming: Netflix")).to.deep.equal([]);
      expect(
        streamingProvidersFromDescription(
          upsertMediaDescriptionBlock("", { type: "book", confidence: 1, source: "heuristic" },
            { streamingProviders: ["Max"] })
        )
      ).to.deep.equal([]);
    });

    it("collapses provider variants into the parent streaming service", () => {
      const cases: Record<string, string> = {
        "Paramount Plus Essential": "Paramount+",
        "Paramount Plus Apple TV Channel ": "Paramount+",
        "Paramount+ Roku Premium Channel": "Paramount+",
        "AMC+ Amazon Channel": "AMC+",
        AMC: "AMC",
        "Netflix Standard with Ads": "Netflix",
        "Amazon Prime Video with Ads": "Amazon Prime Video",
        "Peacock Premium Plus": "Peacock",
        "Apple TV Plus Amazon Channel": "Apple TV+",
        "The Roku Channel": "The Roku Channel",
        "Criterion Channel": "Criterion Channel",
      };
      for (const raw of Object.keys(cases)) {
        expect(canonicalStreamingService(raw)).to.equal(cases[raw]);
      }
      const description = upsertMediaDescriptionBlock(
        "",
        { type: "tv", confidence: 0.93, source: "tmdb" },
        { streamingProviders: ["Paramount Plus Essential", "Paramount+ Amazon Channel", "Netflix"] }
      );
      expect(description).to.contain("Streaming: Paramount+, Netflix\n");
      expect(streamingProvidersFromDescription(description)).to.deep.equal(["Paramount+", "Netflix"]);
    });

    it("maps provider genres onto a fixed vocabulary, capped at two", () => {
      expect(tmdbGenreNames([18, 80, 53])).to.deep.equal(["Drama", "Crime"]);
      expect(tmdbGenreNames([10759, 28, 10765])).to.deep.equal(["Action", "Sci-Fi"]);
      expect(tmdbGenreNames([10770, 999])).to.deep.equal([]);
      expect(tmdbGenreNames(undefined)).to.deep.equal([]);

      expect(bookGenreNames(["Biography & Autobiography"])).to.deep.equal(["Biography"]);
      expect(bookGenreNames(["Political Science", "Fiction / Science Fiction"])).to.deep.equal([
        "Politics",
        "Sci-Fi",
      ]);
      expect(bookGenreNames(["Juvenile Fiction"])).to.deep.equal(["Fiction"]);
      expect(bookGenreNames(["Language Arts & Disciplines"])).to.deep.equal(["Education"]);
      expect(bookGenreNames(["Antiques & Collectibles"])).to.deep.equal([]);

      expect(
        musicGenreNames([
          { name: "seen live", count: 9 },
          { name: "alternative rock", count: 5 },
          { name: "hip hop", count: 7 },
          { name: "rock", count: 1 },
        ])
      ).to.deep.equal(["Hip-Hop", "Indie"]);
    });

    it("keeps found genres but retries an empty genre lookup after a week", () => {
      const now = Date.parse("2026-11-28T00:00:00Z");
      const old = "2026-11-01T00:00:00Z";
      expect(genreEntryIsFresh(undefined, now)).to.equal(false);
      expect(genreEntryIsFresh({ genres: ["Drama"], decidedAt: old }, now)).to.equal(true);
      expect(genreEntryIsFresh({ genres: [], decidedAt: old }, now)).to.equal(false);
      expect(genreEntryIsFresh({ genres: [], decidedAt: "2026-11-25T00:00:00Z" }, now)).to.equal(true);
    });

    it("groups titles by streaming service for the pinned summary card", () => {
      const summary = buildStreamingSummary([
        { title: "Zodiac", url: "https://trello.com/c/z", providers: ["Netflix", "Paramount Plus Essential"] },
        { title: "Alien", providers: ["Netflix Standard with Ads"] },
      ]);
      expect(summary).to.equal(
        [
          "# Available on streaming",
          "## Netflix\n- [Zodiac](https://trello.com/c/z)\n- Alien",
          "## Paramount+\n- [Zodiac](https://trello.com/c/z)",
        ].join("\n\n")
      );
      expect(buildStreamingSummary([])).to.contain("Nothing in the backlog");
    });

    it("appends a managed metadata block without removing manual text", () => {
      const result = upsertMediaDescriptionBlock(
        "manual notes",
        {
          type: "movie",
          confidence: 0.93,
          source: "tmdb",
          evidence: "TMDb movie match",
          title: "North by Northwest",
          year: "1959",
        },
        {
          metadataUrl: "https://www.themoviedb.org/movie/213",
          streamingProviders: ["Max", "Criterion Channel"],
        }
      );

      assert.include(result, "manual notes");
      assert.include(result, "<!-- media-groomer:start -->");
      assert.include(result, "Type: movie");
      assert.include(result, "Streaming: Max, Criterion Channel");
    });

    it("replaces only the managed metadata block", () => {
      const original = [
        "top notes",
        "",
        "<!-- media-groomer:start -->",
        "old block",
        "<!-- media-groomer:end -->",
        "",
        "bottom notes",
      ].join("\n");

      const result = upsertMediaDescriptionBlock(
        original,
        {
          type: "tv",
          confidence: 0.91,
          source: "tmdb",
          evidence: "TMDb tv match",
        },
        {}
      );

      assert.include(result, "top notes");
      assert.include(result, "bottom notes");
      assert.notInclude(result, "old block");
      assert.include(result, "Type: tv");
    });
  });

  describe("paging", () => {
    it("resumes after the oldest card of a full page and wraps after a short one", () => {
      const page = [{ id: "c3" }, { id: "c1" }, { id: "c2" }];
      expect(nextCardCursor(page, 3)).to.equal("c1");
      expect(nextCardCursor(page, 4)).to.equal(undefined);
      expect(nextCardCursor([], 3)).to.equal(undefined);
    });

    it("keeps the oldest card of each name when removing duplicates", () => {
      expect(
        duplicateCardIds([
          { id: "b2", name: "Dune " },
          { id: "a1", name: "Dune" },
          { id: "c3", name: "Emma" },
          { id: "d4", name: "Dune" },
        ])
      ).to.deep.equal(["b2", "d4"]);
    });
  });

  describe("normalization", () => {
    it("normalizes punctuation and whitespace consistently", () => {
      expect(normalizeTitle("  The Phoenician Scheme — 2025  ")).to.equal(
        "the phoenician scheme - 2025"
      );
    });
  });
});
