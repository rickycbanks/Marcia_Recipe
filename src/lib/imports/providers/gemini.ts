/**
 * Gemini OCR + structured extraction provider.
 *
 * Pass 1: selected Gemini vision model — image + structured-transcription
 *   instruction → OCR markdown. The instruction asks for a structured
 *   Markdown re-write (not verbatim transcription): Google's recitation
 *   filter blocks near-verbatim reproduction of copyrighted cookbook text,
 *   while a structured transformation passes. It also asks the model to
 *   mentally rotate sideways/upside-down pages and to write fractions in
 *   ASCII (1/2), which downstream parsing expects.
 * Pass 2: same model — pass-1 text → structured recipe JSON (strict schema).
 *
 * If pass 1 is recitation-blocked (finishReason RECITATION, empty output),
 * the pipeline falls back to a single direct image(s) → JSON extraction call,
 * which is itself a structured transformation and passes the filter.
 *
 * Uses the official Google Generative Language REST API. No SDK dependency.
 * The API key and model are loaded from the encrypted private config — never
 * from env.
 */

import { badRequest, upstreamFetch } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { getGeminiSecrets, type GeminiSecrets } from "@/lib/config/ocrPrivate";
import { OCR_LIMITS } from "@/lib/validation/constants";
import {
  EXTRACTION_USER_PROMPT_PREFIX,
  SYSTEM_PROMPT,
  geminiExtractionSchema,
  type ExtractionResult,
} from "./structuredRecipe";
import { normalizeLatexFractions, parseRecipeText } from "@/lib/imports/ocr";
import { validateOcrPageImages, type OcrPageImage } from "./pageImage";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

const PASS1_INSTRUCTION = [
  "Transcribe the recipe in this photo into structured Markdown.",
  "First determine the text orientation: if the page is sideways or upside down, mentally rotate it so the text reads left-to-right, and transcribe as if it were upright. Do not mention the rotation in your output.",
  "",
  "Re-type the recipe as clean Markdown:",
  "- The recipe title as a # heading.",
  "- The yield and time line(s) exactly as written (for example: Makes 5 biscuits | Prep Time: 15 minutes | Cook Time: 29 minutes | Total Time: 44 minutes).",
  "- Each ingredient on its own bullet line, keeping the exact quantity, unit, and wording. Write fractions in ASCII form (1/2, 1/3, 1 1/2).",
  "- Each instruction step or paragraph as its own numbered line. Keep handwritten additions inside the step they annotate.",
  "- Tips, serving suggestions, storage, and any other notes as their own labelled lines, copied faithfully.",
  "",
  "Keep every word of the recipe content; only the formatting changes. Do not summarize, skip, or invent anything. Exclude page numbers, photos, icons, and fragments of neighboring recipes. Output only the Markdown — no commentary.",
].join("\n");

/** Pass-1 was blocked by Google's recitation filter (or returned no text with a non-STOP finish). */
export class GeminiRecitationError extends Error {
  readonly finishReason: string | null;
  constructor(finishReason: string | null) {
    super(`Gemini pass-1 blocked (finishReason: ${finishReason ?? "none"})`);
    this.name = "GeminiRecitationError";
    this.finishReason = finishReason;
  }
}

/* -------------------------------- types ---------------------------------- */

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiGenerateRequest {
  contents: GeminiContent[];
  systemInstruction?: { parts: GeminiPart[] };
  generationConfig: {
    temperature: number;
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
  };
}

interface GeminiCandidate {
  content?: { parts?: { text?: string }[] };
  finishReason?: string;
}

interface GeminiGenerateResponse {
  candidates?: GeminiCandidate[];
  promptFeedback?: { blockReason?: string };
}

export interface GeminiResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

/* ------------------------------ shared fetch ------------------------------ */

