/**
 * Encrypted private OCR configuration.
 *
 * Stored at `DATA_ROOT/config/ocr.private.json` — the on-disk file is an
 * encrypted envelope; plaintext is never written. The file is not part of
 * `site.json` and is never exposed via public settings or APIs.
 *
 * Supported providers: tesseract (browser-local), mistral, gemini,
 * openrouter, custom (owner-configured OpenAI-compatible endpoint).
 * Legacy providers (veryfi, googleDocumentAi) are read compatibly and
 * resolved to tesseract until an owner saves a new selection.
 *
 * Without PRIVATE_CONFIG_KEYRING the module reports tesseract as the effective
 * provider. When no private config exists and MISTRAL_API_KEY env is set the
 * effective provider is Mistral (legacy compat). Once a private config file
 * exists it controls selection.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getEnv } from "@/lib/env";
import { AppError, badRequest } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { getDataRoot } from "@/lib/storage/dataRoot";
import { decrypt, encrypt, isKeyringAvailable } from "./ocrCrypto";
import { normalizeCustomBaseUrl } from "./ocrCustomEndpoint";

/* -------------------------------- schemas -------------------------------- */

export const OCR_PROVIDERS = ["tesseract", "mistral", "gemini", "openrouter", "custom"] as const;
export type OcrProvider = (typeof OCR_PROVIDERS)[number];

/**
 * Selectable pass-2 (AI normalization / structured extraction) chat models
 * on the Mistral API. Verified against docs.mistral.ai:
 *  - mistral-small-latest — current default
 *  - mistral-large-4     — Mistral Large 4 (multimodal, strict JSON schema)
 *  - zai-glm-5-3-flash   — Z.ai GLM 5.3 Flash hosted by Mistral
 */
export const MISTRAL_EXTRACTION_MODELS = [
  "mistral-small-latest",
  "mistral-large-4",
  "zai-glm-5-3-flash",
] as const;
export type MistralExtractionModel = (typeof MISTRAL_EXTRACTION_MODELS)[number];
export const DEFAULT_MISTRAL_EXTRACTION_MODEL: MistralExtractionModel = "mistral-small-latest";

/**
 * Selectable Gemini models (used for both pass-1 OCR and pass-2 extraction).
 * gemini-3-flash-preview is the default: unlike the *-lite variants it does not
 * trip Google's recitation filter on longer cookbook pages when the pass-1
 * prompt asks for structured Markdown instead of verbatim transcription.
 */
export const GEMINI_MODELS = [
  "gemini-3-flash-preview",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
] as const;
export type GeminiModel = (typeof GEMINI_MODELS)[number];
export const DEFAULT_GEMINI_MODEL: GeminiModel = "gemini-3-flash-preview";

/**
 * Default OpenRouter model for both OCR passes. Any vision-capable OpenRouter
 * model id can be configured in Admin Settings.
 */
export const DEFAULT_OPENROUTER_MODEL = "google/gemini-2.5-flash";

/** Conservative model-id syntax shared by OpenRouter and custom endpoints. */
const MODEL_NAME_RE = /^[A-Za-z0-9._:/@+-]+$/;

/** Canonical config shape — what is written on save. */
const canonicalConfigSchema = z.object({
  activeProvider: z.enum(OCR_PROVIDERS),
  mistral: z
    .object({
      apiKey: z.string().min(1),
      extractionModel: z.enum(MISTRAL_EXTRACTION_MODELS).optional(),
    })
    .optional(),
  gemini: z
    .object({
      apiKey: z.string().min(1),
      model: z.enum(GEMINI_MODELS).optional(),
    })
    .optional(),
  openrouter: z
    .object({
      apiKey: z.string().min(1),
      model: z.string().min(1).optional(),
    })
    .optional(),
  custom: z
    .object({
      baseUrl: z.string().min(1),
      // Optional: local OpenAI-compatible servers often need no key.
      apiKey: z.string().min(1).optional(),
      model: z.string().min(1),
    })
    .optional(),
});

export type PrivateOcrConfig = z.infer<typeof canonicalConfigSchema>;

