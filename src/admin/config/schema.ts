import { z } from 'zod';

const shortString = z.string().max(20_000);

const providerConfigSchema = z
  .object({
    id: z.string().min(1).max(200),
    apiKey: shortString.optional(),
    baseUrl: shortString.optional(),
    baseUrlAnthropic: shortString.optional(),
    lastSyncedAt: z.string().max(100).optional(),
    remark: z.string().max(500).optional(),
    apiFormat: z.enum(['openai', 'anthropic']).optional(),
  })
  .passthrough();

const routingEntrySchema = z
  .object({
    provider: z.string().min(1).max(200),
    model: z.string().min(1).max(500),
    configId: z.string().max(200).optional(),
    isPrimary: z.boolean().optional(),
  })
  .passthrough();

const userConfigSchema = z
  .unknown()
  .refine(
    (value) =>
      value === null ||
      (typeof value === 'object' && !Array.isArray(value)),
    { message: 'userConfig must be an object or null' }
  );

const smartRoutingModelRefSchema = z
  .object({
    provider: z.string().min(1).max(200),
    configId: z.string().max(200).optional(),
    model: z.string().min(1).max(500),
  })
  .passthrough();

const smartRoutingRoleSchema = z.union([
  smartRoutingModelRefSchema,
  z.array(smartRoutingModelRefSchema).min(1).max(50),
]);

const smartRoutingSchema = z
  .object({
    enabled: z.boolean().optional(),
    roles: z
      .object({
        design: smartRoutingRoleSchema.optional(),
        implement: smartRoutingRoleSchema.optional(),
        classifier: smartRoutingRoleSchema.optional(),
      })
      .passthrough()
      .optional(),
    virtualModels: z
      .object({
        smart: z.string().min(1).max(200).optional(),
      })
      .passthrough()
      .optional(),
    defaultMode: z.enum(['legacy', 'smart']).optional(),
    guidance: z
      .object({
        injectPlan: z.boolean().optional(),
        lazyPlan: z.boolean().optional(),
        maxPlanTokens: z.number().int().positive().max(100_000).optional(),
        maxDesignCallsPerSession: z
          .number()
          .int()
          .nonnegative()
          .max(1_000)
          .optional(),
        maxDesignCallsPerRequest: z
          .number()
          .int()
          .nonnegative()
          .max(50)
          .optional(),
        escalateAfterFailures: z
          .number()
          .int()
          .positive()
          .max(1_000)
          .optional(),
        failurePatterns: z.array(z.string().max(500)).max(100).optional(),
      })
      .passthrough()
      .optional(),
    session: z
      .object({
        ttlSeconds: z
          .number()
          .int()
          .positive()
          .max(7 * 24 * 60 * 60)
          .optional(),
        maxSessions: z.number().int().positive().max(100_000).optional(),
        idHeaders: z.array(z.string().max(100)).max(20).optional(),
      })
      .passthrough()
      .optional(),
    budget: z
      .object({
        maxCostUSDPerSession: z.number().nonnegative().optional(),
      })
      .passthrough()
      .optional(),
    modelPricing: z
      .record(
        z.string(),
        z
          .object({
            inputPer1M: z.number().nonnegative().optional(),
            outputPer1M: z.number().nonnegative().optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();

const categorySchema = z
  .object({
    routing: z.array(routingEntrySchema).max(2_000).default([]),
    userConfig: userConfigSchema.optional(),
    smartRouting: smartRoutingSchema.optional(),
  })
  .passthrough();

const textCategorySchema = categorySchema
  .extend({
    activePlan: z.string().max(20).optional(),
    plans: z
      .record(z.string().max(20), categorySchema)
      .optional(),
  })
  .passthrough();

const stripLegacyCategories = (value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { image: _image, video: _video, audio: _audio, mcp: _mcp, ...rest } =
    value as Record<string, unknown>;
  return rest;
};

export const gatewaySchema = z.preprocess(
  stripLegacyCategories,
  z
    .object({
      providers: z
        .record(z.string(), z.array(providerConfigSchema).max(200))
        .default({}),
      text: textCategorySchema.optional(),
    })
    .passthrough()
);

export const settingsSchema = z
  .object({
    plugins_enabled: z.array(z.string().max(200)).max(100).optional(),
    credentials: z.record(z.any()).optional(),
    cache: z.boolean().optional(),
    integrations: z.array(z.any()).optional(),
    default_hooks: z.array(z.any()).optional(),
    presets_enabled: z.record(z.any()).optional(),
    admin_token: z.string().max(500).optional(),
    gateway_api_key: z.string().max(1000).optional(),
  })
  .passthrough();

export const unifiedConfigSchema = z
  .object({
    settings: settingsSchema.optional(),
    gateway: gatewaySchema.optional(),
    server: z.record(z.any()).optional(),
  })
  .passthrough();

export type ValidatedGateway = z.infer<typeof gatewaySchema>;
export type ValidatedUnifiedConfig = z.infer<typeof unifiedConfigSchema>;

export function parseGateway(input: unknown): ValidatedGateway {
  return gatewaySchema.parse(input);
}

export function parseUnifiedConfig(input: unknown): ValidatedUnifiedConfig {
  return unifiedConfigSchema.parse(input);
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.length ? `${issue.path.join('.')}: ` : '';
      return `${path}${issue.message}`;
    })
    .join('; ');
}
