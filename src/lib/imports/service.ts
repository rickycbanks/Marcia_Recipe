import type { Account, RecipeDraft, StagedMediaItem } from "@/types";
import { audit } from "@/lib/audit/log";
import { forbidden, notFound } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { stageMediaUpload } from "@/lib/media/service";
import { MEDIA_LIMITS } from "@/lib/validation/constants";
import { ssrfSafeFetch, type FetchOptions } from "./fetch";
import { extractRecipeFromHtml } from "./parse";
import { parseRecipeText } from "./ocr";
import { extractRecipeImageUrls } from "./recipeImage";

/**
 * Owner-only URL import. Tries fetch strategies in order; every strategy
 * goes through the SSRF-safe fetcher. The endpoint NEVER persists a recipe —
 * it returns a draft that the owner reviews in the editor before saving.
 * A recipe photo found on the source page is staged (tmp/staged-media) and
 * returned for the owner to accept or discard in the import panel.
 */

export type ImportStrategy = "direct" | "print-view" | "wayback" | "jina";

export interface ImportResult {
  draft: RecipeDraft;
  strategy: ImportStrategy;
  via: string;
  finalUrl: string;
  attempts: { strategy: ImportStrategy; error?: string }[];
  /** Staged recipe photo ready for owner review, or null when none was usable. */
  image: StagedMediaItem | null;
  /** Non-fatal notices (for example, a found photo that could not be downloaded). */
  notices: string[];
}

type ImportBaseResult = Omit<ImportResult, "image" | "notices">;

interface StrategyOutcome {
  result: ImportBaseResult;
  imageCandidates: string[];
}

const MAX_IMAGE_CANDIDATES = 3;

function ensureOwner(account: Account): void {
  if (account.type !== "owner") throw forbidden("Only the owner can import recipes");
}

/**
 * Wayback and Jina return archived/rendered representations, so their image
 * URLs are not directly usable. Try the original page directly for image
 * discovery only; failure is ignored.
 */
