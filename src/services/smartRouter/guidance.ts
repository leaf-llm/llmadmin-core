import type { SmartEndpoint } from './types';

export const DEFAULT_FAILURE_PATTERNS = [
  '"is_error"\\s*:\\s*true',
  '\\berror\\b',
  '\\bfailed\\b',
  '\\bfailure\\b',
  '\\bexception\\b',
  'traceback',
  'tests? failed',
  '错误',
  '失败',
  '异常',
  '未通过',
];

export const DESIGN_INSTRUCTION = `[llmadmin:design-role]
You are acting as the design/architect model for an implementation workflow.
Produce a clear, actionable implementation plan covering: the goal, constraints, ordered steps, files or components involved, risks, and how to verify the result.
Make the plan concrete enough that a cheaper implementation model can follow it without guessing architectural decisions.
If the user's request is a narrow design question, answer it directly and include the plan or guidance.`;

export const DESIGN_REVISION_INSTRUCTION = `[llmadmin:design-role:revision]
The implementation model appears to be stuck or failing on the current plan.
Using the conversation history, the previous plan, and the latest failure/tool output, produce a concise revised plan or targeted guidance that resolves the blocker.
Keep what still works, call out what must change, and give concrete next steps.`;

export const EXECUTION_PLAN_HEADER = '[llmadmin:execution-plan';

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? {}));
}

export function getHeader(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return typeof value === 'string' ? value : undefined;
    }
  }
  return undefined;
}

export function contentToText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (!block || typeof block !== 'object') return '';
        if (typeof block.text === 'string') return block.text;
        if (block.type === 'tool_result') {
          if (typeof block.content === 'string') return block.content;
          if (Array.isArray(block.content)) {
            return contentToText(block.content);
          }
        }
        if (block.type === 'tool_use') {
          try {
            return JSON.stringify(block.input ?? {});
          } catch {
            return '';
          }
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    try {
      return JSON.stringify(content);
    } catch {
      return '';
    }
  }
  return '';
}

function getMessages(body: any): any[] {
  return Array.isArray(body?.messages) ? body.messages : [];
}

export function getSystemText(body: any): string {
  if (typeof body?.system === 'string') return body.system;
  if (Array.isArray(body?.system)) return contentToText(body.system);
  return getMessages(body)
    .filter((m) => m?.role === 'system' || m?.role === 'developer')
    .map((m) => contentToText(m?.content))
    .join('\n');
}

export function getLastUserText(body: any): string {
  const messages = getMessages(body);
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      return contentToText(messages[i]?.content);
    }
  }
  if (typeof body?.prompt === 'string') return body.prompt;
  return '';
}

export function getFirstUserText(body: any): string {
  const messages = getMessages(body);
  for (const message of messages) {
    if (message?.role === 'user') {
      return contentToText(message?.content);
    }
  }
  return typeof body?.prompt === 'string' ? body.prompt : '';
}

export function hasWriteTools(body: any): boolean {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  if (tools.length === 0) return false;
  const writeToolPattern =
    /(^|[_\-.])(write|edit|apply|patch|replace|create|delete|insert|rename|move|str_replace|apply_patch)([_\-.]|$)/i;
  return tools.some((tool: any) => {
    const name =
      tool?.name ||
      tool?.function?.name ||
      tool?.function?.name ||
      tool?.custom?.name ||
      '';
    return typeof name === 'string' && writeToolPattern.test(name);
  });
}

export function hasToolResultMessage(body: any): boolean {
  const messages = getMessages(body);
  const last = messages[messages.length - 1];
  if (!last) return false;
  if (last.role === 'tool') return true;
  if (last.role === 'user') {
    const content = last.content;
    if (Array.isArray(content)) {
      return content.some((block: any) => block?.type === 'tool_result');
    }
  }
  return false;
}

export function looksLikeDesignRequest(text: string): boolean {
  if (!text) return false;
  return /design|plan|architect|architecture|proposal|spec|outline|approach|strategy|how should|what'?s the best way|think through|analyze/i.test(
    text
  ) ||
    /设计|方案|架构|规划|计划|思路|怎么实现|如何设计|分析一下/.test(text);
}

