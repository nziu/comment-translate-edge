/**
 * Pure helpers for the Microsoft Edge translation endpoint.
 *
 * Kept free of `vscode` imports so they can be unit-tested with plain Node.
 *
 * The endpoint is the one Edge itself uses:
 *   POST https://edge.microsoft.com/translate/translatetext
 *     ?from=<source>&to=<target>&isEnterpriseClient=false
 *   Content-Type: application/json
 *   Body: ["text"]
 *
 * Leaving `from` empty lets the service detect the source language. No API
 * key or auth token is required.
 */

import { setTimeout as delay } from "node:timers/promises";

export const TRANSLATE_ENDPOINT = "https://edge.microsoft.com/translate/translatetext";
export const DEFAULT_TIMEOUT_SECONDS = 15;
export const MAX_TEXT_LENGTH = 1000;
const MAX_CONCURRENCY = 2;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 5000;

const ALIASES: Readonly<Record<string, string>> = {
  iw: "he",
  in: "id",
  ji: "yi",
  no: "nb",
  nn: "nb",
  fil: "tl",
  hbs: "sr",
  "zh-cn": "zh-Hans",
  "zh-sg": "zh-Hans",
  zh: "zh-Hans",
  "zh-hans": "zh-Hans",
  "zh-tw": "zh-Hant",
  "zh-hk": "zh-Hant",
  "zh-mo": "zh-Hant",
  "zh-hant": "zh-Hant",
};

/**
 * Normalize a Google/Batch-style language code to the code Microsoft
 * Translator expects. Returns the fallback for empty/`auto` input.
 */
export function normalizeLanguage(input: string | undefined, fallback = "en"): string {
  const tag = input?.trim().replaceAll("_", "-").toLowerCase();
  if (!tag || tag === "auto") {
    return fallback;
  }

  const direct = ALIASES[tag];
  if (direct) {
    return direct;
  }
  if (tag.startsWith("zh-hant-")) {
    return "zh-Hant";
  }
  if (tag.startsWith("zh-hans-")) {
    return "zh-Hans";
  }

  const base = tag.split("-")[0] ?? tag;
  return ALIASES[base] ?? base;
}

export function buildTranslateUrl(from: string, to: string): string {
  const url = new URL(TRANSLATE_ENDPOINT);
  url.searchParams.set("from", from === "auto" ? "" : from);
  url.searchParams.set("to", to);
  url.searchParams.set("isEnterpriseClient", "false");
  return url.toString();
}

interface EdgeTranslationItem {
  readonly translations?: ReadonlyArray<{ readonly text?: unknown }>;
}

interface EdgeErrorBody {
  readonly statusCode?: number;
  readonly error?: { readonly message?: string };
}

export function parseTranslateResponse(data: unknown): string {
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("Edge translate returned an unexpected response.");
  }

  const first = data[0] as EdgeTranslationItem | undefined;
  const text = first?.translations?.[0]?.text;
  if (typeof text === "string") {
    return text;
  }

  throw new Error("Edge translate returned no translation.");
}

function errorMessageFromBody(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as EdgeErrorBody;
    return parsed.error?.message || undefined;
  } catch {
    return undefined;
  }
}

export type FetchLike = typeof fetch;

export interface TranslateOptions {
  readonly timeoutSeconds?: number;
  /** Number of retries after the first attempt. Defaults to 2. */
  readonly maxRetries?: number;
  /** Base delay for exponential backoff. Defaults to 500 ms. */
  readonly retryBaseDelayMs?: number;
  /** Optional diagnostic logger; never receives the source text. */
  readonly log?: (message: string) => void;
}

interface RequestErrorOptions {
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

class EdgeRequestError extends Error {
  override readonly name = "EdgeRequestError";
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options: RequestErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/**
 * Small FIFO semaphore so immersive translation cannot burst the endpoint.
 */
class Semaphore {
  readonly #limit: number;
  #active = 0;
  readonly #waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.#limit = limit;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const release = await this.#acquire();
    try {
      return await task();
    } finally {
      release();
    }
  }

  #acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => {
        let released = false;
        resolve(() => {
          if (released) {
            return;
          }
          released = true;
          const next = this.#waiters.shift();
          if (next) {
            next();
          } else {
            this.#active -= 1;
          }
        });
      };

      if (this.#active < this.#limit) {
        this.#active += 1;
        grant();
      } else {
        this.#waiters.push(grant);
      }
    });
  }
}

const requestLimiter = new Semaphore(MAX_CONCURRENCY);

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) {
    return undefined;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
  }
  const date = Date.parse(header);
  if (Number.isFinite(date)) {
    return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_DELAY_MS);
  }
  return undefined;
}

