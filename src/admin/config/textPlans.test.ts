import {
  buildUiTextCategory,
  getActiveTextPlan,
  normalizeTextPlans,
} from './textPlans';

describe('text routing plans', () => {
  it('migrates legacy flat text config into plan 1', () => {
    const routing = [
      {
        provider: 'deepseek',
        model: 'deepseek-chat',
        configId: 'cfg-1',
        isPrimary: true,
      },
    ];
    const state = normalizeTextPlans({ routing, userConfig: null });
    expect(state.activePlan).toBe('1');
    expect(state.plans['1'].routing).toEqual(routing);
    expect(state.plans['2'].routing).toEqual([]);
    expect(state.plans['3'].routing).toEqual([]);
  });

  it('resolves the active plan from a multi-plan gateway', () => {
    const gateway = {
      text: {
        activePlan: '3',
        plans: {
          '1': { routing: [], userConfig: null },
          '2': {
            routing: [],
            userConfig: null,
            smartRouting: { enabled: true },
          },
          '3': {
            routing: [
              {
                provider: 'deepseek',
                model: 'plan-three-model',
                configId: 'cfg-1',
                isPrimary: true,
              },
            ],
            userConfig: { strategy: { mode: 'fallback' } },
          },
        },
      },
    };
    const state = normalizeTextPlans(gateway.text);
    expect(state.activePlan).toBe('3');
    expect(state.plans['2'].smartRouting).toEqual({ enabled: true });
    expect(getActiveTextPlan(gateway).routing[0].model).toBe(
      'plan-three-model'
    );
    const ui = buildUiTextCategory(gateway.text);
    expect(ui.activePlan).toBe('3');
    expect(ui.routing[0].model).toBe('plan-three-model');
    expect(ui.plans['2'].smartRouting).toEqual({ enabled: true });
  });

  it('falls back to plan 1 for an unknown active plan', () => {
    const state = normalizeTextPlans({
      activePlan: '9',
      plans: {
        '1': { routing: [], userConfig: null },
        '2': { routing: [], userConfig: null },
      },
    });
    expect(state.activePlan).toBe('1');
    expect(state.plans['3'].routing).toEqual([]);
  });
});