export function looksLikeRedesignRequest(text: string): boolean {
  if (!text) return false;
  return /redesign|new plan|start over|different approach|rethink|re-plan/i.test(
    text
  ) ||
    /重新设计|重新规划|换个方案|重新制定|推倒重来/.test(text);
}

export function hasImplementIntent(text: string): boolean {
  if (!text) return false;
  return /\b(implement|code|fix|patch|refactor|build|create|modify|change|add|update|edit|write)\b/i.test(
    text
  ) ||
    /实现|修复|修一下|修\s*bug|改一下|修改|调整|优化|重构|写代码|新增|更新|删除|改动|编写/.test(
      text
    );
}

/**
 * Decide whether a `smart` request should be handled as a design turn or an
 * implementation turn. Explicit `design`/`implement` modes never call this.
 */
export function detectSmartPhase(
  body: any,
  hasPlan: boolean
): 'design' | 'implement' {
  const lastUser = getLastUserText(body);
  const writeTools = hasWriteTools(body);
  const toolResult = hasToolResultMessage(body);
  const designIntent = looksLikeDesignRequest(lastUser);
  const redesignIntent = looksLikeRedesignRequest(lastUser);

  if (hasPlan) {
    if (!toolResult && redesignIntent) return 'design';
    if (!toolResult && !writeTools && designIntent) return 'design';
    return 'implement';
  }

  if (!writeTools && !toolResult && designIntent) {
    return 'design';
  }
  return 'implement';
}

export function detectFailureSignal(
  body: any,
  patterns: string[] = DEFAULT_FAILURE_PATTERNS
): boolean {
  const messages = getMessages(body);
  const last = messages[messages.length - 1];
  if (!last) return false;

  let text = '';
  if (last.role === 'tool') {
    text = contentToText(last.content);
  } else if (last.role === 'user') {
    const content = last.content;
    if (Array.isArray(content)) {
      const toolBlocks = content.filter(
        (block: any) => block?.type === 'tool_result'
      );
      if (toolBlocks.length === 0) return false;
      if (toolBlocks.some((block: any) => block?.is_error === true)) {
        return true;
      }
      text = contentToText(toolBlocks);
    } else {
      return false;
    }
  } else {
    return false;
  }

  if (!text) return false;
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern, 'i').test(text)) return true;
    } catch {
      // Ignore an invalid user-provided pattern and keep checking others.
    }
  }
  return false;
}

/**
 * Insert system/developer text into a request body for either API shape.
 * Guidance is inserted after existing leading system messages so the stable
 * prefix (client system prompt + execution plan) remains prompt-cache friendly.
 */
export function appendSystemText(
  endpoint: SmartEndpoint,
  body: any,
  text: string
): any {
  const next = cloneJson(body);

  if (endpoint === 'messages') {
    const existing = next.system;
    if (Array.isArray(existing)) {
      next.system = [...existing, { type: 'text', text }];
    } else if (typeof existing === 'string' && existing.trim()) {
      next.system = `${existing}\n\n${text}`;
    } else {
      next.system = text;
    }
    return next;
  }

  if (!Array.isArray(next.messages)) return next;
  const messages = [...next.messages];
  let index = 0;
  while (
    index < messages.length &&
    (messages[index]?.role === 'system' ||
      messages[index]?.role === 'developer')
  ) {
    index++;
  }
  messages.splice(index, 0, { role: 'system', content: text });
  next.messages = messages;
  return next;
}

export function stripToolsForDesign(body: any): any {
  const next = cloneJson(body);
  delete next.tools;
  delete next.tool_choice;
  delete next.toolChoice;
  delete next.functions;
  delete next.function_call;
  next.stream = false;
  return next;
}

export function buildGuidanceBlock(plan: string, version: number): string {
  return `${EXECUTION_PLAN_HEADER} v${version}]
You are acting as the implementation model. Follow the design plan below to complete the user's request.
Do not invent major architectural decisions beyond the plan. If the plan is insufficient for the current step, stop guessing and clearly state what clarification or revised guidance is needed.

<plan>
${plan}
</plan>
[llmadmin:end-plan]`;
}

