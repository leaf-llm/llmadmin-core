process.env.NODE_ENV = 'test';

jest.mock('jose', () => ({
  jwtVerify: jest.fn(),
  importJWK: jest.fn(),
}));

import app from '../../index';
import { replaceConfig, resetConfigStore } from '../../storage';
import { MemoryConfigStore } from '../../storage/adapters/memoryConfigStore';
import { smartRouterSessions } from './sessionStore';

type FetchCall = {
  url: string;
  body: any;
};

const realFetch = global.fetch;

function makeConfig(smartOverrides: Record<string, any> = {}) {
  return {
    settings: {
      plugins_enabled: ['default'],
      credentials: {},
      cache: false,
      integrations: [],
      default_hooks: [],
      presets_enabled: {},
    },
    gateway: {
      providers: {
        deepseek: [
          {
            id: 'design-cfg',
            apiKey: 'sk-design',
            baseUrl: 'https://design.mock/v1',
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'impl-cfg',
            apiKey: 'sk-impl',
            baseUrl: 'https://implement.mock/v1',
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
            design: {
              provider: 'deepseek',
              configId: 'design-cfg',
              model: 'design-model',
            },
            implement: {
              provider: 'deepseek',
              configId: 'impl-cfg',
              model: 'implement-model',
            },
          },
          guidance: {
            lazyPlan: true,
            maxDesignCallsPerSession: 5,
            escalateAfterFailures: 2,
          },
          ...smartOverrides,
        },
      },
      image: { routing: [], userConfig: null },
      video: { routing: [], userConfig: null },
      audio: { routing: [], userConfig: null },
      mcp: { routing: [], userConfig: null },
    },
    server: { port: 8700, headless: false },
  };
}

function openAiResponse(content: string, model = 'mock') {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-mock',
      object: 'chat.completion',
      created: 1,
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }
  );
}

function installMockFetch(calls: FetchCall[]) {
  const mock = jest.fn(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url;
    let body: any = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // keep raw body
      }
    }
    calls.push({ url, body });

    if (String(url).includes('design.mock')) {
      if (body?.stream) {
        const payload = [
          'data: {"id":"d1","object":"chat.completion.chunk","created":1,"model":"design-model","choices":[{"index":0,"delta":{"role":"assistant","content":"<llmadmin-plan>"},"finish_reason":null}]}',
          'data: {"id":"d1","object":"chat.completion.chunk","created":1,"model":"design-model","choices":[{"index":0,"delta":{"content":"1. change src/a.ts\\n2. run tests"},"finish_reason":null}]}',
          'data: {"id":"d1","object":"chat.completion.chunk","created":1,"model":"design-model","choices":[{"index":0,"delta":{"content":"</llmadmin-plan>"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8}}',
          'data: [DONE]',
          '',
        ].join('\n\n');
        return new Response(payload, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return openAiResponse(
        'Here is the design.\n<llmadmin-plan>1. change src/a.ts\n2. run tests</llmadmin-plan>',
        body?.model
      );
    }
    if (body?.model === 'classifier-model') {
      const prompt = Array.isArray(body?.messages)
        ? body.messages.map((m: any) => String(m.content ?? '')).join('\n')
        : '';
      return openAiResponse(
        prompt.includes('PICK_ALPHA')
          ? '{"phase":"design"}'
          : '{"phase":"implement"}',
        body.model
      );
    }
    if (body?.model === 'bad-model') {
      return new Response(
        JSON.stringify({
          error: { message: 'upstream overloaded', type: 'server_error' },
        }),
        {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }
      );
    }
    return openAiResponse('implemented', body?.model);
  });
  global.fetch = mock as any;
  return mock;
}

