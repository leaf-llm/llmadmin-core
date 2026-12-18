import {
  buildRoleTargets,
  normalizeRoleRefs,
  resolveTaskMode,
} from './index';

const gateway = {
  providers: {
    deepseek: [
      {
        id: 'cfg-a',
        apiKey: 'sk-a',
        baseUrl: 'https://a.mock/v1',
      },
    ],
    'openai-compatible': [
      {
        id: 'cfg-b',
        apiKey: 'sk-b',
        baseUrl: 'https://b.mock/v1',
      },
    ],
  },
};

describe('smart routing virtual models', () => {
  it('only exposes the smart virtual model alias', () => {
    const cfg = {
      enabled: true,
      defaultMode: 'legacy' as const,
    };
    expect(resolveTaskMode(cfg, { model: 'llmadmin-smart' }, {})).toBe('smart');
    expect(resolveTaskMode(cfg, { model: 'llmadmin-design' }, {})).toBeNull();
    expect(
      resolveTaskMode(cfg, { model: 'llmadmin-implement' }, {})
    ).toBeNull();
    // Explicit task-mode headers still work.
    expect(
      resolveTaskMode(cfg, { model: 'anything' }, {
        'x-llmadmin-task-mode': 'design',
      })
    ).toBe('design');
    expect(
      resolveTaskMode(cfg, { model: 'anything' }, {
        'x-llmadmin-task-mode': 'implement',
      })
    ).toBe('implement');
    expect(
      resolveTaskMode(
        { enabled: true, virtualModels: { smart: 'my-smart' } },
        { model: 'my-smart' },
        {}
      )
    ).toBe('smart');
  });
});

describe('smart routing role fallback targets', () => {
  it('normalizes a single model ref and a list of refs', () => {
    const single = { provider: 'deepseek', configId: 'cfg-a', model: 'm1' };
    expect(normalizeRoleRefs(single)).toEqual([single]);
    expect(
      normalizeRoleRefs([
        single,
        { provider: 'openai-compatible', configId: 'cfg-b', model: 'm2' },
      ])
    ).toHaveLength(2);
    expect(normalizeRoleRefs(undefined)).toEqual([]);
    // Incomplete refs are ignored.
    expect(
      normalizeRoleRefs([
        { provider: '', configId: '', model: '' },
        single,
      ])
    ).toEqual([single]);
  });

  it('builds a fallback strategy target for multiple role models', () => {
    const group = buildRoleTargets(
      gateway,
      [
        { provider: 'deepseek', configId: 'cfg-a', model: 'cheap-a' },
        { provider: 'openai-compatible', configId: 'cfg-b', model: 'cheap-b' },
      ],
      'implement'
    ) as any;

    expect(group.strategy.mode).toBe('fallback');
    expect(group.targets).toHaveLength(2);
    expect(group.targets[0].overrideParams.model).toBe('cheap-a');
    expect(group.targets[0].provider).toBe('deepseek');
    expect(group.targets[1].overrideParams.model).toBe('cheap-b');
    expect(group.targets[1].provider).toBe('openai');
    expect(group.targets[0].customHost).toBe('https://a.mock/v1');
    expect(group.targets[1].apiKey).toBe('sk-b');
  });

  it('returns a single target when only one role model is configured', () => {
    const target = buildRoleTargets(
      gateway,
      { provider: 'deepseek', configId: 'cfg-a', model: 'cheap-a' },
      'implement'
    ) as any;
    expect(target.strategy).toBeUndefined();
    expect(target.provider).toBe('deepseek');
    expect(target.overrideParams.model).toBe('cheap-a');
  });

  it('throws when the role has no valid model refs', () => {
    expect(() => buildRoleTargets(gateway, [], 'design')).toThrow(
      /design model role is not configured/
    );
  });
});