export function injectExecutionGuidance(
  endpoint: SmartEndpoint,
  body: any,
  plan: string,
  version: number
): any {
  return appendSystemText(endpoint, body, buildGuidanceBlock(plan, version));
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Check whether the plan text is already present in the client-provided
 * conversation (for example, the visible design model response that the
 * client echoes back on the next turn). When it is already in context we do
 * not inject the same plan a second time.
 */
export function requestContainsPlan(body: any, plan: string): boolean {
  const needle = normalizeText(plan || '');
  if (!needle) return false;
  const parts = [
    getSystemText(body),
    ...getMessages(body).map((message) => contentToText(message?.content)),
    typeof body?.prompt === 'string' ? body.prompt : '',
  ];
  const haystack = normalizeText(parts.join('\n'));
  if (haystack.includes(needle)) return true;
  // The plan can be long/truncated; compare a distinctive prefix too.
  const sample = needle.slice(0, 160);
  return sample.length >= 20 && haystack.includes(sample);
}

export function truncatePlan(text: string, maxPlanTokens = 3_000): string {
  const trimmed = (text || '').trim();
  if (!trimmed) return '';
  // Rough token-to-character heuristic; deliberately conservative.
  const maxChars = Math.max(400, maxPlanTokens * 4);
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n...[plan truncated]`;
}

export function extractPlanFromText(
  text: string,
  maxPlanTokens = 3_000
): string {
  const trimmed = (text || '').trim();
  if (!trimmed) return '';
  const tagMatch = trimmed.match(/<llmadmin-plan>([\s\S]*?)<\/llmadmin-plan>/i);
  if (tagMatch?.[1]?.trim()) {
    return truncatePlan(tagMatch[1], maxPlanTokens);
  }
  const fencedMatch = trimmed.match(
    /```(?:json|markdown|md)?\s*llmadmin-plan\s*\n([\s\S]*?)```/i
  );
  if (fencedMatch?.[1]?.trim()) {
    return truncatePlan(fencedMatch[1], maxPlanTokens);
  }
  return truncatePlan(trimmed, maxPlanTokens);
}

export function extractResponseText(endpoint: SmartEndpoint, json: any): string {
  if (!json || typeof json !== 'object') return '';
  if (endpoint === 'messages') {
    if (typeof json.content === 'string') return json.content;
    if (Array.isArray(json.content)) {
      return json.content
        .filter((block: any) => block?.type === 'text' || block?.text)
        .map((block: any) => block?.text || '')
        .join('\n');
    }
    return '';
  }
  const choice = json.choices?.[0];
  if (!choice) {
    if (typeof json.content === 'string') return json.content;
    if (typeof json.completion === 'string') return json.completion;
    return '';
  }
  const message = choice.message ?? choice.delta ?? choice;
  const text = contentToText(message?.content);
  if (text) return text;
  if (typeof choice.text === 'string') return choice.text;
  return '';
}

export function extractUsage(json: any): {
  inputTokens: number;
  outputTokens: number;
} {
  const usage = json?.usage ?? json?.message?.usage ?? {};
  const inputTokens =
    Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const outputTokens =
    Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  return { inputTokens, outputTokens };
}

/**
 * Extract generated text from an SSE stream. Supports OpenAI chat chunks and
 * Anthropic Messages stream events (the two endpoints smart routing handles).
 */
export function extractTextFromSse(text: string): string {
  if (!text) return '';
  let content = '';
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      const delta = parsed?.choices?.[0]?.delta ?? parsed?.choices?.[0]?.message;
      if (typeof delta?.content === 'string') {
        content += delta.content;
      } else if (Array.isArray(delta?.content)) {
        content += contentToText(delta.content);
      }
      if (
        parsed?.type === 'content_block_delta' &&
        parsed?.delta?.type === 'text_delta' &&
        typeof parsed.delta.text === 'string'
      ) {
        content += parsed.delta.text;
      }
    } catch {
      // Ignore non-JSON SSE lines/partial chunks.
    }
  }
  return content;
}

export function extractSseUsage(text: string): {
  inputTokens: number;
  outputTokens: number;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  if (!text) return { inputTokens, outputTokens };
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      const usage = parsed?.usage ?? parsed?.message?.usage;
      if (usage && typeof usage === 'object') {
        inputTokens = Math.max(
          inputTokens,
          Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0
        );
        outputTokens = Math.max(
          outputTokens,
          Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0
        );
      }
    } catch {
      // Ignore malformed lines.
    }
  }
  return { inputTokens, outputTokens };
}

/**
 * Whether the deterministic rules are confident enough. Clear tool signals
 * (tool results / write tools) and explicit design/redesign wording bypass the
 * optional classifier model; everything else can ask the cheap classifier.
 */
export function isSmartPhaseAmbiguous(body: any, hasPlan: boolean): boolean {
  const lastUser = getLastUserText(body);
  if (hasToolResultMessage(body)) return false;
  if (hasWriteTools(body)) return false;
  if (looksLikeRedesignRequest(lastUser)) return false;
  if (looksLikeDesignRequest(lastUser)) return false;
  return true;
}

export function buildPhaseClassifierPrompt(body: any, hasPlan: boolean): string {
  const tools = Array.isArray(body?.tools)
    ? body.tools
        .map(
          (tool: any) =>
            tool?.name || tool?.function?.name || tool?.custom?.name || ''
        )
        .filter(Boolean)
        .slice(0, 50)
    : [];
  const messages = getMessages(body);
  const lastMessage = messages[messages.length - 1];
  const lastUser = getLastUserText(body).slice(0, 4000);

  return `[llmadmin:phase-classifier]
You classify the latest user request in a coding-assistant conversation for a router.
Reply with exactly one JSON object and no markdown: {"phase":"design"} or {"phase":"implement"}.
Choose "design" when the user is asking for a plan, architecture, analysis, explanation, options, specification, or wants to discuss before changing code.
Choose "implement" when the user wants concrete code changes, debugging, commands, file edits, or execution work.

Conversation signals:
- hasPlan: ${hasPlan}
- hasWriteTools: ${hasWriteTools(body)}
- lastMessageRole: ${lastMessage?.role ?? 'unknown'}
- lastMessageIsToolResult: ${hasToolResultMessage(body)}
- availableTools: ${tools.join(', ') || '(none)'}

Latest user message:
${lastUser || '(empty)'}`;
}

export function parseClassifierPhase(
  text: string
): 'design' | 'implement' | null {
  const raw = (text || '').trim();
  if (!raw) return null;
  const jsonMatch = raw.match(/\{[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const phase = String(parsed?.phase ?? '').trim().toLowerCase();
      if (phase === 'design' || phase === 'implement') return phase;
    } catch {
      // Fall through to loose keyword parsing.
    }
  }
  const lower = raw.toLowerCase();
  const hasDesign = /\bdesign\b/.test(lower) || lower.includes('设计');
  const hasImplement =
    /\bimplement\b/.test(lower) || lower.includes('实现');
  if (hasDesign && !hasImplement) return 'design';
  if (hasImplement && !hasDesign) return 'implement';
  return null;
}

export type RequestComplexity = {
  score: number;
  level: 'trivial' | 'moderate' | 'complex';
  reasons: string[];
};

/**
 * Lightweight complexity heuristic. Used to avoid spawning a hidden design
 * call for trivial chat while still planning substantial coding requests.
 */
export function analyzeRequestComplexity(body: any): RequestComplexity {
  const text = getLastUserText(body).trim();
  const reasons: string[] = [];
  let score = 0;

  if (text.length >= 120) {
    score += 1;
    reasons.push('long-message');
  }
  if (text.length >= 400) {
    score += 1;
    reasons.push('very-long-message');
  }
  if (hasImplementIntent(text)) {
    score += 1;
    reasons.push('implement-intent');
  }
  if (hasWriteTools(body)) {
    score += 1;
    reasons.push('write-tools');
  }
  if (
    /\b(refactor|architecture|system|migrat\w*|redesign|security|concurren\w*|race condition|schema|multi[- ]?module|end-to-end)\b|重构|架构|系统|迁移|安全|并发|竞态|数据库|多个模块|端到端/i.test(
      text
    )
  ) {
    score += 2;
    reasons.push('complex-keywords');
  }
  const fileMatches =
    text.match(
      /[\w./-]+\.(?:ts|tsx|js|jsx|py|go|java|rs|rb|php|vue|svelte|json|yml|yaml|sql|md)\b/gi
    ) || [];
  const uniqueFiles = new Set(fileMatches.map((f) => f.toLowerCase())).size;
  if (uniqueFiles >= 2) {
    score += 1;
    reasons.push('multi-file');
  }
  if (uniqueFiles >= 4) {
    score += 1;
    reasons.push('many-files');
  }
  if (/```/.test(text)) {
    score += 1;
    reasons.push('code-snippet');
  }
  if (hasToolResultMessage(body)) {
    score += 1;
    reasons.push('tool-context');
  }

  return {
    score,
    level: score >= 4 ? 'complex' : score >= 2 ? 'moderate' : 'trivial',
    reasons,
  };
}

