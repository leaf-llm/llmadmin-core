import { ensureConfigLoaded, mutateConfig } from '../../storage';
import { parseTokenList } from '../../utils/auth';

export type GatewayKeySource = 'config' | 'env' | 'none';

export type GatewayKeyInfo = {
  configured: boolean;
  source: GatewayKeySource;
  masked?: string;
  token: string;
};

function envGatewayKey(c?: any): string {
  const fromEnv = c?.env?.GATEWAY_API_KEY ?? process.env.GATEWAY_API_KEY ?? '';
  return String(fromEnv).trim();
}

async function storedGatewayKey(): Promise<string> {
  try {
    const loaded = await ensureConfigLoaded();
    const raw = loaded.doc?.settings?.gateway_api_key;
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

export function maskGatewayKey(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
}

/** Stored settings.gateway_api_key wins over the GATEWAY_API_KEY env var. */
export async function resolveGatewayKeyList(c?: any): Promise<string[]> {
  const stored = await storedGatewayKey();
  if (stored) return parseTokenList(stored);
  return parseTokenList(envGatewayKey(c));
}

export async function getGatewayKeyInfo(c?: any): Promise<GatewayKeyInfo> {
  const stored = await storedGatewayKey();
  if (stored) {
    return {
      configured: true,
      source: 'config',
      masked: maskGatewayKey(stored.split(',')[0] || stored),
      token: stored,
    };
  }
  const env = envGatewayKey(c);
  if (env) {
    return {
      configured: true,
      source: 'env',
      masked: maskGatewayKey(env.split(',')[0] || env),
      token: env,
    };
  }
  return { configured: false, source: 'none', token: '' };
}

export async function saveStoredGatewayKey(
  token: string,
  expectedVersion?: string
): Promise<void> {
  await mutateConfig(
    (doc) => ({
      ...doc,
      settings: {
        ...(doc.settings && typeof doc.settings === 'object'
          ? doc.settings
          : {}),
        gateway_api_key: token,
      },
    }),
    expectedVersion
  );
}
