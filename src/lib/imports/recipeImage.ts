import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";

/**
 * Extract candidate recipe-photo URLs from an HTML page. Pure and deterministic
 * (no network) so the heuristics are easy to unit test. Priority order:
 *   1. JSON-LD Recipe `image` (array / ImageObject aware, highest resolution first)
 *   2. Open Graph `og:image` tags
 *   3. Twitter `twitter:image` / `twitter:image:src` tags
 *   4. Large in-content <img> elements, scored by dimensions and recipe hints
 *
 * The service then downloads candidates through the SSRF-safe fetcher in that
 * order and stages the first one that decodes as a raster image.
 */

export type RecipeImageSource = "json-ld" | "og" | "twitter" | "img";

export interface RecipeImageCandidate {
  url: string;
  source: RecipeImageSource;
  width?: number;
  height?: number;
}

type JsonObject = Record<string, unknown>;

const MIN_DIMENSION = 120;

/** Class/id/alt/title tokens that usually identify chrome rather than food. */
const SKIP_ATTR_HINT =
  /(?:^|[-_\s])(?:logo|logos|icon|icons|avatar|avatars|sprite|sprites|badge|badges|emoji|spacer|pixel|tracking|share|social|advert|advertisement|banner|sponsor|gravatar|author|byline|site-title)(?:$|[-_\s])/i;

/** Class/id/alt/title tokens that suggest the actual recipe photo. */
const POSITIVE_ATTR_HINT =
  /(?:^|[-_\s])(?:recipe|food|dish|meal|photo|hero|featured|main-image|post-image|wp-post-image|entry-image|thumbnail)(?:$|[-_\s])/i;

/** URL path hints that usually identify chrome or tracking pixels. */
const SKIP_URL_HINT =
  /(?:^|[/_.-])(?:logo|logos|icon|icons|avatar|avatars|sprite|sprites|badge|badges|emoji|spacer|pixel|tracking|gravatar)(?:[/_.-]|$)/i;

function isSvgOrIco(url: string): boolean {
  return /\.(?:svg|ico)(?:[?#]|$)/i.test(url);
}

function parseDimension(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value > 0 ? value : undefined;
  if (typeof value === "string") {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(value);
    if (match) {
      const parsed = Number(match[1]);
      return parsed > 0 ? parsed : undefined;
    }
  }
  return undefined;
}

/** WordPress-style size suffixes (`photo-1024x768.jpg`) and similar URL hints. */
function dimensionsFromUrl(url: string): { width?: number; height?: number } {
  const match = /[-_/](\d{2,5})x(\d{2,5})(?:[.@_-]|$)/.exec(url);
  if (!match) return {};
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return {};
  return { width, height };
}

function isTiny(width?: number, height?: number): boolean {
  if (width !== undefined && width < MIN_DIMENSION) return true;
  if (height !== undefined && height < MIN_DIMENSION) return true;
  return false;
}

function resolveImageUrl(raw: unknown, baseUrl: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // data:/blob: images are placeholders or icons, never a downloaded photo.
  if (/^(?:data|blob|javascript|mailto|about|tel):/i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

/* ------------------------------- JSON-LD ---------------------------------- */

function findJsonLdRecipeNodes($: cheerio.CheerioAPI): JsonObject[] {
  const recipes: JsonObject[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text();
    if (!raw.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // malformed JSON-LD is common in the wild — skip that block
    }
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (node && typeof node === "object") {
        const obj = node as JsonObject;
        const type = obj["@type"];
        const isRecipe = type === "Recipe" || (Array.isArray(type) && type.includes("Recipe"));
        if (isRecipe) recipes.push(obj);
        if (Array.isArray(obj["@graph"])) visit(obj["@graph"]);
      }
    };
    visit(parsed);
  });
  return recipes;
}

function jsonLdImageEntries(value: unknown): { url: string; width?: number; height?: number }[] {
  if (typeof value === "string") return [{ url: value }];
  if (Array.isArray(value)) return value.flatMap(jsonLdImageEntries);
  if (value && typeof value === "object") {
    const obj = value as JsonObject;
    const width = parseDimension(obj.width);
    const height = parseDimension(obj.height);
    return jsonLdImageEntries(obj.url ?? obj.contentUrl).map((entry) => ({
      url: entry.url,
      width: entry.width ?? width,
      height: entry.height ?? height,
    }));
  }
  return [];
}

function sortByResolution<T extends { width?: number; height?: number }>(entries: T[]): T[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const aArea = (a.entry.width ?? 0) * (a.entry.height ?? 0);
      const bArea = (b.entry.width ?? 0) * (b.entry.height ?? 0);
      if (bArea !== aArea) return bArea - aArea;
      const aWidth = a.entry.width ?? 0;
      const bWidth = b.entry.width ?? 0;
      if (bWidth !== aWidth) return bWidth - aWidth;
      return a.index - b.index;
    })
    .map(({ entry }) => entry);
}

