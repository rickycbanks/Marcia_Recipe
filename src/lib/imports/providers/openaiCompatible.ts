/**
 * Shared OpenAI-compatible Chat Completions two-pass pipeline.
 *
 * Used by the OpenRouter provider (fixed https://openrouter.ai/api/v1 base)
 * and the custom endpoint provider (owner-configured base URL, e.g. Ollama
 * http://localhost:11434/v1 or LM Studio http://localhost:1234/v1).
 *
 * Pass 1: vision-capable model transcribes each page image to structured
 *         Markdown via an `image_url` data-URI content part.
 * Pass 2: the same model extracts structured recipe JSON from the joined
 *         page text using the shared extraction prompt and JSON schema.
 *
 * Request bodies use standard Chat Completions fields. If an endpoint rejects
 * the strict `response_format` JSON schema (many local servers do), pass 2 is
 * retried once without `response_format` — the shared system prompt already
 * instructs the model to return only JSON.
 *
 * Security: this module never logs API keys, base URLs, image bytes, or raw
 * provider response bodies. Response bodies are size-limited and every request
 * carries an AbortSignal timeout.
 */

import { AppError, upstreamFetch } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { OCR_LIMITS } from "@/lib/validation/constants";
import {
  EXTRACTION_USER_PROMPT_PREFIX,
  OCR_PAGE_TO_MARKDOWN_PROMPT,
  SYSTEM_PROMPT,
  mistralExtractionSchema,
  type ExtractionResult,
} from "./structuredRecipe";
import { normalizeLatexFractions, parseRecipeText } from "@/lib/imports/ocr";
import { validateOcrPageImages, type OcrPageImage } from "./pageImage";

export interface OpenAiCompatibleProviderConfig {
  /** Human-readable provider label used in logs and error messages. */
  providerName: string;
  /** Normalized base URL, without a trailing slash. */
  baseUrl: string;
  /** API key, or null/undefined for keyless local servers. */
  apiKey?: string | null;
  model: string;
  fetchImpl: typeof fetch;
  extraHeaders?: Record<string, string>;
}

interface ChatCompletionResponse {
  choices?: { message?: { content?: unknown } }[];
}

interface ResponseBodyLike {
  done: boolean;
  value?: Uint8Array;
}

interface ResponseReaderLike {
  read(): Promise<ResponseBodyLike>;
  cancel?(): Promise<void>;
}

export interface CompletionResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: { getReader(): ResponseReaderLike } | null;
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
}

/** Read a response body as text, enforcing the shared OCR response size cap. */
export async function readResponseTextWithLimit(
  response: CompletionResponseLike,
  providerName: string,
  maxBytes = OCR_LIMITS.maxResponseBytes,
): Promise<string> {
  const declared = Number(response.headers?.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw upstreamFetch(`${providerName} response exceeds the size limit`);
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel?.().catch(() => undefined);
        throw upstreamFetch(`${providerName} response exceeds the size limit`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
  }

  const text = response.text ? await response.text() : "";
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw upstreamFetch(`${providerName} response exceeds the size limit`);
  }
  return text;
}

function completionMessageText(data: ChatCompletionResponse | null): string {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) {
          const text = (part as { text?: unknown }).text;
          return typeof text === "string" ? text : "";
        }
        return "";
      })
      .join("")
      .trim();
  }
  return "";
}

async function postCompletion(
  config: OpenAiCompatibleProviderConfig,
  body: Record<string, unknown>,
): Promise<ChatCompletionResponse> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...config.extraHeaders,
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  let response: CompletionResponseLike;
  try {
    response = (await config.fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(OCR_LIMITS.passTimeoutMs),
    })) as unknown as CompletionResponseLike;
  } catch (err) {
    throw upstreamFetch(`${config.providerName} request failed`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }

  if (!response.ok) {
    throw upstreamFetch(`${config.providerName} request failed`, { status: response.status });
  }

  const text = await readResponseTextWithLimit(response, config.providerName);
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object") {
    throw upstreamFetch(`${config.providerName} returned an unreadable response`);
  }
  return parsed as ChatCompletionResponse;
}

