import { createWalletClient, createPublicClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { x402Client } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { toClientEvmSigner } from '@x402/evm';
import { wrapFetchWithPayment } from '@x402/fetch';

// Re-export for convenience
export { publicActions } from 'viem';

// ─── Error Classes ───────────────────────────────────────────────

/** Base error for all ClawFetch errors */
export class ClawFetchError extends Error {
  public readonly statusCode: number;
  public readonly endpoint: string;

  constructor(message: string, statusCode: number, endpoint: string) {
    super(message);
    this.name = 'ClawFetchError';
    this.statusCode = statusCode;
    this.endpoint = endpoint;
  }
}

/** Payment-related errors (402, insufficient USDC, invalid signature) */
export class PaymentError extends ClawFetchError {
  constructor(message: string, statusCode: number, endpoint: string) {
    super(message, statusCode, endpoint);
    this.name = 'PaymentError';
  }
}

/** Network errors (connection refused, DNS failure, timeout) */
export class NetworkError extends ClawFetchError {
  public readonly cause?: Error;

  constructor(message: string, endpoint: string, cause?: Error) {
    super(message, 0, endpoint);
    this.name = 'NetworkError';
    this.cause = cause;
  }
}

/** Rate limit errors (429 Too Many Requests) */
export class RateLimitError extends ClawFetchError {
  public readonly retryAfterMs?: number;

  constructor(message: string, endpoint: string, retryAfterMs?: number) {
    super(message, 429, endpoint);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** API errors (4xx other than 402/429, 5xx) */
export class ApiError extends ClawFetchError {
  constructor(message: string, statusCode: number, endpoint: string) {
    super(message, statusCode, endpoint);
    this.name = 'ApiError';
  }
}

// ─── Types ───────────────────────────────────────────────────────────

export interface RetryOptions {
  /** Maximum number of retry attempts (default: 3) */
  maxRetries?: number;
  /** Initial delay in ms before first retry (default: 500) */
  initialDelayMs?: number;
  /** Maximum delay in ms between retries (default: 10000) */
  maxDelayMs?: number;
  /** Multiplier for exponential backoff (default: 2) */
  backoffMultiplier?: number;
}

export interface ClawFetchOptions {
  /** Ethereum private key (hex string with 0x prefix) for signing x402 payments */
  privateKey: Hex;
  /** Base URL of the ClawFetch API (default: https://api.clawfetch.ai) */
  baseUrl?: string;
  /** Request timeout in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** Retry configuration for transient errors */
  retry?: RetryOptions | false;
  /** Chain to use (default: Base mainnet). Pass base or baseSepolia from viem/chains */
  chain?: typeof base;
  /** Network identifier override (default: eip155:8453 for Base mainnet) */
  network?: `${string}:${string}`;
  /** Enable debug logging to console (default: false) */
  debug?: boolean;
}

/**
 * Response of POST /fetch. The API returns the page body in `text`; `content`
 * is filled by the SDK as an alias so code written against earlier typings
 * (which named the field `content`) keeps working.
 */
export interface FetchResult {
  url: string;
  title?: string;
  /** Upstream HTTP status */
  status?: number;
  contentType?: string;
  /** Page content as clean markdown/text */
  text: string;
  /** Alias of `text` */
  content: string;
  /** Length of `text` in characters */
  length?: number;
  cached?: boolean;
}

/** Response of POST /render. `text` is the wire field, `content` its alias. */
export interface RenderResult {
  url: string;
  title?: string;
  /** Meta description */
  description?: string;
  /** Cleaned markdown of the rendered page */
  text: string;
  /** Alias of `text` */
  content: string;
  cached?: boolean;
}

/**
 * Response of POST /extract. The API answers a flat object: `type` (the
 * extractor that handled the URL) next to the extracted fields. The SDK adds
 * `extractor` (alias of `type`) and `data` (the extracted fields on their own)
 * so both the flat and the grouped shape are available.
 */
export interface ExtractResult {
  url?: string;
  /** Name of the extractor that handled the URL (wire field) */
  type: string;
  /** Alias of `type` */
  extractor: string;
  /** The extracted fields without `type`, `url` and `cached` */
  data: Record<string, any>;
  cached?: boolean;
  /** Extracted fields are also present at the top level, as on the wire */
  [field: string]: any;
}

export interface ResearchSource {
  title: string;
  url: string;
  /** Content snippet from the source */
  text: string;
}

/**
 * Response of POST /research. `sources` is the NUMBER of sources visited and
 * `results` the ranked list; `topic` is an SDK alias of the wire field `query`.
 */
export interface ResearchResult {
  query: string;
  /** Alias of `query` */
  topic: string;
  /** Number of sources visited */
  sources: number;
  /** Ranked research results */
  results: ResearchSource[];
  /** Search backend that produced the candidate URLs */
  searchVia?: string;
  cached?: boolean;
}

export interface DomainCheckResult {
  domains: Array<{
    domain: string;
    available: boolean | null;
    error?: string;
  }>;
}

export interface DomainSuggestResult {
  query: string;
  generated: number;
  checked: number;
  suggestions: Array<{
    domain: string;
    available: boolean | null;
    error?: string;
  }>;
}

export interface ExtractorInfo {
  name: string;
  domains: string[];
  description: string;
  fields: string[];
}

export interface ParseResult {
  /** Document content as GitHub-Flavored Markdown */
  markdown: string;
  /** Detected or declared source format (docx, pptx, xlsx, pdf, ...) */
  format: string;
  /** Length of the markdown output */
  chars: number;
  /** Filename hint, when one was provided or derived from the URL */
  filename?: string;
}

export interface CompanyResult {
  /** Normalized company domain (www. stripped) */
  domain: string;
  /** Final homepage URL after redirects */
  url: string;
  name: string | null;
  description: string | null;
  logo: string | null;
  favicon: string | null;
  language: string | null;
  /** One profile URL per network, null when absent */
  socials: Record<string, string | null>;
  /** Deduped, lowercased contact emails */
  emails: string[];
  phones: string[];
  /** schema.org PostalAddress entries */
  addresses: Array<Record<string, string | null>>;
  /** Trimmed schema.org Organization JSON-LD, when published */
  organization: Record<string, unknown> | null;
  /** Technologies detected from headers and HTML signatures */
  techStack: Array<{ name: string; category: string; evidence: string }>;
  /** Key same-site pages (about, careers, pricing, contact, docs, ...), null when absent */
  pages: Record<string, string | null>;
  /** URLs actually fetched (homepage + up to 2 of contact/about) */
  fetchedPages: string[];
  fetchedAt: string;
}

// ─── Internal helpers ────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY: Required<RetryOptions> = {
  maxRetries: 3,
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  backoffMultiplier: 2,
};

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

// ─── Client ──────────────────────────────────────────────────────────

export class ClawFetch {
  private paidFetch: typeof globalThis.fetch;
  private baseUrl: string;
  private timeoutMs: number;
  private retryConfig: Required<RetryOptions> | false;
  private debug: boolean;
  public readonly walletAddress: string;

  constructor(options: ClawFetchOptions) {
    const { privateKey, baseUrl, chain: chainOpt, network, timeoutMs, retry, debug } = options;
    this.baseUrl = (baseUrl || 'https://api.clawfetch.ai').replace(/\/$/, '');
    this.timeoutMs = timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.debug = debug ?? false;

    // Retry config: false disables, undefined uses defaults, object merges with defaults
    if (retry === false) {
      this.retryConfig = false;
    } else {
      this.retryConfig = { ...DEFAULT_RETRY, ...retry };
    }

    const chain = chainOpt || base;
    const account = privateKeyToAccount(privateKey);
    this.walletAddress = account.address;

    const publicClient = createPublicClient({ chain, transport: http() });
    const signer = toClientEvmSigner(account, publicClient);
    const evmScheme = new ExactEvmScheme(signer);

    const networkId = network || `eip155:${chain.id}` as `${string}:${string}`;
    const client = new x402Client().register(networkId, evmScheme);
    this.paidFetch = wrapFetchWithPayment(globalThis.fetch.bind(globalThis), client);
  }

  // ─── Core endpoints ─────────────────────────────────────────

  /** Fetch a URL and return clean markdown/text ($0.001) */
  async fetch(url: string, opts?: { maxChars?: number }): Promise<FetchResult> {
    // The API names the body `text`; expose it under `content` too (earlier
    // typings used that name and @clawfetch/mcp < 0.4.3 read it, getting
    // `undefined`). Never invent a body: an upstream `{text: ''}` stays ''.
    const raw = await this.post<Omit<FetchResult, 'content'> & { content?: string }>('/fetch', { url, ...opts });
    const text = raw.text ?? raw.content ?? '';
    return { ...raw, text, content: text };
  }

  /** Render a JS-heavy page with a stealth browser ($0.005) */
  async render(url: string, opts?: { maxChars?: number; waitFor?: string }): Promise<RenderResult> {
    const raw = await this.post<Omit<RenderResult, 'content'> & { content?: string }>('/render', { url, ...opts });
    const text = raw.text ?? raw.content ?? '';
    return { ...raw, text, content: text };
  }

  /** Extract structured data from a supported URL ($0.008) */
  async extract(url: string, opts?: { type?: string }): Promise<ExtractResult> {
    // NOTE: the server parameter is `type`, NOT `extractor`. It is optional —
    // the extractor is auto-detected from the URL when omitted.
    // The wire shape is flat: `{ type, url?, ...fields }`. Keep it, and add
    // `extractor` (alias) + `data` (fields only) for callers using those.
    const raw = await this.post<Record<string, any>>('/extract', { url, ...opts });
    const { type, url: resultUrl, cached, extractor: _ignored, data: _ignoredData, ...fields } = raw;
    const name = String(type ?? raw.extractor ?? opts?.type ?? 'auto');
    return { ...raw, type: name, extractor: name, data: fields, ...(resultUrl !== undefined ? { url: resultUrl } : {}), ...(cached !== undefined ? { cached } : {}) };
  }

  /** Multi-source research on a topic ($0.02) */
  async research(topic: string, opts?: { maxResults?: number }): Promise<ResearchResult> {
    // NOTE: the server requires `query` (not `topic`) and `maxResults` (not
    // `sources`). The public method keeps the friendlier `topic` name and maps
    // it here. Sending `topic` on the wire returns HTTP 400 AFTER payment.
    // On the way back, `sources` is a count and `results` the list; `topic`
    // mirrors the wire field `query`.
    const raw = await this.post<Omit<ResearchResult, 'topic'>>('/research', { query: topic, ...opts });
    return { ...raw, topic: raw.query ?? topic, results: Array.isArray(raw.results) ? raw.results : [] };
  }

  /** Check domain availability ($0.008) */
  async domainsCheck(domains: string[]): Promise<DomainCheckResult> {
    const raw = await this.post<{ results: DomainCheckResult['domains'] }>('/domains/check', { domains });
    return { domains: raw.results };
  }

  /** Generate and check domain suggestions ($0.008) */
  async domainsSuggest(
    keywords: string | string[],
    opts?: { tlds?: string[]; maxCheck?: number },
  ): Promise<DomainSuggestResult> {
    // NOTE: the server requires `keywords` as an ARRAY and rejects anything
    // else with HTTP 400 (after payment). Accept a convenience string here and
    // normalize, splitting on whitespace/commas.
    const list = Array.isArray(keywords)
      ? keywords
      : keywords.split(/[\s,]+/).filter(Boolean);
    const body: Record<string, unknown> = { keywords: list };
    if (opts?.tlds) body.tlds = opts.tlds.map(t => t.replace(/^\.+/, '').toLowerCase());
    if (opts?.maxCheck !== undefined) body.maxCheck = opts.maxCheck;
    const raw = await this.post<{
      keywords: string[];
      generated: number;
      checked: number;
      allResults: DomainSuggestResult['suggestions'];
    }>('/domains/suggest', body);
    return { query: raw.keywords.join(' '), generated: raw.generated, checked: raw.checked, suggestions: raw.allResults };
  }

  /**
   * Parse an office document (docx, pptx, xlsx, pdf, odt, ods, odp, rtf, epub,
   * csv, doc, ppt) into GitHub-Flavored Markdown ($0.005).
   * Pass either a document URL or raw bytes (Uint8Array/ArrayBuffer/base64 string).
   * No OCR: scanned/image-only PDFs are rejected with a 422.
   */
  async parse(
    source: string | Uint8Array | ArrayBuffer,
    opts?: { filename?: string; format?: string },
  ): Promise<ParseResult> {
    let body: Record<string, unknown>;
    if (typeof source === 'string' && /^https?:\/\//i.test(source)) {
      body = { url: source, ...opts };
    } else {
      let b64: string;
      if (typeof source === 'string') {
        b64 = source; // already base64
      } else {
        const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
        // btoa-safe chunked conversion (works in Node and browsers)
        let bin = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
          bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
        }
        b64 = (globalThis as { btoa?: (s: string) => string }).btoa
          ? globalThis.btoa(bin)
          : Buffer.from(bytes).toString('base64');
      }
      body = { base64: b64, ...opts };
    }
    return this.post<ParseResult>('/parse', body);
  }

  /**
   * Company enrichment from a domain ($0.02): name, description, logo,
   * social profiles, contact emails/phones, postal address, schema.org
   * Organization data, tech stack and key pages. Deterministic parse of the
   * live site, no LLM. Accepts a bare domain or any URL on the site.
   */
  async company(domain: string): Promise<CompanyResult> {
    return this.post<CompanyResult>('/company', { domain });
  }

  /** List available extractors ($0.001) */
  async extractors(): Promise<ExtractorInfo[]> {
    return this.request<ExtractorInfo[]>('GET', '/extractors', undefined, res =>
      (res as { extractors: ExtractorInfo[] }).extractors
    );
  }

  /** Check service health (free — no payment, no retry) */
  async health(): Promise<Record<string, any>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await globalThis.fetch(`${this.baseUrl}/health`, {
        signal: controller.signal,
      });
      return res.json() as Promise<Record<string, any>>;
    } catch (err) {
      throw new NetworkError(
        `Health check failed: ${(err as Error).message}`,
        '/health',
        err as Error,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // ─── Internal ───────────────────────────────────────────────

  private async post<T>(path: string, body: Record<string, any>): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  /**
   * Core request method with timeout, retry, and error classification.
   */
  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, any>,
    transform?: (raw: any) => T,
  ): Promise<T> {
    const maxAttempts = this.retryConfig ? this.retryConfig.maxRetries + 1 : 1;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        this.log(`[${attempt}/${maxAttempts}] ${method} ${path}`);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);

        let res: Response;
        try {
          const fetchOpts: RequestInit = {
            method,
            signal: controller.signal,
            ...(body ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            } : {}),
          };

          res = await this.paidFetch(`${this.baseUrl}${path}`, fetchOpts);
        } finally {
          clearTimeout(timer);
        }

        // Success
        if (res.ok) {
          const raw = await res.json();
          return transform ? transform(raw) : raw as T;
        }

        // Classify the error
        const error = await this.classifyError(res, path);

        // Don't retry payment errors or client errors (except rate limits)
        if (error instanceof PaymentError || (error instanceof ApiError && error.statusCode < 500 && error.statusCode !== 429)) {
          throw error;
        }

        // Rate limit — respect Retry-After header
        if (error instanceof RateLimitError) {
          if (attempt < maxAttempts && this.retryConfig) {
            const waitMs = error.retryAfterMs ?? this.computeDelay(attempt);
            this.log(`Rate limited. Waiting ${waitMs}ms before retry.`);
            await sleep(waitMs);
            lastError = error;
            continue;
          }
          throw error;
        }

        // Server error — retry if allowed
        if (attempt < maxAttempts && this.retryConfig && isRetryableStatus(res.status)) {
          const delayMs = this.computeDelay(attempt);
          this.log(`Server error ${res.status}. Retrying in ${delayMs}ms...`);
          await sleep(delayMs);
          lastError = error;
          continue;
        }

        throw error;
      } catch (err) {
        // Network-level errors (timeout, DNS, connection refused)
        if (err instanceof ClawFetchError) {
          throw err; // Already classified
        }

        const isAbort = (err as Error).name === 'AbortError';
        const networkErr = new NetworkError(
          isAbort ? `Request to ${path} timed out after ${this.timeoutMs}ms` : `Network error: ${(err as Error).message}`,
          path,
          err as Error,
        );

        if (attempt < maxAttempts && this.retryConfig) {
          const delayMs = this.computeDelay(attempt);
          this.log(`${isAbort ? 'Timeout' : 'Network error'}. Retrying in ${delayMs}ms...`);
          await sleep(delayMs);
          lastError = networkErr;
          continue;
        }

        throw networkErr;
      }
    }

    // Should not reach here, but just in case
    throw lastError || new Error('Request failed after all retry attempts');
  }

  private computeDelay(attempt: number): number {
    if (!this.retryConfig) return 0;
    const { initialDelayMs, backoffMultiplier, maxDelayMs } = this.retryConfig;
    const delay = initialDelayMs * Math.pow(backoffMultiplier, attempt - 1);
    // Add jitter (±20%)
    const jitter = delay * 0.2 * (Math.random() * 2 - 1);
    return Math.min(delay + jitter, maxDelayMs);
  }

  private async classifyError(res: Response, path: string): Promise<ClawFetchError> {
    let detail: string;
    try {
      const body = await res.json() as { error?: string; message?: string };
      detail = body.error || body.message || res.statusText;
    } catch {
      detail = res.statusText;
    }

    const message = `ClawFetch ${res.status}: ${detail}`;

    if (res.status === 402) {
      return new PaymentError(message, res.status, path);
    }

    if (res.status === 429) {
      const retryAfter = res.headers.get('retry-after');
      const retryAfterMs = retryAfter
        ? (parseInt(retryAfter, 10) || 0) * 1000
        : undefined;
      return new RateLimitError(message, path, retryAfterMs);
    }

    return new ApiError(message, res.status, path);
  }

  private log(msg: string): void {
    if (this.debug) {
      console.log(`[ClawFetch] ${msg}`);
    }
  }
}

export default ClawFetch;