/**
 * Lenient read schema — accepts any activeProvider string and any provider
 * sub-objects so legacy configs (veryfi, googleDocumentAi) do not crash
 * deployment. The provider is resolved after parsing.
 */
const legacyReadSchema = z.object({
  activeProvider: z.string(),
  mistral: z
    .object({
      apiKey: z.string().min(1),
      extractionModel: z.string().optional(),
    })
    .optional(),
  gemini: z
    .object({ apiKey: z.string().min(1), model: z.string().optional() })
    .optional(),
  openrouter: z
    .object({ apiKey: z.string().min(1), model: z.string().optional() })
    .optional(),
  custom: z
    .object({
      baseUrl: z.string().min(1),
      apiKey: z.string().optional(),
      model: z.string().optional(),
    })
    .optional(),
  // Legacy fields — parsed but not carried forward on save
  googleDocumentAi: z.any().optional(),
  veryfi: z.any().optional(),
});

/** Sanitized shape returned by the GET API — no secrets. */
export interface SanitizedOcrConfig {
  activeProvider: OcrProvider;
  configured: Record<OcrProvider, boolean>;
  keyringAvailable: boolean;
  mistralExtractionModel: MistralExtractionModel;
  geminiModel: GeminiModel;
}

/* -------------------------------- paths ---------------------------------- */

function privateConfigPath(): string {
  return `${getDataRoot()}/config/ocr.private.json`;
}

/* -------------------------- provider resolution -------------------------- */

/** Resolve a raw provider string to a canonical OcrProvider. */
function resolveProvider(raw: string): OcrProvider {
  if ((OCR_PROVIDERS as readonly string[]).includes(raw)) return raw as OcrProvider;
  // Legacy providers (veryfi, googleDocumentAi) resolve to tesseract
  logger.info("Legacy OCR provider resolved to tesseract", { legacyProvider: raw });
  return "tesseract";
}

/**
 * Resolve a stored (possibly absent or retired) extraction model to a
 * selectable one. Unknown values fall back to the default rather than
 * breaking OCR imports.
 */
function resolveExtractionModel(raw: string | undefined | null): MistralExtractionModel {
  if (raw && (MISTRAL_EXTRACTION_MODELS as readonly string[]).includes(raw)) return raw as MistralExtractionModel;
  if (raw) logger.warn("Unknown Mistral extraction model resolved to default", { model: raw });
  return DEFAULT_MISTRAL_EXTRACTION_MODEL;
}

/**
 * Resolve a stored (possibly absent) Gemini model to a selectable one.
 * Unknown values fall back to the default rather than breaking OCR imports.
 */
function resolveGeminiModel(raw: string | undefined | null): GeminiModel {
  if (raw && (GEMINI_MODELS as readonly string[]).includes(raw)) return raw as GeminiModel;
  if (raw) logger.warn("Unknown Gemini model resolved to default", { model: raw });
  return DEFAULT_GEMINI_MODEL;
}

/** Validate a newly submitted model name; blank falls back to `fallback`. */
function normalizeModelName(raw: string | undefined | null, fallback: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  if (trimmed.length > 200 || !MODEL_NAME_RE.test(trimmed)) {
    throw badRequest(
      "Model name contains unsupported characters. Use a model id such as google/gemini-2.5-flash or qwen2.5vl:7b.",
    );
  }
  return trimmed;
}

/** Leniently resolve a stored OpenRouter model; unknown/missing → default. */
function resolveOpenRouterModel(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_OPENROUTER_MODEL;
  if (trimmed.length > 200 || !MODEL_NAME_RE.test(trimmed)) {
    logger.warn("Invalid stored OpenRouter model resolved to default");
    return DEFAULT_OPENROUTER_MODEL;
  }
  return trimmed;
}

/** Leniently resolve a stored custom model; invalid/missing → empty string. */
function resolveCustomModel(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed.length > 200 || !MODEL_NAME_RE.test(trimmed)) return "";
  return trimmed;
}

/* -------------------------------- read ----------------------------------- */