async function post(
  path: string,
  body: any,
  headers: Record<string, string> = {}
) {
  return app.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe('smart routing HTTP integration', () => {
  let calls: FetchCall[];

  beforeEach(async () => {
    resetConfigStore(new MemoryConfigStore());
    smartRouterSessions.reset();
    calls = [];
    await replaceConfig(makeConfig());
    installMockFetch(calls);
  });

  afterAll(() => {
    global.fetch = realFetch;
  });

  it('explicit design then explicit implement injects the stored plan with no hidden calls', async () => {
    const design = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [{ role: 'user', content: 'Design a billing feature' }],
      },
      {
        'x-llmadmin-task-mode': 'design',
        'x-llmadmin-session-id': 'session-explicit',
      }
    );
    expect(design.status).toBe(200);
    expect(design.headers.get('x-llmadmin-mode')).toBe('design');
    expect(design.headers.get('x-llmadmin-phase')).toBe('design');
    expect(design.headers.get('x-llmadmin-plan-version')).toBe('1');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('design.mock');
    expect(calls[0].body.model).toBe('design-model');

    const implement = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [
          { role: 'user', content: 'Design a billing feature' },
          {
            role: 'assistant',
            content:
              'Here is the design.\n<llmadmin-plan>1. change src/a.ts\n2. run tests</llmadmin-plan>',
          },
          { role: 'user', content: 'Implement it' },
        ],
      },
      {
        'x-llmadmin-task-mode': 'implement',
        'x-llmadmin-session-id': 'session-explicit',
      }
    );
    expect(implement.status).toBe(200);
    expect(implement.headers.get('x-llmadmin-mode')).toBe('implement');
    expect(implement.headers.get('x-llmadmin-phase')).toBe('implement');
    expect(implement.headers.get('x-llmadmin-hidden-design-calls')).toBe('0');
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain('implement.mock');
    expect(calls[1].body.model).toBe('implement-model');
    // The visible design response is already in conversation history, so the
    // gateway must not inject the same plan a second time.
    expect(
      calls[1].body.messages.some(
        (m: any) =>
          typeof m.content === 'string' &&
          m.content.includes('[llmadmin:execution-plan')
      )
    ).toBe(false);
    expect(
      calls[1].body.messages.some(
        (m: any) =>
          typeof m.content === 'string' &&
          m.content.includes('change src/a.ts')
      )
    ).toBe(true);
  });

  it('injects the stored plan when the client history no longer contains it', async () => {
    const design = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [{ role: 'user', content: 'Design a billing feature' }],
      },
      {
        'x-llmadmin-task-mode': 'design',
        'x-llmadmin-session-id': 'session-history-lost',
      }
    );
    expect(design.status).toBe(200);

    // Simulate context compaction: the plan is stored in the session, but the
    // echoed history only has a short summary.
    const implement = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [
          { role: 'user', content: 'Design a billing feature' },
          { role: 'assistant', content: 'Summary only.' },
          { role: 'user', content: 'Implement it' },
        ],
      },
      {
        'x-llmadmin-task-mode': 'implement',
        'x-llmadmin-session-id': 'session-history-lost',
      }
    );
    expect(implement.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(
      calls[1].body.messages.some(
        (m: any) =>
          typeof m.content === 'string' &&
          m.content.includes('[llmadmin:execution-plan v1]') &&
          m.content.includes('change src/a.ts')
      )
    ).toBe(true);
  });

  it('explicit implement without a plan makes exactly one upstream call and never calls design', async () => {
    const res = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [
          { role: 'user', content: 'fix the bug' },
          { role: 'tool', content: 'Error: tests failed' },
        ],
      },
      {
        'x-llmadmin-task-mode': 'implement',
        'x-llmadmin-session-id': 'session-implement-only',
      }
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('implement.mock');
    expect(calls[0].body.model).toBe('implement-model');
    expect(calls[0].body.messages).toHaveLength(2);
    expect(res.headers.get('x-llmadmin-hidden-design-calls')).toBe('0');
  });

  it('smart mode lazily generates a hidden plan and later escalates after repeated failures', async () => {
    const tools = [
      { type: 'function', function: { name: 'edit_file', parameters: {} } },
    ];
    const first = await post(
      '/v1/chat/completions',
      {
        model: 'llmadmin-smart',
        tools,
        messages: [{ role: 'user', content: 'implement feature X' }],
      },
      { 'x-llmadmin-session-id': 'session-smart' }
    );
    expect(first.status).toBe(200);
    expect(first.headers.get('x-llmadmin-mode')).toBe('smart');
    expect(first.headers.get('x-llmadmin-phase')).toBe('implement');
    expect(first.headers.get('x-llmadmin-hidden-design-calls')).toBe('1');
    expect(first.headers.get('x-llmadmin-plan-version')).toBe('1');
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain('design.mock');
    expect(calls[0].body.model).toBe('design-model');
    expect(calls[0].body.stream).toBe(false);
    expect(calls[0].body.tools).toBeUndefined();
    expect(calls[1].body.model).toBe('implement-model');
    expect(
      calls[1].body.messages.some(
        (m: any) =>
          typeof m.content === 'string' &&
          m.content.includes('[llmadmin:execution-plan v1]')
      )
    ).toBe(true);

    // First failure is below threshold: implement only.
    const second = await post(
      '/v1/chat/completions',
      {
        model: 'llmadmin-smart',
        tools,
        messages: [
          { role: 'user', content: 'implement feature X' },
          { role: 'assistant', content: 'editing' },
          { role: 'tool', content: 'Error: tests failed' },
        ],
      },
      { 'x-llmadmin-session-id': 'session-smart' }
    );
    expect(second.headers.get('x-llmadmin-escalated')).toBeNull();
    expect(calls).toHaveLength(3);

    // Second consecutive failure triggers a hidden revision plan.
    const third = await post(
      '/v1/chat/completions',
      {
        model: 'llmadmin-smart',
        tools,
        messages: [
          { role: 'user', content: 'implement feature X' },
          { role: 'assistant', content: 'editing' },
          { role: 'tool', content: 'Error: tests failed again' },
        ],
      },
      { 'x-llmadmin-session-id': 'session-smart' }
    );
    expect(third.status).toBe(200);
    expect(third.headers.get('x-llmadmin-escalated')).toBe('true');
    expect(third.headers.get('x-llmadmin-hidden-design-calls')).toBe('2');
    expect(third.headers.get('x-llmadmin-plan-version')).toBe('2');
    expect(calls).toHaveLength(5);
    expect(calls[3].url).toContain('design.mock');
    expect(calls[3].body.messages.some((m: any) => String(m.content).includes('Previous plan'))).toBe(true);
    expect(calls[4].body.model).toBe('implement-model');
    expect(
      calls[4].body.messages.some(
        (m: any) =>
          typeof m.content === 'string' &&
          m.content.includes('[llmadmin:execution-plan v2]')
      )
    ).toBe(true);
  });

  it('captures plans from a streaming design response', async () => {
    const design = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        stream: true,
        messages: [{ role: 'user', content: 'Plan the change' }],
      },
      {
        'x-llmadmin-task-mode': 'design',
        'x-llmadmin-session-id': 'session-stream',
      }
    );
    expect(design.status).toBe(200);
    const text = await design.text();
    expect(text).toContain('data:');
    // Give the stream's cancel/flush microtasks a tick to persist the plan.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const implement = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [
          { role: 'user', content: 'Plan the change' },
          { role: 'assistant', content: 'Summary only.' },
          { role: 'user', content: 'Implement it' },
        ],
      },
      {
        'x-llmadmin-task-mode': 'implement',
        'x-llmadmin-session-id': 'session-stream',
      }
    );
    expect(implement.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(
      calls[1].body.messages.some(
        (m: any) =>
          typeof m.content === 'string' &&
          m.content.includes('change src/a.ts')
      )
    ).toBe(true);
  });

  it('falls back through multiple implement models on retryable upstream errors', async () => {
    await replaceConfig(
      makeConfig({
        roles: {
          design: {
            provider: 'deepseek',
            configId: 'design-cfg',
            model: 'design-model',
          },
          implement: [
            {
              provider: 'deepseek',
              configId: 'impl-cfg',
              model: 'bad-model',
            },
            {
              provider: 'deepseek',
              configId: 'impl-cfg',
              model: 'implement-model',
            },
          ],
        },
      })
    );
    const res = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [{ role: 'user', content: 'implement it' }],
      },
      {
        'x-llmadmin-task-mode': 'implement',
        'x-llmadmin-session-id': 'session-fallback',
      }
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.model).toBe('implement-model');
    expect(calls).toHaveLength(2);
    expect(calls[0].body.model).toBe('bad-model');
    expect(calls[1].body.model).toBe('implement-model');
  });

  it('uses the configured classifier model for ambiguous smart requests', async () => {
    await replaceConfig(
      makeConfig({
        roles: {
          design: {
            provider: 'deepseek',
            configId: 'design-cfg',
            model: 'design-model',
          },
          implement: {
            provider: 'deepseek',
            configId: 'impl-cfg',
            model: 'implement-model',
          },
          classifier: {
            provider: 'deepseek',
            configId: 'impl-cfg',
            model: 'classifier-model',
          },
        },
      })
    );

    const designRes = await post(
      '/v1/chat/completions',
      {
        model: 'llmadmin-smart',
        messages: [
          { role: 'user', content: 'PICK_ALPHA let us talk about this' },
        ],
      },
      { 'x-llmadmin-session-id': 'session-classifier-design' }
    );
    expect(designRes.status).toBe(200);
    expect(designRes.headers.get('x-llmadmin-phase')).toBe('design');
    expect(calls).toHaveLength(2);
    expect(calls[0].body.model).toBe('classifier-model');
    expect(calls[0].body.stream).toBe(false);
    expect(calls[1].body.model).toBe('design-model');
    expect(((await designRes.json()) as any).model).toBe('design-model');

    const implementRes = await post(
      '/v1/chat/completions',
      {
        model: 'llmadmin-smart',
        messages: [
          {
            role: 'user',
            content: 'PICK_BETA 请实现这个需求',
          },
        ],
      },
      { 'x-llmadmin-session-id': 'session-classifier-implement' }
    );
    expect(implementRes.status).toBe(200);
    expect(implementRes.headers.get('x-llmadmin-phase')).toBe('implement');
    expect(implementRes.headers.get('x-llmadmin-hidden-design-calls')).toBe(
      '1'
    );
    expect(((await implementRes.json()) as any).model).toBe(
      'implement-model'
    );
    expect(calls.slice(2).map((c) => c.body.model)).toEqual([
      'classifier-model',
      'design-model',
      'implement-model',
    ]);
  });

  it('skips hidden design planning for trivial smart chat requests', async () => {
    const res = await post(
      '/v1/chat/completions',
      {
        model: 'llmadmin-smart',
        messages: [{ role: 'user', content: 'hello' }],
      },
      { 'x-llmadmin-session-id': 'session-trivial' }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-llmadmin-phase')).toBe('implement');
    expect(res.headers.get('x-llmadmin-hidden-design-calls')).toBe('0');
    expect(res.headers.get('x-llmadmin-plan-version')).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].body.model).toBe('implement-model');
  });

  it('drops the previous plan when the same session starts a new task', async () => {
    const design = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [{ role: 'user', content: 'Design task A' }],
      },
      {
        'x-llmadmin-task-mode': 'design',
        'x-llmadmin-session-id': 'session-reused',
      }
    );
    expect(design.status).toBe(200);
    expect(design.headers.get('x-llmadmin-plan-version')).toBe('1');

    const implement = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [{ role: 'user', content: 'New unrelated task B' }],
      },
      {
        'x-llmadmin-task-mode': 'implement',
        'x-llmadmin-session-id': 'session-reused',
      }
    );
    expect(implement.status).toBe(200);
    expect(implement.headers.get('x-llmadmin-plan-version')).toBeNull();
    expect(calls).toHaveLength(2);
    expect(
      calls[1].body.messages.some(
        (m: any) =>
          typeof m.content === 'string' &&
          m.content.includes('[llmadmin:execution-plan')
      )
    ).toBe(false);
  });

  it('rejects unknown task mode headers with a 400', async () => {
    const res = await post(
      '/v1/chat/completions',
      {
        model: 'any-model',
        messages: [{ role: 'user', content: 'hi' }],
      },
      { 'x-llmadmin-task-mode': 'turbo' }
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.message).toContain('Invalid x-llmadmin-task-mode');
    expect(calls).toHaveLength(0);
  });

  it('degrades smart lazy planning when the hidden design budget is exhausted', async () => {
    await replaceConfig(
      makeConfig({
        guidance: {
          lazyPlan: true,
          maxDesignCallsPerSession: 0,
        },
      })
    );
    const res = await post(
      '/v1/chat/completions',
      {
        model: 'llmadmin-smart',
        tools: [
          { type: 'function', function: { name: 'edit_file', parameters: {} } },
        ],
        messages: [{ role: 'user', content: 'implement feature X' }],
      },
      { 'x-llmadmin-session-id': 'session-budget' }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-llmadmin-degraded')).toBe('true');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('implement.mock');
  });
});