async function generateContent(
  body: GeminiGenerateRequest,
  apiKey: string,
  model: string,
  fetchImpl: typeof fetch,
  timeoutMs = OCR_LIMITS.passTimeoutMs,
): Promise<GeminiGenerateResponse> {
  let response: GeminiResponseLike;
  try {
    response = await fetchImpl(
      `${GEMINI_BASE_URL}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      },
    ) as unknown as GeminiResponseLike;
  } catch (err) {
    throw upstreamFetch("Gemini request failed", {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  if (!response.ok) {
    throw upstreamFetch("Gemini request failed", { status: response.status });
  }
  const data = (await response.json().catch(() => null)) as GeminiGenerateResponse | null;
  if (!data) throw upstreamFetch("Gemini returned an unreadable response");
  return data;
}

function candidateText(data: GeminiGenerateResponse): { text: string; finishReason: string | null } {
  const candidate = data.candidates?.[0];
  const text = (candidate?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
  return { text, finishReason: candidate?.finishReason ?? null };
}

/* --------------------------------- pass 1 --------------------------------- */

async function passOne(
  imageBuffer: Buffer,
  mimeType: string,
  secrets: GeminiSecrets,
  fetchImpl: typeof fetch,
): Promise<string> {
  const body: GeminiGenerateRequest = {
    contents: [
      {
        role: "user",
        parts: [
          { text: PASS1_INSTRUCTION },
          { inlineData: { mimeType, data: imageBuffer.toString("base64") } },
        ],
      },
    ],
    generationConfig: { temperature: 0 },
  };

  const data = await generateContent(body, secrets.apiKey, secrets.model, fetchImpl);
  const { text, finishReason } = candidateText(data);
  if (!text) {
    // Recitation/safety blocks arrive with a non-STOP finishReason and no text.
    if (finishReason && finishReason !== "STOP") throw new GeminiRecitationError(finishReason);
    throw upstreamFetch("Gemini OCR returned no text");
  }
  return text;
}

/* --------------------------- direct image(s) → JSON ------------------------ */

/**
 * Fallback used when pass 1 is recitation-blocked: send the page image(s)
 * directly to the model with the strict extraction schema. The JSON output is
 * a structured transformation, so it passes the recitation filter that blocks
 * verbatim transcription. All pages are sent in one call.
 */
async function passDirectToStructuredJson(
  images: readonly OcrPageImage[],
  secrets: GeminiSecrets,
  fetchImpl: typeof fetch,
): Promise<string> {
  const parts: GeminiPart[] = [
    {
      text:
        "Read the recipe page(s) in the image(s) below. Mentally rotate any sideways or upside-down page first. " +
        "Extract exactly one recipe into the JSON schema: keep every ingredient with quantity, unit, name, and note; " +
        "keep every instruction step intact; put tips, serving suggestions, storage, and handwritten notes in notes. " +
        "Write fractions in ASCII form (1/2). Do not invent or summarize. Return only the JSON object.",
    },
    ...images.map((image) => ({
      inlineData: { mimeType: image.mimeType, data: image.buffer.toString("base64") },
    })),
  ];
  const body: GeminiGenerateRequest = {
    contents: [{ role: "user", parts }],
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: geminiExtractionSchema(),
    },
  };
  const data = await generateContent(body, secrets.apiKey, secrets.model, fetchImpl);
  const { text, finishReason } = candidateText(data);
  if (!text) {
    if (finishReason && finishReason !== "STOP") throw new GeminiRecitationError(finishReason);
    throw upstreamFetch("Gemini direct extraction returned no text");
  }
  return text;
}

/* --------------------------------- pass 2 --------------------------------- */

async function passTwo(
  ocrText: string,
  secrets: GeminiSecrets,
  fetchImpl: typeof fetch,
): Promise<string> {
  const userContent = `${EXTRACTION_USER_PROMPT_PREFIX}${normalizeLatexFractions(ocrText)}`;

  const body: GeminiGenerateRequest = {
    contents: [{ role: "user", parts: [{ text: userContent }] }],
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: geminiExtractionSchema(),
    },
  };

  const data = await generateContent(body, secrets.apiKey, secrets.model, fetchImpl);
  const { text, finishReason } = candidateText(data);
  if (!text) {
    if (finishReason && finishReason !== "STOP") throw new GeminiRecitationError(finishReason);
    throw upstreamFetch("Gemini extraction returned no text");
  }
  return text;
}

/* ----------------------- shared pass 2 + fallback ------------------------- */

/**
 * Pass 2 on OCR text: structured JSON via the chat model, with the heuristic
 * parser as fallback when pass 2 or its validation fails.
 */
async function extractFromOcrText(
  ocrText: string,
  secrets: GeminiSecrets,
  fetchImpl: typeof fetch,
): Promise<ExtractionResult> {
  // Pass 2: OCR text → structured recipe JSON
  let rawJson: string;
  try {
    rawJson = await passTwo(ocrText, secrets, fetchImpl);
    logger.info("Gemini pass-2 extraction completed");
  } catch (err) {
    // A recitation block on pass 2 is rethrown so the caller can fall back to
    // direct image(s) → JSON extraction (which passes the filter). Any other
    // pass-2 failure falls back to the heuristic parser on the pass-1 text.
    if (err instanceof GeminiRecitationError) throw err;
    logger.warn("Gemini pass-2 failed; using heuristic fallback");
    const draft = parseRecipeText(ocrText);
    return { draft, status: "heuristic-fallback" };
  }

  // Parse and validate the structured JSON
  const { tryStructuredExtraction } = await import("./structuredRecipe");
  const draft = tryStructuredExtraction(rawJson);
  if (draft) {
    return { draft, status: "ai-normalized" };
  }

  // Validation failed: fall back to the heuristic parser
  logger.warn("Gemini structured extraction validation failed; using heuristic fallback");
  const fallbackDraft = parseRecipeText(ocrText);
  return { draft: fallbackDraft, status: "heuristic-fallback" };
}

/* -------------------------------- exported -------------------------------- */

/**
 * Two-pass Gemini pipeline: pass 1 (image → OCR text) → pass 2 (text → structured JSON).
 * If pass 1 is recitation-blocked, falls back to direct image(s) → JSON extraction.
 * If pass 2 fails, falls back to the heuristic parser on the pass-1 text.
 * Never exposes provider response bodies in errors.
 */
export async function recognizeAndExtractWithGemini(
  imageBuffer: Buffer,
  mimeType: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ExtractionResult> {
  const allowed = OCR_LIMITS.allowedMimeTypes as readonly string[];
  if (!allowed.includes(mimeType)) {
    throw badRequest(`Unsupported image type: ${mimeType}`);
  }
  if (imageBuffer.byteLength > OCR_LIMITS.maxImageBytes) {
    throw badRequest("Image exceeds the OCR size limit");
  }
  return recognizeAndExtractWithGeminiPages([{ buffer: imageBuffer, mimeType }], fetchImpl);
}

/**
 * Multi-page two-pass Gemini pipeline. Pass 1 runs once per page, in the
 * given order; the page texts are concatenated and parsed together by a
 * single pass-2 call, so a recipe spanning several book pages arrives as
 * one draft. A page that fails OCR aborts the request naming the page
 * number. If either pass is recitation-blocked, all pages are instead sent
 * directly to the extraction schema in one call. If pass 2 fails for any
 * other reason, the heuristic parser runs on the pass-1 text. Never exposes
 * provider response bodies in errors.
 */
export async function recognizeAndExtractWithGeminiPages(
  images: readonly OcrPageImage[],
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ExtractionResult> {
  const secrets = await getGeminiSecrets();
  if (!secrets) {
    throw badRequest(
      "Gemini OCR is not configured. Ask the site owner to add a Gemini API key in Admin Settings.",
    );
  }
  validateOcrPageImages(images);

  // Recitation-blocked passes fall back to one direct image(s) → JSON call.
  const directFallback = async (finishReason: string | null): Promise<ExtractionResult> => {
    logger.warn("Gemini recitation-blocked; falling back to direct image extraction", { finishReason });
    const { tryStructuredExtraction } = await import("./structuredRecipe");
    let rawJson: string;
    try {
      rawJson = await passDirectToStructuredJson(images, secrets, fetchImpl);
    } catch (directErr) {
      throw upstreamFetch("Gemini could not extract a recipe from the image(s)", {
        cause: directErr instanceof Error ? directErr.message : String(directErr),
      });
    }
    const draft = tryStructuredExtraction(rawJson);
    if (draft) return { draft, status: "ai-normalized" };
    logger.warn("Gemini direct extraction validation failed");
    throw upstreamFetch("Gemini could not extract a recipe from the image(s)");
  };

  let ocrText: string;
  try {
    const pageTexts: string[] = [];
    for (const [index, image] of images.entries()) {
      try {
        pageTexts.push(await passOne(image.buffer, image.mimeType, secrets, fetchImpl));
      } catch (err) {
        if (err instanceof GeminiRecitationError) throw err;
        throw upstreamFetch(`Gemini OCR failed on page ${index + 1}`, {
          cause: err instanceof Error ? err.message : String(err),
        });
      }
      logger.info("Gemini pass-1 OCR completed", { page: index + 1, bytes: image.buffer.byteLength });
    }
    ocrText = pageTexts.join("\n\n");
  } catch (err) {
    if (err instanceof GeminiRecitationError) return directFallback(err.finishReason);
    throw err;
  }

  try {
    return await extractFromOcrText(ocrText, secrets, fetchImpl);
  } catch (err) {
    if (err instanceof GeminiRecitationError) return directFallback(err.finishReason);
    throw err;
  }
}