async function readEncryptedFile(): Promise<PrivateOcrConfig | null> {
  let raw: string;
  try {
    raw = await readFile(privateConfigPath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  if (!isKeyringAvailable()) {
    // File exists but no keyring — return null so callers can present an
    // actionable error rather than silently losing the config.
    return null;
  }

  let plaintext: string;
  try {
    plaintext = decrypt(raw);
  } catch (err) {
    throw new Error(`OCR config file could not be decrypted: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new Error("OCR config file is malformed (not valid JSON after decryption)");
  }

  // Try canonical schema first
  const canonical = canonicalConfigSchema.safeParse(parsed);
  if (canonical.success) return canonical.data;

  // Fall back to lenient read for legacy configs
  const legacy = legacyReadSchema.safeParse(parsed);
  if (legacy.success) {
    return {
      activeProvider: resolveProvider(legacy.data.activeProvider),
      mistral: legacy.data.mistral
        ? {
            apiKey: legacy.data.mistral.apiKey,
            extractionModel: resolveExtractionModel(legacy.data.mistral.extractionModel),
          }
        : undefined,
      gemini: legacy.data.gemini
        ? {
            apiKey: legacy.data.gemini.apiKey,
            model: resolveGeminiModel(legacy.data.gemini.model),
          }
        : undefined,
      openrouter: legacy.data.openrouter
        ? {
            apiKey: legacy.data.openrouter.apiKey,
            model: resolveOpenRouterModel(legacy.data.openrouter.model),
          }
        : undefined,
      custom:
        legacy.data.custom && resolveCustomModel(legacy.data.custom.model)
          ? {
              baseUrl: legacy.data.custom.baseUrl,
              ...(legacy.data.custom.apiKey ? { apiKey: legacy.data.custom.apiKey } : {}),
              model: resolveCustomModel(legacy.data.custom.model),
            }
          : undefined,
    };
  }

  const issue = (canonical.success ? null : canonical.error.issues[0]) ??
    (legacy.success ? null : legacy.error.issues[0]);
  throw new Error(`OCR config schema error: ${issue?.path.join(".") ?? "document"} ${issue?.message ?? "invalid"}`);
}

/* -------------------------------- write ---------------------------------- */

async function writeEncryptedFile(config: PrivateOcrConfig): Promise<void> {
  if (!isKeyringAvailable()) {
    throw new AppError(
      "BAD_REQUEST",
      "PRIVATE_CONFIG_KEYRING is not configured. Cloud OCR credentials cannot be saved without an encryption key. " +
        "Set PRIVATE_CONFIG_KEYRING to a comma-separated list of keyId:base64url(32-byte-key) pairs.",
    );
  }

  const plaintext = JSON.stringify(config, null, 2);
  const envelope = encrypt(plaintext);

  await mkdir(dirname(privateConfigPath()), { recursive: true });
  const tmpPath = `${privateConfigPath()}.tmp-${randomUUID()}`;
  await writeFile(tmpPath, envelope, "utf8");
  await rename(tmpPath, privateConfigPath());
}

/* -------------------------------- public API ----------------------------- */

/**
 * Get the effective OCR provider. Without a private config file:
 *  - If MISTRAL_API_KEY env is set → "mistral" (legacy compat)
 *  - Otherwise → "tesseract"
 * Once a private config file exists it controls selection.
 */
export async function getEffectiveOcrProvider(): Promise<OcrProvider> {
  const config = await readEncryptedFile();
  if (config) return config.activeProvider;

  // Legacy compat: env MISTRAL_API_KEY without private config
  if (getEnv().MISTRAL_API_KEY) return "mistral";
  return "tesseract";
}

/** Read raw config — internal use. Returns null when absent. */
export async function getPrivateOcrConfig(): Promise<PrivateOcrConfig | null> {
  return readEncryptedFile();
}

/** Read raw config, returning defaults when absent. */
async function getConfigOrDefaults(): Promise<PrivateOcrConfig> {
  const existing = await readEncryptedFile();
  return (
    existing ?? {
      activeProvider: "tesseract",
    }
  );
}

/**
 * Check whether a specific provider has all required secrets configured
 * (does not check the keyring, only the stored data).
 */
function isProviderConfigured(config: PrivateOcrConfig, provider: OcrProvider): boolean {
  switch (provider) {
    case "tesseract":
      return true;
    case "mistral":
      return !!config.mistral?.apiKey;
    case "gemini":
      return !!config.gemini?.apiKey;
    case "openrouter":
      return !!config.openrouter?.apiKey;
    case "custom":
      return !!config.custom?.baseUrl && !!config.custom?.model;
  }
}

/**
 * Sanitize config for the GET API: configured booleans and keyring status.
 * Never returns secrets.
 */
export async function getSanitizedOcrConfig(): Promise<SanitizedOcrConfig> {
  const config = await getConfigOrDefaults();
  const configured: Record<OcrProvider, boolean> = {
    tesseract: true,
    mistral: isProviderConfigured(config, "mistral"),
    gemini: isProviderConfigured(config, "gemini"),
    openrouter: isProviderConfigured(config, "openrouter"),
    custom: isProviderConfigured(config, "custom"),
  };

  return {
    activeProvider: config.activeProvider,
    configured,
    keyringAvailable: isKeyringAvailable(),
    mistralExtractionModel: resolveExtractionModel(config.mistral?.extractionModel),
    geminiModel: resolveGeminiModel(config.gemini?.model),
  };
}

/* -------------------------------- provider secrets (server-only) --------- */

export interface MistralSecrets {
  apiKey: string;
  extractionModel: MistralExtractionModel;
}

export interface GeminiSecrets {
  apiKey: string;
  model: GeminiModel;
}

export interface OpenRouterSecrets {
  apiKey: string;
  model: string;
}

export interface CustomSecrets {
  baseUrl: string;
  apiKey: string | null;
  model: string;
}

export async function getMistralSecrets(): Promise<MistralSecrets | null> {
  const config = await readEncryptedFile();
  if (config?.mistral?.apiKey) {
    return {
      apiKey: config.mistral.apiKey,
      extractionModel: resolveExtractionModel(config.mistral.extractionModel),
    };
  }
  // Legacy fallback
  const envKey = getEnv().MISTRAL_API_KEY;
  if (envKey) return { apiKey: envKey, extractionModel: DEFAULT_MISTRAL_EXTRACTION_MODEL };
  return null;
}

export async function getGeminiSecrets(): Promise<GeminiSecrets | null> {
  const config = await readEncryptedFile();
  if (config?.gemini?.apiKey) {
    return { apiKey: config.gemini.apiKey, model: resolveGeminiModel(config.gemini.model) };
  }
  return null;
}

export async function getOpenRouterSecrets(): Promise<OpenRouterSecrets | null> {
  const config = await readEncryptedFile();
  if (config?.openrouter?.apiKey) {
    return {
      apiKey: config.openrouter.apiKey,
      model: resolveOpenRouterModel(config.openrouter.model),
    };
  }
  return null;
}

export async function getCustomSecrets(): Promise<CustomSecrets | null> {
  const config = await readEncryptedFile();
  const custom = config?.custom;
  if (!custom) return null;
  const model = resolveCustomModel(custom.model);
  if (!custom.baseUrl || !model) return null;
  return {
    baseUrl: normalizeCustomBaseUrl(custom.baseUrl),
    apiKey: custom.apiKey ?? null,
    model,
  };
}

/* -------------------------------- save ----------------------------------- */

/**
 * Patch the private OCR config. Blank secret fields in the patch retain
 * existing values. A cloud provider is never activated unless its required
 * complete config is present. Legacy provider fields are discarded on save.
 */
export async function savePrivateOcrConfig(patch: {
  activeProvider?: OcrProvider;
  mistral?: { apiKey?: string; extractionModel?: MistralExtractionModel } | null;
  gemini?: { apiKey?: string; model?: GeminiModel } | null;
  openrouter?: { apiKey?: string; model?: string } | null;
  custom?: { baseUrl?: string; apiKey?: string; model?: string } | null;
}): Promise<void> {
  const existing = await getConfigOrDefaults();
  const merged: PrivateOcrConfig = {
    activeProvider: existing.activeProvider,
  };

  // Merge provider secrets — blank/undefined retains existing values
  if (patch.mistral !== undefined && patch.mistral !== null) {
    merged.mistral = {
      apiKey: patch.mistral.apiKey || existing.mistral?.apiKey || "",
      extractionModel:
        patch.mistral.extractionModel ??
        resolveExtractionModel(existing.mistral?.extractionModel),
    };
  } else {
    merged.mistral = existing.mistral;
  }

  if (patch.gemini !== undefined && patch.gemini !== null) {
    merged.gemini = {
      apiKey: patch.gemini.apiKey || existing.gemini?.apiKey || "",
      model: patch.gemini.model ?? resolveGeminiModel(existing.gemini?.model),
    };
  } else {
    merged.gemini = existing.gemini;
  }

  if (patch.openrouter !== undefined && patch.openrouter !== null) {
    const apiKey = patch.openrouter.apiKey || existing.openrouter?.apiKey || "";
    if (apiKey) {
      merged.openrouter = {
        apiKey,
        model: normalizeModelName(
          patch.openrouter.model ?? existing.openrouter?.model,
          resolveOpenRouterModel(existing.openrouter?.model),
        ),
      };
    } else {
      // Nothing to store yet — activation check below reports what is missing.
      merged.openrouter = existing.openrouter;
    }
  } else {
    merged.openrouter = existing.openrouter;
  }

  if (patch.custom !== undefined && patch.custom !== null) {
    const baseUrl = patch.custom.baseUrl?.trim()
      ? normalizeCustomBaseUrl(patch.custom.baseUrl)
      : existing.custom?.baseUrl ?? "";
    const model = patch.custom.model?.trim()
      ? normalizeModelName(patch.custom.model, resolveCustomModel(existing.custom?.model))
      : resolveCustomModel(existing.custom?.model);
    const apiKey =
      patch.custom.apiKey && patch.custom.apiKey.trim()
        ? patch.custom.apiKey.trim()
        : existing.custom?.apiKey;

    // Store only a complete custom endpoint so later config reads stay valid
    // (the activation check below rejects activating an incomplete one).
    if (baseUrl && model) {
      merged.custom = {
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : {}),
      };
    } else {
      merged.custom =
        existing.custom && existing.custom.baseUrl && resolveCustomModel(existing.custom.model)
          ? existing.custom
          : undefined;
    }
  } else {
    merged.custom =
      existing.custom && existing.custom.baseUrl && resolveCustomModel(existing.custom.model)
        ? existing.custom
        : undefined;
  }

  // Apply active provider change
  if (patch.activeProvider) merged.activeProvider = patch.activeProvider;

  // Safety: never silently activate a cloud provider unless its config is complete.
  // Return an actionable 4xx error so the owner knows what is missing, rather
  // than silently downgrading to Tesseract and claiming success.
  if (merged.activeProvider !== "tesseract" && !isProviderConfigured(merged, merged.activeProvider)) {
    if (merged.activeProvider === "custom") {
      throw badRequest(
        "Cannot activate Custom endpoint: a base URL and model name are required. " +
          "Set the base URL (for example http://localhost:11434/v1) and model, or select Tesseract.",
      );
    }
    const providerLabel = merged.activeProvider === "mistral" ? "Mistral" : "Gemini";
    if (merged.activeProvider === "openrouter") {
      throw badRequest(
        "Cannot activate OpenRouter: a valid API key is required. " +
          "Provide an OpenRouter API key from https://openrouter.ai/keys in the OCR settings, or select Tesseract.",
      );
    }
    throw badRequest(
      `Cannot activate ${providerLabel}: a valid API key is required. ` +
        `Please provide a ${providerLabel} API key in the OCR settings, or select Tesseract.`,
    );
  }

  // Write only canonical fields — legacy googleDocumentAi/veryfi fields are discarded
  await writeEncryptedFile(merged);
  logger.info("OCR private config saved", { activeProvider: merged.activeProvider });
}
