export const TEXT_PLAN_IDS = ['1', '2', '3'] as const;

export type TextPlanId = (typeof TEXT_PLAN_IDS)[number];

export const DEFAULT_TEXT_PLAN_ID: TextPlanId = '1';

export type TextPlanConfig = {
  routing: any[];
  userConfig: Record<string, unknown> | null;
  smartRouting?: Record<string, unknown>;
};

export type TextPlansState = {
  activePlan: TextPlanId;
  plans: Record<TextPlanId, TextPlanConfig>;
};

export type UiTextCategoryConfig = TextPlanConfig & {
  activePlan: TextPlanId;
  plans: Record<TextPlanId, TextPlanConfig>;
};

function createEmptyPlan(): TextPlanConfig {
  return { routing: [], userConfig: null };
}

function normalizePlan(value: unknown): TextPlanConfig {
  const source =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};
  const plan: TextPlanConfig = {
    routing: Array.isArray(source.routing) ? source.routing : [],
    userConfig:
      source.userConfig &&
      typeof source.userConfig === 'object' &&
      !Array.isArray(source.userConfig)
        ? source.userConfig
        : null,
  };
  if (
    source.smartRouting &&
    typeof source.smartRouting === 'object' &&
    !Array.isArray(source.smartRouting)
  ) {
    plan.smartRouting = source.smartRouting;
  }
  return plan;
}

function toPlanId(value: unknown): TextPlanId {
  return typeof value === 'string' &&
    (TEXT_PLAN_IDS as readonly string[]).includes(value)
    ? (value as TextPlanId)
    : DEFAULT_TEXT_PLAN_ID;
}

/**
 * Normalizes both the legacy flat `gateway.text` shape and the multi-plan
 * shape (`{ activePlan, plans }`) into three independent routing plans.
 * Providers stay global; each plan only stores routing/userConfig/smartRouting.
 */
export function normalizeTextPlans(value: unknown): TextPlansState {
  const source =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};
  const rawPlans =
    source.plans &&
    typeof source.plans === 'object' &&
    !Array.isArray(source.plans)
      ? (source.plans as Record<string, unknown>)
      : null;

  const plans = {} as Record<TextPlanId, TextPlanConfig>;
  for (const id of TEXT_PLAN_IDS) {
    if (rawPlans && Object.prototype.hasOwnProperty.call(rawPlans, id)) {
      plans[id] = normalizePlan(rawPlans[id]);
    } else if (!rawPlans && id === DEFAULT_TEXT_PLAN_ID) {
      plans[id] = normalizePlan(source);
    } else {
      plans[id] = createEmptyPlan();
    }
  }

  return { activePlan: toPlanId(source.activePlan), plans };
}

export function buildUiTextCategory(value: unknown): UiTextCategoryConfig {
  const { activePlan, plans } = normalizeTextPlans(value);
  return {
    ...plans[activePlan],
    activePlan,
    plans,
  };
}

export function getActiveTextPlan(gateway: any): TextPlanConfig {
  const { activePlan, plans } = normalizeTextPlans(gateway?.text);
  return plans[activePlan];
}
