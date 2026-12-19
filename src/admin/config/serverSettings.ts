import { ensureConfigLoaded, mutateConfig } from '../../storage';

export const DEFAULT_SERVER_PORT = 8700;

function parsePort(value: unknown): number | null {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export type ServerPortOverride = {
  port: number;
  source: 'cli' | 'env';
};

export function getServerPortOverride(): ServerPortOverride | null {
  const cliArg = process.argv.find((arg) => arg.startsWith('--port='));
  if (cliArg) {
    const port = parsePort(cliArg.slice('--port='.length));
    if (port) return { port, source: 'cli' };
  }
  if (process.env.PORT) {
    const port = parsePort(process.env.PORT);
    if (port) return { port, source: 'env' };
  }
  return null;
}

export async function loadServerPort(): Promise<number> {
  try {
    const loaded = await ensureConfigLoaded();
    return parsePort(loaded.doc?.server?.port) ?? DEFAULT_SERVER_PORT;
  } catch {
    return DEFAULT_SERVER_PORT;
  }
}

export async function saveServerPort(
  port: number,
  expectedVersion?: string
): Promise<void> {
  await mutateConfig(
    (doc) => ({
      ...doc,
      server: {
        ...(doc.server && typeof doc.server === 'object' ? doc.server : {}),
        port,
      },
    }),
    expectedVersion
  );
}
