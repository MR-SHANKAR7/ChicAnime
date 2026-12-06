import test from "node:test";
import assert from "node:assert/strict";
import { fetchJikanAnimeCharacters } from "../lib/jikan.js";
import { runAnimeCharacters } from "../jobs/anime-characters.js";
import { runImageHealth } from "../jobs/image-health.js";

const jikanResponse = {
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => ({
    data: [{
      character: {
        mal_id: 7,
        name: "Test Character",
        images: { webp: { image_url: "https://example.com/character.webp" } },
        about: "Test description",
      },
      role: "Main",
    }],
  }),
};

test("Jikan retries a transient network failure and returns character data", async () => {
  let attempts = 0;
  const characters = await fetchJikanAnimeCharacters(123, {
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("fetch failed");
      return jikanResponse;
    },
    sleepFn: async () => {},
  });

  assert.equal(attempts, 2);
  assert.equal(characters.length, 1);
  assert.equal(characters[0].sourceId, "jikan-char:123:7");
});

test("Jikan reports a clear error after exhausting network retries", async () => {
  let attempts = 0;
  await assert.rejects(
    fetchJikanAnimeCharacters(123, {
      fetchImpl: async () => {
        attempts += 1;
        throw new TypeError("fetch failed");
      },
      sleepFn: async () => {},
    }),
    /Jikan character lookup failed for anime 123: fetch failed/,
  );
  assert.equal(attempts, 3);
});

test("one failed anime fallback does not stop the next anime from syncing", async () => {
  const pushed = [];
  const updated = [];
  const anime = [
    { id: "anime-1", sourceId: "anilist-anime:62218", title: "Anime One", malId: 123, popularity: 20 },
    { id: "anime-2", sourceId: "anilist-anime:100", title: "Anime Two", malId: 456, popularity: 10 },
  ];

  await assert.rejects(
    runAnimeCharacters({
      readAllFn: async (_database, node) => node === "anime" ? anime : [],
      gqlFn: async (_query, { id }) => {
        if (id === 62218) throw new Error("AniList returned no usable character images");
        return {
          Media: {
            startDate: { year: 2026 },
            characters: {
              edges: [{
                role: "MAIN",
                node: {
                  id: 99,
                  name: { full: "Working Character" },
                  image: { large: "https://example.com/working.webp" },
                  description: "A test character",
                  dateOfBirth: null,
                },
              }],
            },
          },
        };
      },
      fetchJikanFn: async () => { throw new Error("fetch failed"); },
      validateImageFn: async () => true,
      translateManyFn: async (values) => values,
      stripHtmlFn: (value) => value,
      pushFn: async (_database, _node, record) => { pushed.push(record); },
      updateFn: async (_database, path, data) => { updated.push({ path, data }); },
      sleepFn: async () => {},
    }),
    /Anime One: Jikan fallback failed/,
  );

  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].anime, "Anime Two");
  assert.deepEqual(updated.map((entry) => entry.path), ["anime/anime-2"]);
  assert.equal(updated[0].data.charactersSynced, true);
});

test("image health stays non-destructive when clean mode is disabled", async () => {
  let deleted = 0;
  let updated = 0;
  const result = await runImageHealth({
    readAllFn: async () => [{
      id: "character-1",
      type: "character",
      uploadedBy: "auto",
      sourceId: "anilist-char:7",
      image: "https://example.com/broken.webp",
    }],
    validateImageFn: async () => false,
    fetchAniListImageFn: async () => "",
    fetchJikanImageFn: async () => "",
    removeFn: async () => { deleted += 1; },
    updateFn: async () => { updated += 1; },
    clean: false,
  });

  assert.equal(result.dryRun, true);
  assert.equal(result.unrecoverable, 1);
  assert.equal(result.deleted, 0);
  assert.equal(deleted, 0);
  assert.equal(updated, 0);
});
