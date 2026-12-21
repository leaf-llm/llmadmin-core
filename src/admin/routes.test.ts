process.env.ADMIN_TOKEN = 'test-admin-token';
process.env.NODE_ENV = 'test';

jest.mock('./plugins', () => ({
  listPlugins: jest.fn(async () => []),
  setPluginEnabled: jest.fn(async () => ({ ok: true })),
  setPluginCredentials: jest.fn(async () => ({ ok: true })),
  setPresetEnabled: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../../plugins', () => ({
  clearHandlerCache: jest.fn(),
}));

import { adminApp } from './routes';
import { resolveGatewayKeyList } from './config/gatewayKey';
import { resetConfigStore } from '../storage';
import { MemoryConfigStore } from '../storage/adapters/memoryConfigStore';

const AUTH = { Authorization: 'Bearer test-admin-token' };

async function json(res: Response) {
  return res.json() as Promise<any>;
}

describe('admin config API', () => {
  beforeEach(() => {
    resetConfigStore(new MemoryConfigStore());
  });

  it('keeps health unauthenticated and advertises auth', async () => {
    const res = await adminApp.request('/health');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.ok).toBe(true);
    expect(body.authRequired).toBe(true);
  });

  it('allows desktop random localhost origins and CORS on health', async () => {
    const origin = 'http://127.0.0.1:54321';
    const health = await adminApp.request('/health', {
      headers: { Origin: origin },
    });
    expect(health.status).toBe(200);
    expect(health.headers.get('access-control-allow-origin')).toBe(origin);

    const config = await adminApp.request('/config', {
      headers: { ...AUTH, Origin: origin },
    });
    expect(config.status).toBe(200);
    expect(config.headers.get('access-control-allow-origin')).toBe(origin);
  });

  it('rejects unauthenticated config access', async () => {
    const res = await adminApp.request('/config');
    expect(res.status).toBe(401);
  });

  it('does not expose demo session endpoints outside demo mode', async () => {
    // AdminAuthGate probes /admin/session to detect demo mode. In a normal
    // deployment this must not look like an expired demo session, otherwise
    // the UI skips the ADMIN_TOKEN login and tries to create a demo sandbox.
    const res = await adminApp.request('/session', { headers: AUTH });
    expect(res.status).toBe(404);
    const body = (await res.json().catch(() => ({}))) as any;
    expect(body.code).not.toBe('demo_session_required');
  });

  it('allows same-origin admin writes (browser Origin header)', async () => {
    const res = await adminApp.request('/config', {
      method: 'PUT',
      headers: {
        ...AUTH,
        'Content-Type': 'application/json',
        Origin: 'http://localhost',
      },
      body: JSON.stringify({
        providers: {},
        text: { routing: [], userConfig: null },
      }),
    });
    expect(res.status).toBe(200);
  });

  it('drops legacy non-text modality sections on save', async () => {
    const res = await adminApp.request('/config', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providers: {},
        text: { routing: [], userConfig: null },
        image: { routing: [], userConfig: null },
        video: { routing: [], userConfig: null },
        audio: { routing: [], userConfig: null },
        mcp: { routing: [], userConfig: null },
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.config).toEqual({
      providers: {},
      text: {
        routing: [],
        userConfig: null,
        activePlan: '1',
        plans: {
          '1': { routing: [], userConfig: null },
          '2': { routing: [], userConfig: null },
          '3': { routing: [], userConfig: null },
        },
      },
    });
    expect(body.unified.gateway).not.toHaveProperty('image');
    expect(body.unified.gateway).not.toHaveProperty('video');
    expect(body.unified.gateway).not.toHaveProperty('audio');
    expect(body.unified.gateway).not.toHaveProperty('mcp');
  });

  it('round-trips multiple text routing plans and the active plan', async () => {
    const gateway = {
      providers: {
        deepseek: [
          {
            id: 'cfg-1',
            apiKey: 'sk-test',
            baseUrl: 'https://api.deepseek.com/v1',
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
      text: {
        activePlan: '2',
        plans: {
          '1': {
            routing: [
              {
                provider: 'deepseek',
                model: 'plan-one-model',
                configId: 'cfg-1',
                isPrimary: true,
              },
            ],
            userConfig: null,
          },
          '2': {
            routing: [
              {
                provider: 'deepseek',
                model: 'plan-two-model',
                configId: 'cfg-1',
                isPrimary: true,
              },
            ],
            userConfig: null,
            smartRouting: {
              enabled: true,
              roles: {
                design: {
                  provider: 'deepseek',
                  configId: 'cfg-1',
                  model: 'plan-two-model',
                },
                implement: {
                  provider: 'deepseek',
                  configId: 'cfg-1',
                  model: 'plan-two-model',
                },
              },
            },
          },
          '3': { routing: [], userConfig: null },
        },
      },
    };

    const put = await adminApp.request('/config', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify(gateway),
    });
    expect(put.status).toBe(200);
    const saved = await json(put);
    expect(saved.config.text.activePlan).toBe('2');
    expect(saved.config.text.routing[0].model).toBe('plan-two-model');
    expect(saved.config.text.plans['1'].routing[0].model).toBe(
      'plan-one-model'
    );
    expect(saved.config.text.plans['2'].smartRouting.enabled).toBe(true);
    expect(saved.config.text.plans['3'].routing).toEqual([]);

    const reload = await json(
      await adminApp.request('/config', { headers: AUTH })
    );
    expect(reload.config.text.activePlan).toBe('2');
    expect(reload.config.text.plans['1'].routing[0].model).toBe(
      'plan-one-model'
    );
    expect(reload.config.text.plans['2'].routing[0].model).toBe(
      'plan-two-model'
    );
    expect(reload.config.text.plans['2'].smartRouting.enabled).toBe(true);
  });

  it('fails closed in production when ADMIN_TOKEN is missing', async () => {
    const previousToken = process.env.ADMIN_TOKEN;
    const previousEnv = process.env.NODE_ENV;
    delete process.env.ADMIN_TOKEN;
    process.env.NODE_ENV = 'production';
    try {
      const health = await adminApp.request('/health');
      expect((await json(health)).setupRequired).toBe(true);
      const res = await adminApp.request('/config');
      expect(res.status).toBe(503);
      expect((await json(res)).code).toBe('admin_token_not_configured');
    } finally {
      process.env.ADMIN_TOKEN = previousToken;
      process.env.NODE_ENV = previousEnv;
    }
  });

  it('reads an empty config and writes a gateway document', async () => {
    const initial = await adminApp.request('/config', { headers: AUTH });
    expect(initial.status).toBe(200);
    expect((await json(initial)).existed).toBe(false);

    const gateway = {
      providers: {
        deepseek: [
          {
            id: 'cfg-1',
            apiKey: 'sk-test',
            baseUrl: 'https://api.deepseek.com/v1',
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
      text: {
        routing: [
          {
            provider: 'deepseek',
            model: 'deepseek-chat',
            configId: 'cfg-1',
            isPrimary: true,
          },
        ],
        userConfig: null,
      },
    };

    const put = await adminApp.request('/config', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify(gateway),
    });
    expect(put.status).toBe(200);
    const saved = await json(put);
    expect(saved.config.providers.deepseek[0].apiKey).toBe('sk-test');
    expect(saved.existed).toBe(true);
    expect(put.headers.get('etag')).toBeTruthy();

    const reload = await adminApp.request('/config', { headers: AUTH });
    const reloaded = await json(reload);
    expect(reloaded.config.providers.deepseek[0].apiKey).toBe('sk-test');
  });

  it('rejects unsafe provider URLs unless explicitly allowed', async () => {
    const res = await adminApp.request('/config', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providers: {
          openai: [
            {
              id: 'local',
              apiKey: 'sk-test',
              baseUrl: 'http://127.0.0.1:11434/v1',
            },
          ],
        },
        text: { routing: [], userConfig: null },
      }),
    });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('unsafe_provider_url');
  });

  it('preserves smartRouting config through saves and reads', async () => {
    const smartRouting = {
      enabled: true,
      roles: {
        design: {
          provider: 'deepseek',
          configId: 'cfg-1',
          model: 'deepseek-reasoner',
        },
        implement: {
          provider: 'deepseek',
          configId: 'cfg-1',
          model: 'deepseek-chat',
        },
      },
      guidance: { lazyPlan: false, maxDesignCallsPerSession: 3 },
      defaultMode: 'smart',
    };
    const gateway = {
      providers: {
        deepseek: [
          {
            id: 'cfg-1',
            apiKey: 'sk-test',
            baseUrl: 'https://api.deepseek.com/v1',
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
      text: {
        routing: [
          {
            provider: 'deepseek',
            model: 'deepseek-chat',
            configId: 'cfg-1',
            isPrimary: true,
          },
        ],
        userConfig: null,
        smartRouting,
      },
    };

    const put = await adminApp.request('/config', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify(gateway),
    });
    expect(put.status).toBe(200);
    const saved = await json(put);
    expect(saved.config.text.smartRouting).toEqual(smartRouting);

    const reload = await adminApp.request('/config', { headers: AUTH });
    const reloaded = await json(reload);
    expect(reloaded.config.text.smartRouting).toEqual(smartRouting);

    // Invalid smart routing shape is rejected.
    const invalid = await adminApp.request('/config', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...gateway,
        text: {
          ...gateway.text,
          smartRouting: {
            enabled: 'yes',
          },
        },
      }),
    });
    expect(invalid.status).toBe(400);
    expect((await json(invalid)).code).toBe('invalid_config');
  });

  it('accepts a list of fallback models per smart routing role', async () => {
    const gateway = {
      providers: {
        deepseek: [
          {
            id: 'cfg-1',
            apiKey: 'sk-test',
            baseUrl: 'https://api.deepseek.com/v1',
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
      text: {
        routing: [],
        userConfig: null,
        smartRouting: {
          enabled: true,
          roles: {
            design: [
              {
                provider: 'deepseek',
                configId: 'cfg-1',
                model: 'deepseek-reasoner',
              },
              {
                provider: 'deepseek',
                configId: 'cfg-1',
                model: 'deepseek-chat',
              },
            ],
            implement: [
              {
                provider: 'deepseek',
                configId: 'cfg-1',
                model: 'deepseek-chat',
              },
            ],
          },
        },
      },
    };

    const put = await adminApp.request('/config', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify(gateway),
    });
    expect(put.status).toBe(200);
    const saved = await json(put);
    expect(saved.config.text.smartRouting.roles.design).toHaveLength(2);
    expect(saved.config.text.smartRouting.roles.implement).toHaveLength(1);

    const emptyRole = await adminApp.request('/config', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...gateway,
        text: {
          ...gateway.text,
          smartRouting: {
            enabled: true,
            roles: { design: [], implement: [] },
          },
        },
      }),
    });
    expect(emptyRole.status).toBe(400);
  });

  it('removes config import/export endpoints', async () => {
    const exported = await adminApp.request('/config/export', {
      headers: AUTH,
    });
    expect(exported.status).toBe(404);
    const imported = await adminApp.request('/config/import', {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(imported.status).toBe(404);
    const exportedFile = await adminApp.request('/config/export-file', {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(exportedFile.status).toBe(404);
  });

  it('reports the effective admin token source', async () => {
    const res = await adminApp.request('/admin-token', {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.configured).toBe(true);
    expect(body.source).toBe('env');
    expect(body.masked).toBe('test***oken');
    expect(body.token).toBe('test-admin-token');
  });

  it('updates admin_token and authenticates with the new token', async () => {
    const put = await adminApp.request('/admin-token', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'new-admin-token' }),
    });
    expect(put.status).toBe(200);
    const saved = await json(put);
    expect(saved.ok).toBe(true);
    expect(saved.source).toBe('config');
    expect(saved.masked).toBe('new-***oken');
    expect(saved.token).toBe('new-admin-token');

    const oldToken = await adminApp.request('/config', { headers: AUTH });
    expect(oldToken.status).toBe(401);

    const freshHeaders = { Authorization: 'Bearer new-admin-token' };
    const reload = await adminApp.request('/config', { headers: freshHeaders });
    expect(reload.status).toBe(200);
    const reloaded = await json(reload);
    expect(reloaded.unified.settings.admin_token).toBeUndefined();

    const info = await adminApp.request('/admin-token', {
      headers: freshHeaders,
    });
    const infoBody = await json(info);
    expect(infoBody.source).toBe('config');
    expect(infoBody.masked).toBe('new-***oken');
  });

  it('reads and updates the server port setting', async () => {
    const initial = await adminApp.request('/server', { headers: AUTH });
    expect(initial.status).toBe(200);
    expect((await json(initial)).port).toBe(8700);

    const put = await adminApp.request('/server', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: 8787 }),
    });
    expect(put.status).toBe(200);
    const saved = await json(put);
    expect(saved.port).toBe(8787);
    expect(saved.restartRequired).toBe(true);

    const reload = await adminApp.request('/server', { headers: AUTH });
    expect((await json(reload)).port).toBe(8787);

    for (const invalidPort of [0, 70000, 'abc', 1.5]) {
      const invalid = await adminApp.request('/server', {
        method: 'PUT',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ port: invalidPort }),
      });
      expect(invalid.status).toBe(400);
      expect((await json(invalid)).code).toBe('invalid_port');
    }
  });

  it('skips admin auth on desktop even when a token is stored', async () => {
    const storeToken = await adminApp.request('/admin-token', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'desktop-hidden-token' }),
    });
    expect(storeToken.status).toBe(200);

    process.argv.push('--desktop');
    try {
      const config = await adminApp.request('/config');
      expect(config.status).toBe(200);
      const health = await json(
        await adminApp.request('/health')
      );
      expect(health.authRequired).toBe(false);
      expect(health.setupRequired).toBe(false);
    } finally {
      const idx = process.argv.lastIndexOf('--desktop');
      if (idx >= 0) process.argv.splice(idx, 1);
    }
  });

  it('reads and updates the gateway api key setting', async () => {
    const previous = process.env.GATEWAY_API_KEY;
    process.env.GATEWAY_API_KEY = 'env-gateway-key';
    try {
      const initial = await adminApp.request('/gateway-key', {
        headers: AUTH,
      });
      expect(initial.status).toBe(200);
      const initialBody = await json(initial);
      expect(initialBody.configured).toBe(true);
      expect(initialBody.source).toBe('env');
      expect(initialBody.token).toBe('env-gateway-key');

      const put = await adminApp.request('/gateway-key', {
        method: 'PUT',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'new-gateway-key' }),
      });
      expect(put.status).toBe(200);
      const saved = await json(put);
      expect(saved.source).toBe('config');
      expect(saved.token).toBe('new-gateway-key');
      expect(await resolveGatewayKeyList()).toEqual(['new-gateway-key']);

      const empty = await adminApp.request('/gateway-key', {
        method: 'PUT',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: '   ' }),
      });
      expect(empty.status).toBe(400);
      expect((await json(empty)).code).toBe('invalid_gateway_key');
    } finally {
      if (previous === undefined) delete process.env.GATEWAY_API_KEY;
      else process.env.GATEWAY_API_KEY = previous;
    }
  });

  it('rejects an empty admin_token', async () => {
    const res = await adminApp.request('/admin-token', {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: '   ' }),
    });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('invalid_admin_token');
  });

  it('falls back to the provider default URL for OpenCode connectivity test', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ object: 'list', data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    try {
      const res = await adminApp.request(
        '/providers/opencode/test-connectivity',
        {
          method: 'POST',
          headers: { ...AUTH, 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: 'oc_sk_test' }),
        }
      );
      expect(res.status).toBe(200);
      expect((await json(res)).ok).toBe(true);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(String(url)).toBe(
        'https://opencode.ai/inference/go/openai/v1/models'
      );
      const headers = init.headers as Record<string, string>;
      expect(headers['x-opencode-session']).toMatch(/^ses_/);
      expect(headers.Authorization).toBe('Bearer oc_sk_test');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('maps a stale If-Match to 409', async () => {
    const first = await adminApp.request('/config', { headers: AUTH });
    const version = (await json(first)).version;

    const put = await adminApp.request('/config', {
      method: 'PUT',
      headers: {
        ...AUTH,
        'Content-Type': 'application/json',
        'If-Match': `"${version}"`,
      },
      body: JSON.stringify({
        providers: {},
        text: { routing: [], userConfig: null },
      }),
    });
    expect(put.status).toBe(200);

    const stale = await adminApp.request('/config', {
      method: 'PUT',
      headers: {
        ...AUTH,
        'Content-Type': 'application/json',
        'If-Match': `"${version}"`,
      },
      body: JSON.stringify({
        providers: {},
        text: { routing: [], userConfig: null },
      }),
    });
    expect(stale.status).toBe(409);
  });
});
