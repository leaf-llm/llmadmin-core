import { ProviderAPIConfig } from '../types';
import OpenAIAPIConfig from '../openai/api';

/** OpenCode Go's OpenAI-compatible base URL. Override via provider baseUrl. */
export const OPENCODE_DEFAULT_BASE_URL =
  'https://opencode.ai/inference/go/openai/v1';

function contentToText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          return typeof part.text === 'string' ? part.text : '';
        }
        return '';
      })
      .join('\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content);
  return '';
}

/**
 * OpenCode Go requires a stable `x-opencode-session` per conversation so it
 * can route requests consistently and reuse prompt caching.
 */
export function extractExplicitOpenCodeSession(body: any): string {
  if (!body || typeof body !== 'object') return '';
  const metadata = body.metadata;
  if (metadata && typeof metadata === 'object') {
    for (const key of [
      'session_id',
      'sessionId',
      'conversation_id',
      'conversationId',
      'thread_id',
      'threadId',
    ]) {
      const value = (metadata as any)[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

export function extractOpenCodeSessionSeed(body: any): string {
  if (!body || typeof body !== 'object') return '';

  if (Array.isArray(body.messages)) {
    const firstUser =
      body.messages.find((message: any) => message?.role === 'user') ||
      body.messages[0];
    const text = contentToText(firstUser?.content).trim();
    if (text) return text;
    if (firstUser) {
      try {
        return JSON.stringify(firstUser);
      } catch {
        // fall through
      }
    }
  }

  if (typeof body.prompt === 'string') return body.prompt.trim();
  if (Array.isArray(body.prompt)) {
    const prompt = body.prompt.filter((p: any) => typeof p === 'string').join('\n').trim();
    if (prompt) return prompt;
  }
  if (typeof body.input === 'string') return body.input.trim();
  if (Array.isArray(body.input)) {
    const input = body.input.filter((p: any) => typeof p === 'string').join('\n').trim();
    if (input) return input;
  }
  return '';
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export async function resolveOpenCodeSessionId(
  apiKey: string,
  body: any,
  incomingSession?: string | null
): Promise<string> {
  const forwarded = incomingSession?.trim();
  if (forwarded) return forwarded;

  const explicit = extractExplicitOpenCodeSession(body);
  if (explicit) return explicit;

  const seed = extractOpenCodeSessionSeed(body);
  if (seed) {
    const digest = await sha256Hex(`${apiKey}\n${seed}`);
    return `ses_${digest.slice(0, 32)}`;
  }
  return `ses_${crypto.randomUUID().replace(/-/g, '')}`;
}

const OpenCodeAPIConfig: ProviderAPIConfig = {
  getBaseURL: ({ providerOptions }) =>
    providerOptions?.customHost?.trim() || OPENCODE_DEFAULT_BASE_URL,
  headers: async (args) => {
    const baseHeaders = await OpenAIAPIConfig.headers(args);
    const incomingSession = args.c?.req?.header?.('x-opencode-session');
    const sessionId = await resolveOpenCodeSessionId(
      args.providerOptions?.apiKey || '',
      args.gatewayRequestBody || args.transformedRequestBody || {},
      incomingSession
    );
    return {
      ...baseHeaders,
      'x-opencode-session': sessionId,
      'user-agent': 'llmadmin-gateway',
    };
  },
  getEndpoint: OpenAIAPIConfig.getEndpoint,
};

export default OpenCodeAPIConfig;
