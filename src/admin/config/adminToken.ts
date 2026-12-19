import { ensureConfigLoaded, mutateConfig } from '../../storage';

export type AdminTokenSource = 'config' | 'env' | 'none';

export type AdminTokenInfo = {
  configured: boolean;
  source: AdminTokenSource;
  masked?: string;
  token: string;
};

/**
 * Desktop builds talk to a trusted local gateway process, so admin-token
 * protection is only for web deployments. The desktop launcher passes
 * `--desktop` when spawning the gateway binary.
 */
export function isDesktopRuntime(): boolean {
  return (
    process.argv.includes('--desktop') ||
    (process.env.LLMADMIN_DESKTOP || '').toLowerCase() === 'true'
  );
}

function envAdminToken(c?: any): string {
  const fromEnv = c?.env?.ADMIN_TOKEN;
  return String(fromEnv ?? process.env.ADMIN_TOKEN ?? '').trim();
}

async function storedAdminToken(): Promise<string> {
  try {
    const loaded = await ensureConfigLoaded();
    const raw = loaded.doc?.settings?.admin_token;
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

export function maskAdminToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
}

/** Stored settings.admin_token wins over the ADMIN_TOKEN environment variable. */
export async function resolveAdminToken(c?: any): Promise<string> {
  if (isDesktopRuntime()) return '';
  const stored = await storedAdminToken();
  if (stored) return stored;
  return envAdminToken(c);
}

export async function getAdminTokenInfo(c?: any): Promise<AdminTokenInfo> {
  const stored = await storedAdminToken();
  if (stored) {
    return {
      configured: true,
      source: 'config',
      masked: maskAdminToken(stored),
      token: stored,
    };
  }
  const env = envAdminToken(c);
  if (env) {
    return {
      configured: true,
      source: 'env',
      masked: maskAdminToken(env),
      token: env,
    };
  }
  return { configured: false, source: 'none', token: '' };
}

export async function saveStoredAdminToken(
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
        admin_token: token,
      },
    }),
    expectedVersion
  );
}