function isRejectedStructuredFormat(err: unknown): boolean {
  if (!(err instanceof AppError) || err.code !== "UPSTREAM_FETCH") return false;
  const detail = err.detail as { status?: unknown } | undefined;
  const status = detail?.status;
  return status === 400 || status === 404 || status === 422 || status === 501;
}

/* --------------------------------- pass 1 --------------------------------- */

async function passOne(
  imageBuffer: Buffer,
  mimeType: string,
  config: OpenAiCompatibleProviderConfig,
): Promise<string> {
  const dataUri = `data:${mimeType};base64,${imageBuffer.toString("base64")}`;
  const data = await postCompletion(config, {
    model: config.model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: OCR_PAGE_TO_MARKDOWN_PROMPT },
          { type: "image_url", image_url: { url: dataUri } },
        ],
      },
    ],
    temperature: 0,
  });
  const text = completionMessageText(data);
  if (!text) throw upstreamFetch(`${config.providerName} OCR returned no text`);
  return text;
}

/* --------------------------------- pass 2 --------------------------------- */

async function passTwo(
  ocrText: string,
  config: OpenAiCompatibleProviderConfig,
): Promise<string> {
  const userContent = `${EXTRACTION_USER_PROMPT_PREFIX}${normalizeLatexFractions(ocrText)}`;
  const baseBody: Record<string, unknown> = {
    model: config.model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userContent },
    ],
    temperature: 0,
  };

  let data: ChatCompletionResponse;
  try {
    data = await postCompletion(config, {
      ...baseBody,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "recipe_extraction",
          schema: mistralExtractionSchema(),
          strict: true,
        },
      },
    });
  } catch (err) {
    if (!isRejectedStructuredFormat(err)) throw err;
    logger.warn(`${config.providerName} rejected strict JSON schema; retrying without response_format`);
    data = await postCompletion(config, baseBody);
  }

  const text = completionMessageText(data);
  if (!text) throw upstreamFetch(`${config.providerName} extraction returned no text`);
  return text;
}

/* ----------------------- shared pass 2 + fallback ------------------------- */

async function extractFromOcrText(
  ocrText: string,
  config: OpenAiCompatibleProviderConfig,
): Promise<ExtractionResult> {
  let rawJson: string;
  try {
    rawJson = await passTwo(ocrText, config);
    logger.info(`${config.providerName} pass-2 extraction completed`);
  } catch {
    logger.warn(`${config.providerName} pass-2 failed; using heuristic fallback`);
    const draft = parseRecipeText(ocrText);
    return { draft, status: "heuristic-fallback" };
  }

  const { tryStructuredExtraction } = await import("./structuredRecipe");
  const draft = tryStructuredExtraction(rawJson);
  if (draft) {
    return { draft, status: "ai-normalized" };
  }

  logger.warn(`${config.providerName} structured extraction validation failed; using heuristic fallback`);
  const fallbackDraft = parseRecipeText(ocrText);
  return { draft: fallbackDraft, status: "heuristic-fallback" };
}

/* -------------------------------- exported -------------------------------- */

/**
 * Multi-page two-pass pipeline over an OpenAI-compatible Chat Completions
 * endpoint. Pass 1 runs once per page in the given order; page texts are
 * concatenated and extracted once by pass 2. Never logs secrets or raw
 * provider responses.
 */
export async function recognizeAndExtractWithOpenAiCompatiblePages(
  images: readonly OcrPageImage[],
  config: OpenAiCompatibleProviderConfig,
): Promise<ExtractionResult> {
  validateOcrPageImages(images);

  const pageTexts: string[] = [];
  for (const [index, image] of images.entries()) {
    try {
      pageTexts.push(await passOne(image.buffer, image.mimeType, config));
    } catch (err) {
      throw upstreamFetch(`${config.providerName} OCR failed on page ${index + 1}`, {
        cause: err instanceof Error ? err.message : String(err),
      });
    }
    logger.info(`${config.providerName} pass-1 OCR completed`, {
      page: index + 1,
      bytes: image.buffer.byteLength,
    });
  }

  const ocrText = pageTexts.join("\n\n");
  return extractFromOcrText(ocrText, config);
}
