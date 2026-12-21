import OpenCodeAPIConfig, {
  OPENCODE_DEFAULT_BASE_URL,
  resolveOpenCodeSessionId,
} from './api';

describe('OpenCode provider API config', () => {
  it('uses the OpenCode Go OpenAI-compatible base URL by default', () => {
    expect(
      OpenCodeAPIConfig.getBaseURL({
        providerOptions: { provider: 'opencode' } as any,
        c: {} as any,
        gatewayRequestURL: '/v1/chat/completions',
      })
    ).toBe(OPENCODE_DEFAULT_BASE_URL);
  });

  it('honors a custom base URL', () => {
    expect(
      OpenCodeAPIConfig.getBaseURL({
        providerOptions: {
          customHost: 'https://opencode.ai/inference/openai/v1',
        } as any,
        c: {} as any,
        gatewayRequestURL: '/v1/chat/completions',
      })
    ).toBe('https://opencode.ai/inference/openai/v1');
  });

  it('derives a stable session id from the first user message', async () => {
    const body = {
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Build a README' }],
    };
    const first = await resolveOpenCodeSessionId('oc_sk_test', body);
    const second = await resolveOpenCodeSessionId('oc_sk_test', {
      ...body,
      messages: [
        ...body.messages,
        { role: 'assistant', content: 'Sure' },
      ],
    });
    expect(first).toMatch(/^ses_[a-f0-9]{32}$/);
    expect(second).toBe(first);
    const other = await resolveOpenCodeSessionId('oc_sk_test', {
      messages: [{ role: 'user', content: 'Another task' }],
    });
    expect(other).not.toBe(first);
  });

  it('uses metadata session id or forwarded x-opencode-session', async () => {
    await expect(
      resolveOpenCodeSessionId('oc_sk_test', {
        metadata: { session_id: 'ses_metadata' },
        messages: [{ role: 'user', content: 'hi' }],
      })
    ).resolves.toBe('ses_metadata');
    await expect(
      resolveOpenCodeSessionId(
        'oc_sk_test',
        { messages: [{ role: 'user', content: 'hi' }] },
        'ses_forwarded'
      )
    ).resolves.toBe('ses_forwarded');
  });

  it('injects Authorization and x-opencode-session headers', async () => {
    const headers = await OpenCodeAPIConfig.headers({
      c: {
        req: {
          header: (name: string) =>
            name.toLowerCase() === 'x-opencode-session' ? 'ses_client' : '',
        },
      } as any,
      providerOptions: { apiKey: 'oc_sk_test' } as any,
      fn: 'chatComplete',
      transformedRequestBody: {},
      transformedRequestUrl: OPENCODE_DEFAULT_BASE_URL + '/chat/completions',
      gatewayRequestBody: {
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hello' }],
      },
    });
    expect(headers.Authorization).toBe('Bearer oc_sk_test');
    expect(headers['x-opencode-session']).toBe('ses_client');
    expect(headers['user-agent']).toBe('llmadmin-gateway');
  });
});
