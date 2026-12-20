/**
 * Custom OpenAI-compatible OCR provider.
 *
 * Lets the owner point Marcia Recipe at a local AI server (Ollama, LM Studio)
 * or any unlisted OpenAI-compatible service:
 *   POST <owner base URL>/chat/completions
 *
 * Same two-pass pipeline as OpenRouter/Mistral: pass 1 transcribes each page
 * to structured Markdown, pass 2 extracts structured recipe JSON.
 *
 * SECURITY EXCEPTION — plain fetch, not ssrfSafeFetch:
 * Local AI servers live on loopback/private-network addresses that
 * `ssrfSafeFetch` deliberately blocks for URL imports. The custom endpoint is
 * owner-configured and only reachable by owner-triggered OCR requests, so this
 * provider uses plain fetch with a timeout and response-size cap instead. Do
 * not reuse this path for untrusted URLs. See docs/OCR-SETUP.md.
 *
 * The base URL, optional API key, and model are loaded from the encrypted
 * private config. The API key may be null for local servers. Neither secrets
 * nor raw provider responses are ever logged.
 */

import { fetch as undiciFetch } from "undici";
import { badRequest } from "@/lib/errors";
import { getCustomSecrets } from "@/lib/config/ocrPrivate";
import { normalizeCustomBaseUrl } from "@/lib/config/ocrCustomEndpoint";
import { OCR_LIMITS } from "@/lib/validation/constants";
import type { ExtractionResult } from "./structuredRecipe";
import type { OcrPageImage } from "./pageImage";
import { recognizeAndExtractWithOpenAiCompatiblePages } from "./openaiCompatible";

/**
 * Two-pass custom endpoint pipeline over one or more page images.
 * Never exposes provider response bodies, base URL, or API key in errors.
 */
export async function recognizeAndExtractWithCustomPages(
  images: readonly OcrPageImage[],
  fetchImpl: typeof fetch = undiciFetch as unknown as typeof fetch,
): Promise<ExtractionResult> {
  const secrets = await getCustomSecrets();
  if (!secrets) {
    throw badRequest(
      "Custom OCR endpoint is not configured. Ask the site owner to set the endpoint base URL and model in Admin Settings.",
    );
  }
  // Defense in depth: re-validate the stored base URL before every request.
  const baseUrl = normalizeCustomBaseUrl(secrets.baseUrl);
  return recognizeAndExtractWithOpenAiCompatiblePages(images, {
    providerName: "Custom OCR endpoint",
    baseUrl,
    apiKey: secrets.apiKey,
    model: secrets.model,
    fetchImpl,
  });
}

/** Single-image convenience wrapper for the two-pass custom pipeline. */
export async function recognizeAndExtractWithCustom(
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
  return recognizeAndExtractWithCustomPages([{ buffer: imageBuffer, mimeType }], fetchImpl);
}
