import { Context } from 'hono';
import { loadUnifiedConfig } from '../../admin/config/store';
import { getActiveTextPlan } from '../../admin/config/textPlans';
import { RouterError } from '../../errors/RouterError';
import { tryTargetsRecursively } from '../../handlers/handlerUtils';
import { Options } from '../../types/requestBody';
import {
  analyzeRequestComplexity,
  appendSystemText,
  buildPhaseClassifierPrompt,
  DEFAULT_FAILURE_PATTERNS,
  DESIGN_INSTRUCTION,
  DESIGN_REVISION_INSTRUCTION,
  detectSmartPhase,
  detectStallSignal,
  extractPlanFromText,
  extractResponseText,
  extractSseUsage,
  extractTextFromSse,
  extractUsage,
  getFirstUserText,
  getHeader,
  getLastUserText,
  getSystemText,
  hasImplementIntent,
  injectExecutionGuidance,
  isSmartPhaseAmbiguous,
  parseClassifierPhase,
  requestContainsPlan,
  shouldGenerateLazyPlan,
  stripToolsForDesign,
} from './guidance';
import { smartRouterSessions, type SmartSession } from './sessionStore';
import type {
  SmartEndpoint,
  SmartRoutingConfig,
  SmartRoutingModelRef,
  SmartRoutingRole,
  SmartRoutingTaskMode,
} from './types';

const DEFAULT_MAX_PLAN_TOKENS = 3_000;
const DEFAULT_MAX_DESIGN_CALLS_PER_SESSION = 5;
const DEFAULT_MAX_DESIGN_CALLS_PER_REQUEST = 1;
const DEFAULT_ESCALATE_AFTER_FAILURES = 2;
const DEFAULT_VIRTUAL_MODELS = {
  smart: 'llmadmin-smart',
};

type SmartRequestOptions = {
  endpoint: SmartEndpoint;
  request: Record<string, any>;
  requestHeaders: Record<string, string>;
};

type HiddenCallState = {
  count: number;
};

function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function getSmartConfig(gateway: any): SmartRoutingConfig | null {
  const smart = getActiveTextPlan(gateway)?.smartRouting;
  if (!smart || typeof smart !== 'object') return null;
  return smart as SmartRoutingConfig;
}

function resolveTaskMode(
  cfg: SmartRoutingConfig,
  request: Record<string, any>,
  headers: Record<string, string>
): SmartRoutingTaskMode | null {
  const rawHeader =
    getHeader(headers, 'x-llmadmin-task-mode') ??
    getHeader(headers, 'x-llmadmin-mode');
  if (rawHeader !== undefined && rawHeader !== '') {
    const normalized = rawHeader.trim().toLowerCase();
    if (normalized === 'auto' || normalized === 'smart') return 'smart';
    if (normalized === 'design' || normalized === 'implement') {
      return normalized;
    }
    throw new RouterError(
      `Invalid x-llmadmin-task-mode header: "${rawHeader}". Expected design, implement, smart, or auto.`
    );
  }

  const model = typeof request?.model === 'string' ? request.model : '';
  const smartVirtualModel =
    cfg.virtualModels?.smart || DEFAULT_VIRTUAL_MODELS.smart;
  if (model === smartVirtualModel) return 'smart';

  if (cfg.defaultMode === 'smart') return 'smart';
  return null;
}

function getTenantScope(headers: Record<string, string>): string {
  const credential =
    getHeader(headers, 'authorization') ??
    getHeader(headers, 'x-api-key') ??
    '';
  return shortHash(credential);
}

function resolveSessionIdentity(
  cfg: SmartRoutingConfig,
  request: Record<string, any>,
  headers: Record<string, string>,
  endpoint: SmartEndpoint
): { key: string; publicId: string } {
  const tenant = getTenantScope(headers);
  const idHeaders = cfg.session?.idHeaders?.length
    ? cfg.session.idHeaders
    : ['x-llmadmin-session-id', 'x-session-id'];

  for (const header of idHeaders) {
    const value = getHeader(headers, header)?.trim();
    if (value) {
      return {
        key: `${tenant}:${value}`,
        publicId: value,
      };
    }
  }

  const fingerprintSource = [
    endpoint,
    getSystemText(request),
    getFirstUserText(request),
  ].join('\n');
  const publicId = `llmadmin-${shortHash(fingerprintSource)}`;
  return { key: `${tenant}:${publicId}`, publicId };
}

const FALLBACK_STATUS_CODES = [400, 402, 403, 424, 429, 500, 502, 503, 504];