function isTimeoutError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("name" in error)) {
    return false;
  }
  const name = (error as { readonly name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

async function requestOnce(
  url: string,
  content: string,
  timeoutSeconds: number,
  fetchImpl: FetchLike,
): Promise<string> {
  let response: Response;
  let body: string;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([content]),
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    body = await response.text();
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new EdgeRequestError(`Edge translate request timed out after ${timeoutSeconds}s.`, {
        cause: error,
      });
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new EdgeRequestError(`Edge translate request failed: ${detail}`, {
      retryable: true,
      cause: error,
    });
  }

  if (!response.ok) {
    const detail = errorMessageFromBody(body);
    const status = response.status;
    if (status === 429) {
      throw new EdgeRequestError("Edge translate rate limit reached. Please try again later.", {
        retryable: true,
        retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
      });
    }
    if (status === 404) {
      throw new EdgeRequestError(
        "Edge translate endpoint not found (404). The service may have changed.",
      );
    }
    if (status >= 500) {
      throw new EdgeRequestError(
        `Edge translate failed with HTTP ${status}` + (detail ? `: ${detail}` : "."),
        { retryable: true },
      );
    }
    throw new EdgeRequestError(
      `Edge translate failed with HTTP ${status}` + (detail ? `: ${detail}` : "."),
    );
  }

  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch (error) {
    throw new EdgeRequestError("Edge translate returned a non-JSON response.", { cause: error });
  }

  try {
    return parseTranslateResponse(data);
  } catch (error) {
    throw new EdgeRequestError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

/**
 * Translate a single block of text through the Edge endpoint.
 *
 * Retries 429, 5xx and transient network errors with exponential backoff, and
 * caps in-flight requests so parallel translations do not trip rate limits.
 */
export async function translateText(
  content: string,
  from: string,
  to: string,
  options: TranslateOptions = {},
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const timeoutSeconds =
    typeof options.timeoutSeconds === "number" && options.timeoutSeconds > 0
      ? options.timeoutSeconds
      : DEFAULT_TIMEOUT_SECONDS;
  const maxRetries =
    typeof options.maxRetries === "number" && options.maxRetries >= 0
      ? Math.floor(options.maxRetries)
      : DEFAULT_MAX_RETRIES;
  const retryBaseDelayMs =
    typeof options.retryBaseDelayMs === "number" && options.retryBaseDelayMs >= 0
      ? options.retryBaseDelayMs
      : DEFAULT_RETRY_BASE_DELAY_MS;

  const url = buildTranslateUrl(from, to);

  return requestLimiter.run(async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await requestOnce(url, content, timeoutSeconds, fetchImpl);
      } catch (error) {
        if (!(error instanceof EdgeRequestError) || !error.retryable || attempt >= maxRetries) {
          throw error;
        }

        const backoff = Math.min(retryBaseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS);
        const jitter = retryBaseDelayMs > 0 ? Math.floor(Math.random() * 100) : 0;
        const waitMs = error.retryAfterMs ?? Math.min(backoff + jitter, MAX_RETRY_DELAY_MS);
        options.log?.(
          `Retrying Edge translate (${attempt + 1}/${maxRetries}) after ${waitMs}ms: ${error.message}`,
        );
        if (waitMs > 0) {
          await delay(waitMs);
        }
      }
    }
  });
}

export interface TranslatePolicyConfig {
  readonly timeoutSeconds: number;
  readonly allowInUntrustedWorkspaces: boolean;
}

export interface TranslateRequestOptions {
  readonly from?: string;
  readonly to?: string;
}

export interface TranslateRuntime {
  readonly uiLanguage: string;
  readonly isTrusted: boolean;
  readonly config: TranslatePolicyConfig;
  readonly log?: (message: string) => void;
  readonly fetchImpl?: FetchLike;
}

function encodeMarkdownQueryValue(value: string): string {
  return encodeURIComponent(value).replace(/[()]/g, (char) => (char === "(" ? "%28" : "%29"));
}

/**
 * Format the external Bing Translator markdown link shown by Comment Translate.
 */
export function formatTranslatorLink(
  content: string,
  to: string | undefined,
  uiLanguage: string,
): string {
  const target = normalizeLanguage(to === "auto" || !to ? uiLanguage : to, "en");
  const url =
    "https://www.bing.com/translator?ref=TThis&from=auto" +
    `&to=${encodeMarkdownQueryValue(target)}&text=${encodeMarkdownQueryValue(content)}`;
  return `[Edge Translate](${url})`;
}

/**
 * Execute a translation with Comment Translate adapter policies:
 * blank/same-language short-circuits, Workspace Trust check, and safe logging.
 */
export async function translateWithPolicy(
  content: string,
  options: TranslateRequestOptions,
  runtime: TranslateRuntime,
): Promise<string> {
  if (!content.trim()) {
    return content;
  }

  const { from = "auto", to = "auto" } = options;

  const target = normalizeLanguage(to === "auto" ? runtime.uiLanguage : to, "en");
  const source = from === "auto" ? "auto" : normalizeLanguage(from);

  if (source === target) {
    return content;
  }

  if (!runtime.isTrusted && !runtime.config.allowInUntrustedWorkspaces) {
    const message =
      "Edge Translate is disabled in untrusted workspaces because it sends text to Microsoft. " +
      "Set edgeTranslate.allowInUntrustedWorkspaces to true to allow it.";
    runtime.log?.(`Blocked translation: ${message}`);
    throw new Error(message);
  }

  const startedAt = performance.now();
  runtime.log?.(`Translating ${source} → ${target} (${content.length} chars)`);
  try {
    const requestOptions: TranslateOptions = {
      timeoutSeconds: runtime.config.timeoutSeconds,
      ...(runtime.log ? { log: runtime.log } : {}),
    };
    const result = await translateText(content, source, target, requestOptions, runtime.fetchImpl);
    runtime.log?.(`Translated ${source} → ${target} in ${Math.round(performance.now() - startedAt)}ms`);
    return result;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    runtime.log?.(
      `Translation failed ${source} → ${target} after ${Math.round(performance.now() - startedAt)}ms: ${detail}`,
    );
    throw error;
  }
}