export function shouldGenerateLazyPlan(body: any): boolean {
  return (
    hasWriteTools(body) ||
    hasImplementIntent(getLastUserText(body)) ||
    analyzeRequestComplexity(body).score >= 2
  );
}

function getToolCallSignatures(message: any): string[] {
  const signatures: string[] = [];
  if (Array.isArray(message?.tool_calls)) {
    for (const call of message.tool_calls) {
      const name = call?.function?.name || call?.name || '';
      const args = call?.function?.arguments ?? call?.arguments ?? '';
      if (name) signatures.push(`${name}:${typeof args === 'string' ? args : JSON.stringify(args)}`);
    }
  }
  if (message?.function_call?.name) {
    const args = message.function_call.arguments ?? '';
    signatures.push(`${message.function_call.name}:${typeof args === 'string' ? args : JSON.stringify(args)}`);
  }
  if (Array.isArray(message?.content)) {
    for (const block of message.content) {
      if (block?.type === 'tool_use' && block?.name) {
        signatures.push(`${block.name}:${JSON.stringify(block.input ?? {})}`);
      }
    }
  }
  return signatures;
}

function getToolResultTexts(message: any): string[] {
  if (message?.role === 'tool') {
    const text = contentToText(message.content).trim();
    return text ? [text] : [];
  }
  if (message?.role === 'user' && Array.isArray(message?.content)) {
    return message.content
      .filter((block: any) => block?.type === 'tool_result')
      .map((block: any) => contentToText(block.content).trim())
      .filter(Boolean);
  }
  return [];
}