function collectJsonLdCandidates(recipes: JsonObject[], baseUrl: string): RecipeImageCandidate[] {
  const resolved: RecipeImageCandidate[] = [];
  for (const recipe of recipes) {
    for (const entry of jsonLdImageEntries(recipe.image)) {
      const url = resolveImageUrl(entry.url, baseUrl);
      if (!url || SKIP_URL_HINT.test(url) || isSvgOrIco(url)) continue;
      const urlDims = dimensionsFromUrl(url);
      const candidate: RecipeImageCandidate = {
        url,
        source: "json-ld",
        width: entry.width ?? urlDims.width,
        height: entry.height ?? urlDims.height,
      };
      if (isTiny(candidate.width, candidate.height)) continue;
      resolved.push(candidate);
    }
  }
  return sortByResolution(resolved);
}

/* --------------------------- Open Graph / Twitter -------------------------- */

function collectMetaCandidates($: cheerio.CheerioAPI, baseUrl: string): RecipeImageCandidate[] {
  const og: RecipeImageCandidate[] = [];
  const twitter: RecipeImageCandidate[] = [];

  $("meta").each((_, el) => {
    const $el = $(el);
    const key = ($el.attr("property") ?? $el.attr("name") ?? "").trim().toLowerCase();
    if (!key) return;
    const isOg = key === "og:image" || key === "og:image:url" || key === "og:image:secure_url";
    const isTwitter = key === "twitter:image" || key === "twitter:image:src";
    if (!isOg && !isTwitter) return;
    const url = resolveImageUrl($el.attr("content"), baseUrl);
    if (!url || SKIP_URL_HINT.test(url) || isSvgOrIco(url)) return;
    const dims = dimensionsFromUrl(url);
    const candidate: RecipeImageCandidate = {
      url,
      source: isOg ? "og" : "twitter",
      width: dims.width,
      height: dims.height,
    };
    if (isTiny(candidate.width, candidate.height)) return;
    (isOg ? og : twitter).push(candidate);
  });

  return [...og, ...twitter];
}

/* ------------------------------ <img> fallback ----------------------------- */

interface SrcsetEntry {
  url: string;
  width?: number;
  density?: number;
}

function parseSrcset(srcset: string): SrcsetEntry[] {
  const entries: SrcsetEntry[] = [];
  for (const part of srcset.split(",")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    const url = tokens[0];
    if (!url) continue;
    let width: number | undefined;
    let density: number | undefined;
    for (const token of tokens.slice(1)) {
      const widthMatch = /^(\d+(?:\.\d+)?)w$/i.exec(token);
      if (widthMatch) width = Number(widthMatch[1]);
      const densityMatch = /^(\d+(?:\.\d+)?)x$/i.exec(token);
      if (densityMatch) density = Number(densityMatch[1]);
    }
    entries.push({ url, width, density });
  }
  return entries;
}

interface PickedSource {
  url: string;
  width?: number;
  height?: number;
}

function pickImgSource(
  $: cheerio.CheerioAPI,
  $img: cheerio.Cheerio<AnyNode>,
  baseUrl: string,
): PickedSource | null {
  const attrWidth = parseDimension($img.attr("width"));
  const attrHeight = parseDimension($img.attr("height"));
  const srcset = $img.attr("srcset") ?? $img.attr("data-srcset");
  const lazyAttr = $img.attr("data-src") ?? $img.attr("data-lazy-src") ?? $img.attr("data-original");

  let srcsetBest: PickedSource | null = null;
  if (srcset) {
    const entries: PickedSource[] = [];
    for (const entry of parseSrcset(srcset)) {
      const url = resolveImageUrl(entry.url, baseUrl);
      if (!url) continue;
      const dims = dimensionsFromUrl(url);
      entries.push({ url, width: entry.width ?? dims.width, height: dims.height });
    }
    entries.sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
    srcsetBest = entries[0] ?? null;
  }

  const lazyUrl = resolveImageUrl(lazyAttr, baseUrl);
  const srcUrl = resolveImageUrl($img.attr("src"), baseUrl);

  // Prefer a high-resolution srcset entry, then a lazy-load source, then the
  // highest srcset entry available, then the plain src attribute.
  const chosen: PickedSource | null =
    (srcsetBest && (srcsetBest.width ?? 0) >= 200 ? srcsetBest : null) ??
    (lazyUrl ? { url: lazyUrl } : null) ??
    srcsetBest ??
    (srcUrl ? { url: srcUrl } : null);
  if (!chosen) return null;

  const urlDims = dimensionsFromUrl(chosen.url);
  const width = Math.max(chosen.width ?? 0, attrWidth ?? 0, urlDims.width ?? 0) || undefined;
  const height = Math.max(chosen.height ?? 0, attrHeight ?? 0, urlDims.height ?? 0) || undefined;
  return { url: chosen.url, width, height };
}