async function originalPageImageCandidates(url: string, opts: FetchOptions): Promise<string[]> {
  try {
    const page = await ssrfSafeFetch(url, opts);
    return extractRecipeImageUrls(page.body, page.finalUrl);
  } catch (err) {
    logger.info("Recipe image page fetch failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

async function tryDirect(url: string, opts: FetchOptions): Promise<StrategyOutcome | null> {
  const page = await ssrfSafeFetch(url, opts);
  const extracted = extractRecipeFromHtml(page.body, page.finalUrl);
  if (!extracted) return null;
  return {
    result: {
      draft: extracted.draft,
      strategy: "direct",
      via: extracted.via,
      finalUrl: page.finalUrl,
      attempts: [],
    },
    imageCandidates: extractRecipeImageUrls(page.body, page.finalUrl),
  };
}

async function tryPrintView(url: string, opts: FetchOptions): Promise<StrategyOutcome | null> {
  const withParam = new URL(url);
  withParam.searchParams.set("print", "1");
  const page = await ssrfSafeFetch(withParam.toString(), opts);
  const extracted = extractRecipeFromHtml(page.body, page.finalUrl);
  if (!extracted) return null;
  return {
    result: {
      draft: extracted.draft,
      strategy: "print-view",
      via: extracted.via,
      finalUrl: page.finalUrl,
      attempts: [],
    },
    imageCandidates: extractRecipeImageUrls(page.body, page.finalUrl),
  };
}

async function tryWayback(url: string, opts: FetchOptions): Promise<StrategyOutcome | null> {
  // Ask the Wayback Machine for the newest snapshot, then fetch THAT (both
  // requests are to public archive.org hosts, still via the SSRF guard).
  const api = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`;
  const availability = await ssrfSafeFetch(api, {
    ...opts,
    allowedContentTypes: /^(application\/json|text\/plain)/i,
  });
  let snapshotUrl: string | null = null;
  try {
    const parsed = JSON.parse(availability.body) as {
      archived_snapshots?: { snapshot?: { url?: string; status?: string } };
    };
    snapshotUrl = parsed.archived_snapshots?.snapshot?.url ?? null;
  } catch {
    return null;
  }
  if (!snapshotUrl) return null;
  const page = await ssrfSafeFetch(snapshotUrl, opts);
  const extracted = extractRecipeFromHtml(page.body, url);
  if (!extracted) return null;
  return {
    result: {
      draft: extracted.draft,
      strategy: "wayback",
      via: extracted.via,
      finalUrl: page.finalUrl,
      attempts: [],
    },
    imageCandidates: await originalPageImageCandidates(url, opts),
  };
}

async function tryJina(url: string, opts: FetchOptions): Promise<StrategyOutcome | null> {
  // r.jina.ai renders a page to plain markdown text; parse it with the OCR heuristics.
  const page = await ssrfSafeFetch(`https://r.jina.ai/${url}`, {
    ...opts,
    allowedContentTypes: /^(text\/plain|text\/markdown|text\/html)/i,
  });
  const draft = parseRecipeText(page.body);
  if (!draft.title || draft.ingredients.length === 0) return null;
  draft.sourceUrl = url;
  return {
    result: {
      draft,
      strategy: "jina",
      via: "text-heuristics",
      finalUrl: page.finalUrl,
      attempts: [],
    },
    imageCandidates: await originalPageImageCandidates(url, opts),
  };
}

/**
 * Download candidate images through the SSRF-safe fetcher in priority order,
 * validate them with the existing media pipeline (raster decode + WebP), and
 * stage the first usable one. Every failure is non-fatal.
 */
async function tryStageImportImage(
  account: Account,
  candidateUrls: string[],
  title: string,
  opts: FetchOptions,
): Promise<{ image: StagedMediaItem | null; notice?: string }> {
  const unique = Array.from(new Set(candidateUrls)).slice(0, MAX_IMAGE_CANDIDATES);
  if (unique.length === 0) return { image: null };

  for (const imageUrl of unique) {
    try {
      const page = await ssrfSafeFetch(imageUrl, {
        ...opts,
        maxBytes: MEDIA_LIMITS.maxUploadBytes,
        allowedContentTypes: /^image\/(?:jpe?g|png|webp|avif|gif|tiff?)\b/i,
        accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8",
      });
      // processImageUpload inside stageMediaUpload validates real raster bytes
      // via Sharp decode and converts to WebP before staging.
      const item = await stageMediaUpload(account, page.buffer, title.trim().slice(0, 200) || "Recipe photo");
      return { image: item };
    } catch (err) {
      // Never log response bodies/buffers — only the safe error message.
      logger.info("Recipe image download failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return {
    image: null,
    notice: "A recipe photo was found on the source page but could not be downloaded; add one manually if needed.",
  };
}

export async function importRecipeFromUrl(
  account: Account,
  url: string,
  opts: FetchOptions = {},
): Promise<ImportResult> {
  ensureOwner(account);
  const attempts: ImportResult["attempts"] = [];
  const strategies: [ImportStrategy, (u: string, o: FetchOptions) => Promise<StrategyOutcome | null>][] = [
    ["direct", tryDirect],
    ["print-view", tryPrintView],
    ["wayback", tryWayback],
    ["jina", tryJina],
  ];
  for (const [name, fn] of strategies) {
    try {
      const outcome = await fn(url, opts);
      if (outcome) {
        const imageOutcome = await tryStageImportImage(account, outcome.imageCandidates, outcome.result.draft.title, opts);
        const result: ImportResult = {
          ...outcome.result,
          attempts,
          image: imageOutcome.image,
          notices: imageOutcome.notice ? [imageOutcome.notice] : [],
        };
        await audit({
          type: "import.performed",
          actorAccountId: account.id,
          clientAddress: null,
          detail: { url, strategy: name, via: result.via },
        });
        return result;
      }
      attempts.push({ strategy: name, error: "no recipe found" });
    } catch (err) {
      logger.info("Import strategy failed", { strategy: name, error: String(err) });
      attempts.push({ strategy: name, error: err instanceof Error ? err.message : String(err) });
    }
  }
  throw notFound("No recipe could be extracted from that URL");
}

/** Server-side parse of OCR text (kept here so heuristics are shared & tested). */
export function parseOcrText(account: Account, text: string): RecipeDraft {
  ensureOwner(account);
  return parseRecipeText(text);
}
