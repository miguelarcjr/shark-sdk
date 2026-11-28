import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { type SdkLogger, noopLogger } from '../logger.js';

export const STACKSPOT_API_BASE = 'https://api.stackspot.com';
export const STACKSPOT_AGENT_API_BASE = 'https://genai-inference-app.stackspot.com';

export interface AuthToken {
  access_token: string;
  expires_in: number;
  token_type: string;
}

export interface StoredCredentials {
  clientId?: string;
  clientKey?: string;
  accessToken: string;
  expiresAt?: number;
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export async function authenticateStackSpot(
  realm: string,
  clientId: string,
  clientSecret: string
): Promise<AuthToken> {
  const url = `https://idm.stackspot.com/${realm}/oidc/oauth/token`;
  const body = new URLSearchParams();
  body.append('grant_type', 'client_credentials');
  body.append('client_id', clientId);
  body.append('client_secret', clientSecret);

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Authentication failed: ${response.status} ${response.statusText} - ${errorText}`);
  }

  return (await response.json()) as AuthToken;
}

export class TokenStorage {
  private readonly credentialsFile: string;

  constructor(customDir?: string) {
    const dir = customDir || path.join(os.homedir(), '.shark-ai');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    this.credentialsFile = path.join(dir, 'credentials.json');
  }

  public readCredentials(): Record<string, StoredCredentials> {
    try {
      if (!fs.existsSync(this.credentialsFile)) return {};
      return JSON.parse(fs.readFileSync(this.credentialsFile, 'utf-8'));
    } catch {
      return {};
    }
  }

  public writeCredentials(creds: Record<string, StoredCredentials>): void {
    fs.writeFileSync(this.credentialsFile, JSON.stringify(creds, null, 2), { mode: 0o600 });
  }

  public async saveToken(
    realm: string,
    token: string,
    clientId?: string,
    clientKey?: string,
    expiresIn?: number
  ): Promise<void> {
    const creds = this.readCredentials();
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = expiresIn ? now + expiresIn : undefined;

    creds[realm] = {
      ...creds[realm],
      accessToken: token,
      ...(clientId && { clientId }),
      ...(clientKey && { clientKey }),
      ...(expiresAt && { expiresAt })
    };
    this.writeCredentials(creds);
  }

  public async getToken(realm: string): Promise<string | null> {
    if (process.env.SHARK_ACCESS_TOKEN) {
      return process.env.SHARK_ACCESS_TOKEN;
    }
    const creds = this.readCredentials();
    return creds[realm]?.accessToken || null;
  }

  public async getCredentials(realm: string): Promise<StoredCredentials | null> {
    const creds = this.readCredentials();
    return creds[realm] || null;
  }

  public async deleteToken(realm: string): Promise<boolean> {
    const creds = this.readCredentials();
    if (creds[realm]) {
      delete creds[realm];
      this.writeCredentials(creds);
      return true;
    }
    return false;
  }
}

export const tokenStorage = new TokenStorage();

export interface StackSpotAuthStatus {
  configured: boolean;
  hasEnvToken: boolean;
  hasStoredToken: boolean;
  hasClientCredentials: boolean;
  expiresAt?: number;
  realm?: string;
}

export function getStackSpotAuthStatus(
  realm?: string,
  storage: TokenStorage = tokenStorage
): StackSpotAuthStatus {
  const hasEnvToken = Boolean(process.env.SHARK_ACCESS_TOKEN);
  if (!realm) {
    return {
      configured: hasEnvToken,
      hasEnvToken,
      hasStoredToken: false,
      hasClientCredentials: false
    };
  }
  const all = storage.readCredentials();
  const creds = all[realm];
  const hasStoredToken = Boolean(creds?.accessToken);
  const hasClientCredentials = Boolean(creds?.clientId && creds?.clientKey);
  return {
    configured: hasEnvToken || hasStoredToken || hasClientCredentials,
    hasEnvToken,
    hasStoredToken,
    hasClientCredentials,
    expiresAt: creds?.expiresAt,
    realm
  };
}

export async function ensureValidStackSpotToken(
  realm: string,
  options?: {
    clientId?: string;
    clientKey?: string;
    accessToken?: string;
    forceRefresh?: boolean;
    storage?: TokenStorage;
    logger?: SdkLogger;
  }
): Promise<string> {
  const logger = options?.logger || noopLogger;
  const storage = options?.storage || tokenStorage;

  if (options?.accessToken && !options?.forceRefresh) {
    return options.accessToken;
  }
  if (process.env.SHARK_ACCESS_TOKEN && !options?.forceRefresh) {
    return process.env.SHARK_ACCESS_TOKEN;
  }

  const creds = await storage.getCredentials(realm);
  const now = Math.floor(Date.now() / 1000);
  const buffer = 300;
  const cachedValid =
    !options?.forceRefresh &&
    Boolean(creds?.accessToken) &&
    (!creds?.expiresAt || now < creds.expiresAt - buffer);

  if (cachedValid && creds?.accessToken) {
    return creds.accessToken;
  }

  const effClientId = options?.clientId || creds?.clientId;
  const effClientKey = options?.clientKey || creds?.clientKey;

  if (effClientId && effClientKey) {
    try {
      const tokens = await authenticateStackSpot(realm, effClientId, effClientKey);
      await storage.saveToken(realm, tokens.access_token, effClientId, effClientKey, tokens.expires_in);
      return tokens.access_token;
    } catch (err: any) {
      if (creds?.accessToken && !options?.forceRefresh) {
        logger.warn(`Failed to auto-refresh StackSpot token, reusing stored token: ${err.message}`);
        return creds.accessToken;
      }
      throw err;
    }
  }

  if (!creds?.accessToken) {
    throw new AuthError(`Authentication required for realm '${realm}'.`);
  }

  return creds.accessToken;
}

export interface SSECallbacks {
  onChunk?: (partialMessage: string) => void;
  onComplete?: (fullMessage: string, metadata?: any) => void;
  onError?: (error: Error) => void;
}

export interface SSEStreamOptions {
  idleTimeoutMs?: number;
  maxRetries?: number;
  onUnauthorized?: () => Promise<string | null>;
}

const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new Error('Aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal?: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`SSE stream idle timeout after ${idleTimeoutMs}ms`));
        }, idleTimeoutMs);
        if (signal) {
          onAbort = () => reject(signal.reason || new Error('Aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export class SSEClient {
  async streamAgentResponse(
    url: string,
    requestPayload: unknown,
    headers: HeadersInit,
    callbacks: SSECallbacks = {},
    signal?: AbortSignal,
    opts?: SSEStreamOptions
  ): Promise<void> {
    const { onChunk, onComplete, onError } = callbacks;
    const idleTimeoutMs = opts?.idleTimeoutMs ?? 180_000;
    const maxRetries = opts?.maxRetries ?? 2;
    const mutableHeaders: Record<string, string> = {};
    if (Array.isArray(headers)) {
      for (const [k, v] of headers) mutableHeaders[k] = v;
    } else if (headers instanceof Headers) {
      headers.forEach((v, k) => {
        mutableHeaders[k] = v;
      });
    } else if (headers) {
      Object.assign(mutableHeaders, headers);
    }
    mutableHeaders['Content-Type'] = 'application/json';

    try {
      let response: Response | null = null;
      let refreshedUnauthorized = false;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        response = await fetch(url, {
          method: 'POST',
          headers: mutableHeaders,
          body: JSON.stringify(requestPayload),
          signal
        });

        if (response.status === 401 && !refreshedUnauthorized && opts?.onUnauthorized) {
          refreshedUnauthorized = true;
          const freshToken = await opts.onUnauthorized();
          if (freshToken) {
            mutableHeaders['Authorization'] = `Bearer ${freshToken}`;
            continue;
          }
        }

        if (RETRYABLE_HTTP_STATUS.has(response.status) && attempt < maxRetries) {
          const retryAfterRaw = response.headers.get('retry-after');
          const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN;
          const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 30_000)
            : 1500 * Math.pow(2, attempt);
          await response.text().catch(() => '');
          await sleepWithAbort(delayMs, signal);
          continue;
        }

        break;
      }

      if (!response || !response.ok) {
        const errorText = response ? await response.text().catch(() => '') : 'No response';
        const statusInfo = response ? `${response.status} ${response.statusText}` : 'unknown';
        throw new Error(`SSE request failed: ${statusInfo} - ${errorText}`);
      }

      if (!response.body) {
        throw new Error('Response body is null');
      }

      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const jsonBody: any = await response.json();
        let content = '';
        if (typeof jsonBody === 'string') content = jsonBody;
        else if (jsonBody.message) content = jsonBody.message;
        else if (jsonBody.choices?.[0]?.message?.content) content = jsonBody.choices[0].message.content;
        else content = JSON.stringify(jsonBody);

        onChunk?.(content);
        onComplete?.(content, jsonBody);
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let fullMessage = '';
      const metadata: any = {};

      while (true) {
        const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs, signal);
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('data:')) {
            const data = line.slice(5).trim();
            if (data === '[DONE]') {
              onComplete?.(fullMessage, metadata);
              return;
            }
            try {
              const parsed = JSON.parse(data);
              const chunk = parsed.message || parsed.content || data;
              fullMessage += chunk;
              if (parsed.conversation_id) {
                metadata.conversation_id = parsed.conversation_id;
              }
              onChunk?.(chunk);
            } catch {
              fullMessage += data;
              onChunk?.(data);
            }
          }
        }
      }

      onComplete?.(fullMessage, metadata);
    } catch (error) {
      if (onError) {
        onError(error instanceof Error ? error : new Error(String(error)));
      } else {
        throw error;
      }
    }
  }
}

export const sseClient = new SSEClient();

