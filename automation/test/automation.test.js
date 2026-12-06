import test from "node:test";
import assert from "node:assert/strict";
import { fetchJikanAnimeCharacters } from "../lib/jikan.js";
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