function isInRecipeScope($img: cheerio.Cheerio<AnyNode>, $: cheerio.CheerioAPI): boolean {
  let inScope = false;
  $img.parents().each((_, parent) => {
    if (inScope) return;
    const node = parent as { tagName?: string };
    const tag = node.tagName?.toLowerCase();
    if (tag === "article") {
      inScope = true;
      return;
    }
    const $parent = $(parent);
    const hints = `${$parent.attr("class") ?? ""} ${$parent.attr("id") ?? ""} ${$parent.attr("itemtype") ?? ""}`.toLowerCase();
    if (hints.includes("recipe")) inScope = true;
  });
  return inScope;
}

function collectImgCandidates($: cheerio.CheerioAPI, baseUrl: string): RecipeImageCandidate[] {
  const scored: (RecipeImageCandidate & { score: number; order: number })[] = [];

  $("img").each((order, el) => {
    const $img = $(el);
    if ($img.closest("nav, footer, aside, header").length > 0) return;
    if (($img.attr("aria-hidden") ?? "").toLowerCase() === "true") return;
    const role = ($img.attr("role") ?? "").toLowerCase();
    if (role === "presentation" || role === "none") return;

    const attrs = [$img.attr("class"), $img.attr("id"), $img.attr("alt"), $img.attr("title")]
      .filter(Boolean)
      .join(" ");
    if (SKIP_ATTR_HINT.test(attrs)) return;

    const picked = pickImgSource($, $img, baseUrl);
    if (!picked) return;
    if (SKIP_URL_HINT.test(picked.url) || isSvgOrIco(picked.url)) return;
    if (isTiny(picked.width, picked.height)) return;

    const positive = POSITIVE_ATTR_HINT.test(attrs);
    const itempropImage = ($img.attr("itemprop") ?? "").toLowerCase() === "image";
    const inRecipeScope = isInRecipeScope($img, $);
    const width = picked.width ?? 0;
    const height = picked.height ?? 0;

    let score = 0;
    if (width && height) score += Math.min(width, 2500) * Math.min(height, 2500);
    else if (width) score += Math.min(width, 2500) * 800;
    else score += 400_000;
    if (positive || itempropImage) score += 1_000_000;
    if (inRecipeScope) score += 600_000;
    if (width >= 600) score += 400_000;

    scored.push({
      url: picked.url,
      source: "img",
      width: picked.width,
      height: picked.height,
      score,
      order,
    });
  });

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.map((entry) => ({
    url: entry.url,
    source: entry.source,
    width: entry.width,
    height: entry.height,
  }));
}

/* --------------------------------- entry ----------------------------------- */

/** Return image candidates in priority order (deduplicated by resolved URL). */
export function extractRecipeImageCandidates(html: string, pageUrl: string): RecipeImageCandidate[] {
  const $ = cheerio.load(html);
  const ordered = [
    ...collectJsonLdCandidates(findJsonLdRecipeNodes($), pageUrl),
    ...collectMetaCandidates($, pageUrl),
    ...collectImgCandidates($, pageUrl),
  ];

  const seen = new Set<string>();
  const unique: RecipeImageCandidate[] = [];
  for (const candidate of ordered) {
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    unique.push(candidate);
  }
  return unique;
}

/** Convenience wrapper returning just the resolved candidate URLs, in order. */
export function extractRecipeImageUrls(html: string, pageUrl: string): string[] {
  return extractRecipeImageCandidates(html, pageUrl).map((candidate) => candidate.url);
}