function normalizeRoleRefs(
  roleValue: SmartRoutingRole | undefined
): SmartRoutingModelRef[] {
  if (!roleValue) return [];
  const refs = Array.isArray(roleValue) ? roleValue : [roleValue];
  return refs.filter(
    (ref): ref is SmartRoutingModelRef =>
      Boolean(ref?.provider) && Boolean(ref?.model)
  );
}

function buildRoleTarget(
  gateway: any,
  ref: SmartRoutingModelRef | undefined,
  role: string
): Options {
  if (!ref?.provider || !ref?.model) {
    throw new RouterError(
      `Smart routing is enabled but the ${role} model role is not configured. Select a ${role} model in the admin UI.`
    );
  }

  const providerConfigs = gateway?.providers?.[ref.provider];
  if (!Array.isArray(providerConfigs) || providerConfigs.length === 0) {
    throw new RouterError(
      `Smart routing ${role} role references provider "${ref.provider}", which has no configuration.`
    );
  }

  const providerConfig = ref.configId
    ? providerConfigs.find((item: any) => item?.id === ref.configId)
    : providerConfigs[0];
  if (!providerConfig) {
    throw new RouterError(
      `Smart routing ${role} role references missing provider config "${ref.configId}" for ${ref.provider}.`
    );
  }
  if (!providerConfig.apiKey?.trim()) {
    throw new RouterError(
      `Smart routing ${role} role references ${ref.provider} config "${providerConfig.id}", which has no API key.`
    );
  }

  const backendProvider =
    ref.provider === 'openai-compatible'
      ? 'openai'
      : ref.provider === 'anthropic-compatible'
        ? 'anthropic'
        : ref.provider;

  const target: any = {
    provider: backendProvider,
    apiKey: providerConfig.apiKey.trim(),
    overrideParams: { model: ref.model },
    // tryTargetsRecursively expects these arrays on the target it receives,
    // matching what constructConfigFromRequestHeaders injects for legacy config.
    defaultInputGuardrails: [],
    defaultOutputGuardrails: [],
  };
  if (providerConfig.baseUrl?.trim()) {
    target.customHost = providerConfig.baseUrl.trim();
  }
  if (providerConfig.baseUrlAnthropic?.trim()) {
    target.customHostAnthropic = providerConfig.baseUrlAnthropic.trim();
  }
  if (providerConfig.apiFormat) {
    target.apiFormat = providerConfig.apiFormat;
  }
  return target as Options;
}

function buildRoleTargets(
  gateway: any,
  roleValue: SmartRoutingRole | undefined,
  role: string
): Options {
  const refs = normalizeRoleRefs(roleValue);
  if (refs.length === 0) {
    return buildRoleTarget(gateway, undefined, role);
  }
  const targets = refs.map((ref) => buildRoleTarget(gateway, ref, role));
  if (targets.length === 1) return targets[0];
  return {
    strategy: {
      mode: 'fallback',
      onStatusCodes: FALLBACK_STATUS_CODES,
    },
    targets,
    // Matches the shape constructConfigFromRequestHeaders provides so nested
    // fallback targets inherit the guardrail arrays tryTargetsRecursively expects.
    defaultInputGuardrails: [],
    defaultOutputGuardrails: [],
  } as any;
}

function pricingFor(
  cfg: SmartRoutingConfig,
  ref: SmartRoutingModelRef
): { inputPer1M?: number; outputPer1M?: number } | null {
  const pricing = cfg.modelPricing;
  if (!pricing) return null;
  return (
    pricing[`${ref.provider}:${ref.model}`] ??
    pricing[`${ref.model}`] ??
    null
  );
}

function addSessionCost(
  session: SmartSession,
  cfg: SmartRoutingConfig,
  ref: SmartRoutingModelRef,
  inputTokens: number,
  outputTokens: number
): void {
  const pricing = pricingFor(cfg, ref);
  if (!pricing) return;
  const cost =
    (inputTokens * (pricing.inputPer1M ?? 0) +
      outputTokens * (pricing.outputPer1M ?? 0)) /
    1_000_000;
  if (Number.isFinite(cost) && cost > 0) {
    session.totalCostUSD += cost;
  }
}

function annotateLastLog(c: Context, info: Record<string, any>): void {
  const logs = c.get('requestOptions') as any[] | undefined;
  if (!Array.isArray(logs) || logs.length === 0) return;
  const last = logs[logs.length - 1];
  if (!last) return;
  last.smartRouting = {
    ...(last.smartRouting ?? {}),
    ...info,
  };
}

