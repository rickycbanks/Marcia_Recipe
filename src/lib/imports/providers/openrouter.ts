/**
 * OpenRouter OCR + structured extraction provider.
 *
 * OpenRouter exposes an OpenAI-compatible Chat Completions API:
 *   POST https://openrouter.ai/api/v1/chat/completions
 *
 * Pass 1: admin-selected vision-capable model — image + structured-Markdown
 *         instruction → OCR markdown.
 * Pass 2: same model — pass-1 text → structured recipe JSON (strict schema,
 *         with a no-response_format retry for models that reject it).
 *
 * The API key and model are loaded from the encrypted private config — never
 * from env. No key, model value, image bytes, or raw response body is logged.
 */

import { fetch as undiciFetch } from "undici";
import { badRequest } from "@/lib/errors";
import { getOpenRouterSecrets } from "@/lib/config/ocrPrivate";
import { OCR_LIMITS } from "@/lib/validation/constants";
import type { ExtractionResult } from "./structuredRecipe";
import type { OcrPageImage } from "./pageImage";
import { recognizeAndExtractWithOpenAiCompatiblePages } from "./openaiCompatible";

export const OPENROUTER_API_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Two-pass OpenRouter pipeline over one or more page images.
 * Never exposes provider response bodies or the API key in errors.
 */
export async function recognizeAndExtractWithOpenRouterPages(
  images: readonly OcrPageImage[],
  fetchImpl: typeof fetch = undiciFetch as unknown as typeof fetch,
): Promise<ExtractionResult> {
  const secrets = await getOpenRouterSecrets();
  if (!secrets) {
    throw badRequest(
      "OpenRouter OCR is not configured. Ask the site owner to add an OpenRouter API key in Admin Settings.",
    );
  }
  return recognizeAndExtractWithOpenAiCompatiblePages(images, {
    providerName: "OpenRouter",
    baseUrl: OPENROUTER_API_BASE_URL,
    apiKey: secrets.apiKey,
    model: secrets.model,
    fetchImpl,
    extraHeaders: { "X-Title": "Marcia Recipe" },
  });
}

/** Single-image convenience wrapper for the two-pass OpenRouter pipeline. */
export async function recognizeAndExtractWithOpenRouter(
  imageBuffer: Buffer,
  mimeType: string,
  fetchImpl: typeof fetch = undiciFetch as unknown as typeof fetch,
): Promise<ExtractionResult> {
  const allowed = OCR_LIMITS.allowedMimeTypes as readonly string[];
  if (!allowed.includes(mimeType)) {
    throw badRequest(`Unsupported image type: ${mimeType}`);
  }
  if (imageBuffer.byteLength > OCR_LIMITS.maxImageBytes) {
    throw badRequest("Image exceeds the OCR size limit");
  }
  return recognizeAndExtractWithOpenRouterPages([{ buffer: imageBuffer, mimeType }], fetchImpl);
}