export type StallSignal = {
  stalled: boolean;
  reason?: 'error' | 'repeated-tool-call' | 'repeated-result';
};

/**
 * Detect common agent loops: repeated failure output, the same tool call
 * issued twice in a row with identical arguments, or identical last tool
 * results.
 */
export function detectStallSignal(
  body: any,
  patterns: string[] = DEFAULT_FAILURE_PATTERNS
): StallSignal {
  if (detectFailureSignal(body, patterns)) {
    return { stalled: true, reason: 'error' };
  }

  const messages = getMessages(body);
  const recent = messages.slice(-12);

  const toolCallTurns = recent
    .map((message) => getToolCallSignatures(message))
    .filter((signatures) => signatures.length > 0);
  if (toolCallTurns.length >= 2) {
    const last = toolCallTurns[toolCallTurns.length - 1].join('|');
    const previous = toolCallTurns[toolCallTurns.length - 2].join('|');
    if (last === previous) {
      return { stalled: true, reason: 'repeated-tool-call' };
    }
  }

  const resultTexts = recent
    .flatMap((message) => getToolResultTexts(message))
    .slice(-4);
  if (resultTexts.length >= 2) {
    const last = normalizeText(resultTexts[resultTexts.length - 1]);
    const previous = normalizeText(resultTexts[resultTexts.length - 2]);
    if (last.length >= 20 && last === previous) {
      return { stalled: true, reason: 'repeated-result' };
    }
  }

  return { stalled: false };
}