function withHeaders(
  response: Response,
  extra: Record<string, string>
): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null && value !== '') {
      headers.set(key, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function buildSmartHeaders(params: {
  mode: SmartRoutingTaskMode;
  phase: 'design' | 'implement';
  sessionId: string;
  session: SmartSession;
  planVersion?: number;
  escalated?: boolean;
  degraded?: boolean;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'x-llmadmin-mode': params.mode,
    'x-llmadmin-phase': params.phase,
    'x-llmadmin-session-id': params.sessionId,
    'x-llmadmin-design-calls': String(params.session.designCalls),
    'x-llmadmin-hidden-design-calls': String(
      params.session.hiddenDesignCalls
    ),
  };
  const version = params.planVersion ?? params.session.planVersion;
  if (version > 0) {
    headers['x-llmadmin-plan-version'] = String(version);
  }
  if (params.escalated) headers['x-llmadmin-escalated'] = 'true';
  if (params.degraded) headers['x-llmadmin-degraded'] = 'true';
  return headers;
}

function wrapDesignStream(
  response: Response,
  onComplete: (text: string, inputTokens: number, outputTokens: number) => void
): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let size = 0;
  let finished = false;
  const maxCapture = 2 * 1024 * 1024;

  const finalize = () => {
    if (finished) return;
    finished = true;
    try {
      const fullText = chunks.join('');
      const text = extractTextFromSse(fullText);
      const usage = extractSseUsage(fullText);
      onComplete(text, usage.inputTokens, usage.outputTokens);
    } catch {
      // Never break the client stream because plan extraction failed.
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finalize();
          controller.close();
          return;
        }
        if (value) {
          const decoded =
            typeof value === 'string'
              ? value
              : decoder.decode(value, { stream: true });
          if (size < maxCapture) {
            chunks.push(decoded);
            size += decoded.length;
          }
          controller.enqueue(
            typeof value === 'string'
              ? new TextEncoder().encode(value)
              : (value as Uint8Array)
          );
        }
      } catch (error) {
        finalize();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finalize();
      }
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export async function handleSmartRouting(
  c: Context,
  options: SmartRequestOptions
): Promise<Response | null> {
  const { endpoint, request, requestHeaders } = options;
  const { doc } = await loadUnifiedConfig();
  const gateway = doc.gateway;
  const cfg = getSmartConfig(gateway);
  if (!cfg?.enabled) return null;

  const mode = resolveTaskMode(cfg, request, requestHeaders);
  if (!mode) return null;

  const { key: sessionKey, publicId: sessionId } = resolveSessionIdentity(
    cfg,
    request,
    requestHeaders,
    endpoint
  );

  return smartRouterSessions.runExclusive(sessionKey, async () => {
    const session = smartRouterSessions.getOrCreate(sessionKey, cfg);

    // Plan ownership: sessions can be reused with an explicit session id for a
    // new conversation. Detect a new task and drop the previous task's plan
    // unless the plan is still present in the current request history.
    const taskSource =
      getFirstUserText(request).trim() || getLastUserText(request).trim();
    const taskKey = shortHash(`${endpoint}:${taskSource}`);
    if (!session.taskKey) {
      session.taskKey = taskKey;
    } else if (session.taskKey !== taskKey) {
      const planStillInHistory = Boolean(
        session.plan && requestContainsPlan(request, session.plan)
      );
      session.taskKey = taskKey;
      if (!planStillInHistory) {
        session.plan = undefined;
        session.phase = 'new';
        session.planVersion = 0;
        session.failureCount = 0;
      }
    }

    const hiddenState: HiddenCallState = { count: 0 };
    const maxPlanTokens =
      cfg.guidance?.maxPlanTokens ?? DEFAULT_MAX_PLAN_TOKENS;
    const failurePatterns =
      cfg.guidance?.failurePatterns ?? DEFAULT_FAILURE_PATTERNS;
    const guidanceDisabled =
      cfg.guidance?.injectPlan === false ||
      getHeader(requestHeaders, 'x-llmadmin-guidance')?.trim().toLowerCase() ===
        'off';

    const hiddenDesign = async (
      reason: 'lazy-plan' | 'failure-escalation'
    ): Promise<{ plan?: string; degraded: boolean }> => {
      const designRefs = normalizeRoleRefs(cfg.roles?.design);
      if (designRefs.length === 0) return { degraded: false };
      const designRef = designRefs[0];

      const maxPerRequest =
        cfg.guidance?.maxDesignCallsPerRequest ??
        DEFAULT_MAX_DESIGN_CALLS_PER_REQUEST;
      const maxPerSession =
        cfg.guidance?.maxDesignCallsPerSession ??
        DEFAULT_MAX_DESIGN_CALLS_PER_SESSION;
      if (hiddenState.count >= maxPerRequest) return { degraded: false };
      if (session.hiddenDesignCalls >= maxPerSession) {
        return { degraded: true };
      }
      const maxCost = cfg.budget?.maxCostUSDPerSession;
      if (
        typeof maxCost === 'number' &&
        maxCost >= 0 &&
        session.totalCostUSD >= maxCost
      ) {
        return { degraded: true };
      }

      let designTarget: Options;
      try {
        designTarget = buildRoleTargets(gateway, cfg.roles?.design, 'design');
      } catch {
        return { degraded: true };
      }

      try {
        let designBody: any = appendSystemText(
          endpoint,
          request,
          reason === 'failure-escalation'
            ? DESIGN_REVISION_INSTRUCTION
            : DESIGN_INSTRUCTION
        );
        if (reason === 'failure-escalation' && session.plan) {
          designBody = appendSystemText(
            endpoint,
            designBody,
            `Previous plan:\n${session.plan}`
          );
        }
        designBody = stripToolsForDesign(designBody);
        designBody.stream = false;

        hiddenState.count++;
        session.hiddenDesignCalls++;
        session.designCalls++;
        const response = await tryTargetsRecursively(
          c,
          designTarget as any,
          designBody,
          requestHeaders,
          endpoint,
          'POST',
          'smart.roles.design'
        );
        annotateLastLog(c, {
          role: 'design',
          hidden: true,
          reason,
          mode,
          sessionId,
        });

        if (!response.ok) return { degraded: true };
        const json = await response.json().catch(() => null);
        if (json) {
          const usage = extractUsage(json);
          addSessionCost(
            session,
            cfg,
            designRef,
            usage.inputTokens,
            usage.outputTokens
          );
        }
        const text = extractResponseText(endpoint, json);
        const plan = extractPlanFromText(text, maxPlanTokens);
        if (!plan) return { degraded: true };

        session.plan = plan;
        session.planVersion++;
        session.phase = 'designed';
        session.failureCount = 0;
        return { plan, degraded: false };
      } catch {
        return { degraded: true };
      }
    };

    const designVisible = async (): Promise<Response> => {
      const designRefs = normalizeRoleRefs(cfg.roles?.design);
      const designRef = designRefs[0];
      const designTarget = buildRoleTargets(
        gateway,
        cfg.roles?.design,
        'design'
      );
      const designBody = appendSystemText(
        endpoint,
        request,
        DESIGN_INSTRUCTION
      );

      const response = await tryTargetsRecursively(
        c,
        designTarget as any,
        designBody,
        requestHeaders,
        endpoint,
        'POST',
        'smart.roles.design'
      );
      session.designCalls++;
      session.phase = 'design';
      annotateLastLog(c, {
        role: 'design',
        hidden: false,
        mode,
        phase: 'design',
        sessionId,
      });

      const savePlan = (text: string, inputTokens: number, outputTokens: number) => {
        if (designRef) {
          addSessionCost(session, cfg, designRef, inputTokens, outputTokens);
        }
        const plan = extractPlanFromText(text, maxPlanTokens);
        if (!plan) return;
        session.plan = plan;
        session.planVersion++;
        session.phase = 'designed';
        session.failureCount = 0;
      };

      const contentType = response.headers.get('content-type') || '';
      const isStream =
        response.ok && contentType.includes('text/event-stream');

      if (isStream) {
        const expectedVersion = session.planVersion + 1;
        const responseWithHeaders = withHeaders(
          response,
          buildSmartHeaders({
            mode,
            phase: 'design',
            sessionId,
            session,
            planVersion: expectedVersion,
          })
        );
        return wrapDesignStream(
          responseWithHeaders,
          (text, inputTokens, outputTokens) =>
            savePlan(text, inputTokens, outputTokens)
        );
      }

      if (response.ok) {
        const json = await response
          .clone()
          .json()
          .catch(() => null);
        if (json) {
          const usage = extractUsage(json);
          savePlan(
            extractResponseText(endpoint, json),
            usage.inputTokens,
            usage.outputTokens
          );
        }
      }

      return withHeaders(
        response,
        buildSmartHeaders({
          mode,
          phase: 'design',
          sessionId,
          session,
        })
      );
    };

    const classifySmartPhase = async (
      hasPlan: boolean
    ): Promise<'design' | 'implement' | null> => {
      const classifierValue = cfg.roles?.classifier;
      if (normalizeRoleRefs(classifierValue).length === 0) return null;
      try {
        const classifierTarget = buildRoleTargets(
          gateway,
          classifierValue,
          'classifier'
        );
        const prompt = buildPhaseClassifierPrompt(request, hasPlan);
        const classifierBody: any = {
          ...request,
          messages: [{ role: 'user', content: prompt }],
          stream: false,
          max_tokens: Math.min(
            Number(request?.max_tokens) > 0
              ? Number(request.max_tokens)
              : 256,
            256
          ),
        };
        delete classifierBody.tools;
        delete classifierBody.tool_choice;
        delete classifierBody.toolChoice;
        delete classifierBody.functions;
        delete classifierBody.function_call;
        if (endpoint === 'messages') {
          delete classifierBody.system;
        }

        const response = await tryTargetsRecursively(
          c,
          classifierTarget as any,
          classifierBody,
          requestHeaders,
          endpoint,
          'POST',
          'smart.roles.classifier'
        );
        annotateLastLog(c, {
          role: 'classifier',
          hidden: true,
          mode: 'smart',
          sessionId,
        });
        if (!response.ok) return null;
        const json = await response.json().catch(() => null);
        return parseClassifierPhase(extractResponseText(endpoint, json));
      } catch {
        return null;
      }
    };

    const implementVisible = async (): Promise<Response> => {
      const implementValue = cfg.roles?.implement;
      const hasDesignRole = normalizeRoleRefs(cfg.roles?.design).length > 0;
      const modePhase: 'design' | 'implement' = 'implement';
      let escalated = false;
      let degraded = false;

      if (mode === 'smart') {
        const stallSignal = detectStallSignal(request, failurePatterns);
        const failureSignal = stallSignal.stalled;
        if (failureSignal) {
          session.failureCount++;
        } else if (session.failureCount > 0) {
          session.failureCount = 0;
        }

        const escalateAfter =
          cfg.guidance?.escalateAfterFailures ??
          DEFAULT_ESCALATE_AFTER_FAILURES;
        if (
          session.plan &&
          failureSignal &&
          session.failureCount >= escalateAfter &&
          hasDesignRole
        ) {
          const result = await hiddenDesign('failure-escalation');
          escalated = Boolean(result.plan);
          degraded = result.degraded;
        }

        if (
          !session.plan &&
          cfg.guidance?.lazyPlan !== false &&
          hasDesignRole &&
          shouldGenerateLazyPlan(request)
        ) {
          const result = await hiddenDesign('lazy-plan');
          degraded = degraded || result.degraded;
        }
      }

      const implementTarget = buildRoleTargets(
        gateway,
        implementValue,
        'implement'
      );
      const shouldInjectPlan = Boolean(
        session.plan &&
          !guidanceDisabled &&
          !requestContainsPlan(request, session.plan)
      );
      const implementBody = shouldInjectPlan
        ? injectExecutionGuidance(
            endpoint,
            request,
            session.plan!,
            session.planVersion
          )
        : request;

      const response = await tryTargetsRecursively(
        c,
        implementTarget as any,
        implementBody,
        requestHeaders,
        endpoint,
        'POST',
        'smart.roles.implement'
      );
      session.implementCalls++;
      session.phase = 'implementing';
      annotateLastLog(c, {
        role: 'implement',
        hidden: false,
        mode,
        phase: modePhase,
        sessionId,
        guided: shouldInjectPlan,
        planInHistory: Boolean(session.plan && !shouldInjectPlan),
        planVersion: session.planVersion,
        complexity: analyzeRequestComplexity(request),
        escalated,
      });

      return withHeaders(
        response,
        buildSmartHeaders({
          mode,
          phase: modePhase,
          sessionId,
          session,
          escalated,
          degraded,
        })
      );
    };

    if (mode === 'design') {
      return designVisible();
    }

    if (mode === 'implement') {
      // Explicit implement mode: never trigger hidden design/classifier/escalation
      // calls. It may only reuse a plan already stored by an earlier design turn.
      return implementVisible();
    }

    // Smart mode chooses the phase itself. Only ambiguous turns ask the
    // optional classifier role; clear heuristic signals skip that extra call.
    const hasPlan = Boolean(session.plan);
    let phase: 'design' | 'implement';
    if (isSmartPhaseAmbiguous(request, hasPlan)) {
      const classified = await classifySmartPhase(hasPlan);
      phase = classified ?? detectSmartPhase(request, hasPlan);
    } else {
      phase = detectSmartPhase(request, hasPlan);
    }
    if (phase === 'design') {
      return designVisible();
    }
    return implementVisible();
  });
}

export {
  shortHash,
  resolveTaskMode,
  buildRoleTarget,
  buildRoleTargets,
  normalizeRoleRefs,
  withHeaders,
  getSmartConfig,
  hasImplementIntent,
};
