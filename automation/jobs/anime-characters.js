import { readAll, push, update } from "../lib/db.js";
import { gql, sleep } from "../lib/anilist.js";
import { fetchJikanAnimeCharacters } from "../lib/jikan.js";
import { isUsableImage } from "../lib/images.js";
import { toArabicMany, stripHtml } from "../lib/translate.js";

// شخصيات كل أنمي في الموقع (الرئيسية أولًا)، تُضاف إلى معرض الشخصيات مرة واحدة لكل أنمي
const ANIME_PER_RUN = Number(process.env.ANIME_CHARACTERS_PER_RUN || 5);
const CHARACTERS_PER_ANIME = 8;

const QUERY = `
query ($id: Int, $perPage: Int) {
  Media(id: $id, type: ANIME) {
    title { romaji english }
    startDate { year }
    characters(sort: [ROLE, FAVOURITES_DESC], perPage: $perPage) {
      edges { role node { id name { full } image { large } description(asHtml: false) dateOfBirth { month day } } }
    }
  }
}`;

const MONTHS_AR = ["", "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
const ROLE_AR = { MAIN: "رئيسية", SUPPORTING: "مساندة", BACKGROUND: "ثانوية" };
const JIKAN_ROLE_AR = { Main: "رئيسية", Supporting: "مساندة" };

async function filterUsableEdges(edges, validateImage = isUsableImage) {
  const valid = [];
  for (const edge of edges) {
    if (edge.node.image?.large && await validateImage(edge.node.image.large)) valid.push(edge);
  }
  return valid;
}

export async function runAnimeCharacters({
  readAllFn = readAll,
  pushFn = push,
  updateFn = update,
  gqlFn = gql,
  fetchJikanFn = fetchJikanAnimeCharacters,
  validateImageFn = isUsableImage,
  translateManyFn = toArabicMany,
  stripHtmlFn = stripHtml,
  sleepFn = sleep,
} = {}) {
  const pending = (await readAllFn("videos", "anime"))
    .filter((a) => a.sourceId?.startsWith("anilist-anime:") && !a.charactersSynced)
    .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
    .slice(0, ANIME_PER_RUN);
  const existing = new Set((await readAllFn("gallery", "images")).map((i) => i.sourceId).filter(Boolean));
  const deferred = [];
  console.log(`شخصيات الأنميات: ${pending.length} أنمي بانتظار المزامنة`);

  for (const anime of pending) {
    const id = Number(anime.sourceId.split(":")[1]);
    let Media = null;
    let edges = [];
    let source = "AniList";

    try {
      const result = await gqlFn(QUERY, { id, perPage: CHARACTERS_PER_ANIME });
      Media = result.Media;
      edges = Media?.characters?.edges || [];
      edges = await filterUsableEdges(edges, validateImageFn);
      if (!edges.length) {
        throw new Error("AniList returned no usable character images");
      }
      edges = edges.map((edge) => ({ ...edge, sourceId: `anilist-char:${edge.node.id}` }));
    } catch (error) {
      if (!anime.malId) {
        const reason = `${anime.title}: AniList unavailable and no MAL ID exists for Jikan fallback`;
        deferred.push(reason);
        console.warn(`[anime-characters] ${reason}; سيبقى الأنمي معلقًا للمحاولة القادمة: ${error.message}`);
        await sleepFn(700);
        continue;
      }

      console.warn(`AniList characters unavailable for ${anime.title}; trying Jikan: ${error.message}`);
      let fallback;
      try {
        fallback = await fetchJikanFn(anime.malId);
      } catch (fallbackError) {
        deferred.push(`${anime.title}: Jikan fallback failed: ${fallbackError.message}`);
        console.warn(`[anime-characters] فشل Jikan مع ${anime.title}؛ سيبقى الأنمي معلقًا للمحاولة القادمة دون إيقاف بقية الأنميات: ${fallbackError.message}`);
        await sleepFn(700);
        continue;
      }

      const usableFallback = [];
      for (const character of fallback) {
        if (await validateImageFn(character.image)) usableFallback.push(character);
      }
      if (!usableFallback.length) {
        deferred.push(`${anime.title}: Jikan returned no usable character images`);
        console.warn(`[anime-characters] لم يعثر Jikan على صور صالحة لـ ${anime.title}؛ سيبقى الأنمي معلقًا للمحاولة القادمة.`);
        await sleepFn(700);
        continue;
      }
      source = "Jikan";
      edges = usableFallback.slice(0, CHARACTERS_PER_ANIME).map((character) => ({
        sourceId: character.sourceId,
        role: character.role,
        node: {
          id: character.id,
          name: { full: character.name },
          image: { large: character.image },
          description: character.description,
          dateOfBirth: null,
        },
      }));
    }

    const fresh = edges.filter((edge) => edge.node.image?.large && !existing.has(edge.sourceId));
    const names = await translateManyFn(fresh.map((edge) => edge.node.name.full));
    const details = await translateManyFn(fresh.map((edge) => stripHtmlFn(edge.node.description || "").slice(0, 1200)));
    const animeTitle = anime.title;

    for (const [i, edge] of fresh.entries()) {
      const c = edge.node;
      await pushFn("gallery", "images", {
        title: `${names[i]} - ${c.name.full}`,
        anime: animeTitle,
        animeId: anime.id,
        role: ROLE_AR[edge.role] || JIKAN_ROLE_AR[edge.role] || "",
        type: "character",
        birthdate: c.dateOfBirth?.month ? `${c.dateOfBirth.day || ""} ${MONTHS_AR[c.dateOfBirth.month]}`.trim() : "غير معروف",
        seasons: animeTitle,
        start_date: Media?.startDate?.year ? String(Media.startDate.year) : "",
        details: details[i] || "",
        image: c.image.large,
        uploadedAt: new Date().toISOString(),
        uploadedBy: "auto",
        sourceId: edge.sourceId,
      });
      existing.add(edge.sourceId);
    }

    await updateFn("videos", `anime/${anime.id}`, {
      charactersSynced: true,
      charactersSource: source,
      charactersSyncedAt: new Date().toISOString(),
    });
    console.log(`أُضيفت ${fresh.length} شخصية لـ ${animeTitle} (المصدر: ${source})`);
    await sleepFn(700);
  }

  if (deferred.length) {
    throw new Error(`تعذرت مزامنة ${deferred.length} من الأنميات؛ بقيت معلقة لإعادة المحاولة: ${deferred.join(" | ")}`);
  }
}
