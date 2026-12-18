import {
  analyzeRequestComplexity,
  appendSystemText,
  buildPhaseClassifierPrompt,
  detectFailureSignal,
  detectSmartPhase,
  detectStallSignal,
  extractPlanFromText,
  extractResponseText,
  extractTextFromSse,
  injectExecutionGuidance,
  isSmartPhaseAmbiguous,
  parseClassifierPhase,
  requestContainsPlan,
  shouldGenerateLazyPlan,
  stripToolsForDesign,
} from './guidance';

describe('smart routing guidance helpers', () => {
  it('inserts guidance after leading system messages for chat completions', () => {
    const body = {
      model: 'x',
      messages: [
        { role: 'system', content: 'client system' },
        { role: 'developer', content: 'client developer' },
        { role: 'user', content: 'hi' },
      ],
    };
    const result = appendSystemText('chatComplete', body, 'guidance');
    expect(result.messages.map((m: any) => m.role)).toEqual([
      'system',
      'developer',
      'system',
      'user',
    ]);
    expect(result.messages[2].content).toBe('guidance');
    // Original request must not be mutated.
    expect((body.messages as any[]).length).toBe(3);
  });

  it('injects guidance into Anthropic system strings and arrays', () => {
    const fromString = appendSystemText(
      'messages',
      { system: 'base system', messages: [] },
      'guidance'
    );
    expect(fromString.system).toBe('base system\n\nguidance');

    const fromArray = appendSystemText(
      'messages',
      {
        system: [{ type: 'text', text: 'base system' }],
        messages: [],
      },
      'guidance'
    );
    expect(fromArray.system).toEqual([
      { type: 'text', text: 'base system' },
      { type: 'text', text: 'guidance' },
    ]);
  });

  it('builds execution guidance with plan version and strips tools for hidden design calls', () => {
    const body = {
      model: 'x',
      stream: true,
      tools: [{ type: 'function', function: { name: 'edit_file' } }],
      messages: [{ role: 'user', content: 'do it' }],
    };
    const guided = injectExecutionGuidance(
      'chatComplete',
      body,
      '1. change file',
      2
    );
    expect(guided.messages[0].content).toContain(
      '[llmadmin:execution-plan v2]'
    );
    expect(guided.messages[0].content).toContain('1. change file');

    const designBody = stripToolsForDesign(body);
    expect(designBody.stream).toBe(false);
    expect(designBody.tools).toBeUndefined();
  });

  it('detects when the plan is already present in the request history', () => {
    const plan = '1. change src/a.ts\n2. run tests';
    expect(
      requestContainsPlan(
        {
          messages: [
            { role: 'user', content: 'design this' },
            {
              role: 'assistant',
              content: `Design answer\n<llmadmin-plan>${plan}</llmadmin-plan>`,
            },
            { role: 'user', content: 'implement it' },
          ],
        },
        plan
      )
    ).toBe(true);
    expect(
      requestContainsPlan(
        {
          messages: [
            { role: 'user', content: 'implement it' },
            { role: 'tool', content: 'Error: tests failed' },
          ],
        },
        plan
      )
    ).toBe(false);
    // Whitespace differences should not cause duplicate injection.
    expect(
      requestContainsPlan(
        { messages: [{ role: 'user', content: '1. change src/a.ts 2. run tests' }] },
        plan
      )
    ).toBe(true);
  });

  it('extracts plans from tagged text and response shapes', () => {
    expect(
      extractPlanFromText(
        'answer\n<llmadmin-plan>step one\nstep two</llmadmin-plan>\nmore'
      )
    ).toBe('step one\nstep two');
    expect(extractPlanFromText('plain plan')).toBe('plain plan');

    expect(
      extractResponseText('chatComplete', {
        choices: [{ message: { content: 'openai text' } }],
      })
    ).toBe('openai text');
    expect(
      extractResponseText('messages', {
        content: [
          { type: 'text', text: 'anthropic' },
          { type: 'text', text: 'text' },
        ],
      })
    ).toBe('anthropic\ntext');
  });

  it('extracts text from OpenAI and Anthropic SSE events', () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"hello "}}]}',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}',
      'data: [DONE]',
    ].join('\n');
    expect(extractTextFromSse(sse)).toBe('hello world');
  });

  it('detects design vs implement phases', () => {
    expect(
      detectSmartPhase(
        { messages: [{ role: 'user', content: '设计一个计费方案' }] },
        false
      )
    ).toBe('design');
    expect(
      detectSmartPhase(
        {
          messages: [{ role: 'user', content: 'implement the fix' }],
          tools: [{ type: 'function', function: { name: 'edit_file' } }],
        },
        false
      )
    ).toBe('implement');
    expect(
      detectSmartPhase(
        {
          messages: [{ role: 'user', content: '设计一个计费方案' }],
          tools: [{ type: 'function', function: { name: 'read_file' } }],
        },
        true
      )
    ).toBe('design');
    // Sticky implementation while tool results are coming back.
    expect(
      detectSmartPhase(
        {
          messages: [
            { role: 'user', content: '重新设计' },
            { role: 'tool', content: 'ok' },
          ],
        },
        true
      )
    ).toBe('implement');
    expect(
      detectSmartPhase(
        { messages: [{ role: 'user', content: '重新设计这个方案' }] },
        true
      )
    ).toBe('design');
  });

  it('only asks the classifier for ambiguous smart decisions', () => {
    const ambiguousBody = {
      messages: [{ role: 'user', content: 'talk about the login screen' }],
    };
    expect(isSmartPhaseAmbiguous(ambiguousBody, false)).toBe(true);
    expect(
      isSmartPhaseAmbiguous(
        {
          messages: [{ role: 'user', content: '设计一个登录方案' }],
        },
        false
      )
    ).toBe(false);
    expect(
      isSmartPhaseAmbiguous(
        {
          messages: [{ role: 'user', content: 'do something' }],
          tools: [{ type: 'function', function: { name: 'edit_file' } }],
        },
        false
      )
    ).toBe(false);
    expect(
      isSmartPhaseAmbiguous(
        {
          messages: [
            { role: 'user', content: 'do something' },
            { role: 'tool', content: 'ok' },
          ],
        },
        true
      )
    ).toBe(false);

    const prompt = buildPhaseClassifierPrompt(ambiguousBody, false);
    expect(prompt).toContain('talk about the login screen');
    expect(prompt).toContain('{"phase":"design"}');
    expect(parseClassifierPhase('{"phase":"design"}')).toBe('design');
    expect(parseClassifierPhase('```json\n{"phase":"implement"}\n```')).toBe(
      'implement'
    );
    expect(parseClassifierPhase('I cannot decide')).toBeNull();
  });

  it('measures request complexity and gates hidden lazy planning', () => {
    const hello = {
      messages: [{ role: 'user', content: 'hello' }],
    };
    expect(analyzeRequestComplexity(hello).level).toBe('trivial');
    expect(shouldGenerateLazyPlan(hello)).toBe(false);

    const complex = {
      messages: [
        {
          role: 'user',
          content:
            '请重构系统的缓存层，涉及 auth.ts、cache.ts、db.ts、server.ts，关注并发安全和迁移风险',
        },
      ],
    };
    const complexity = analyzeRequestComplexity(complex);
    expect(complexity.level).toBe('complex');
    expect(complexity.reasons).toEqual(
      expect.arrayContaining(['complex-keywords', 'multi-file', 'many-files'])
    );
    expect(shouldGenerateLazyPlan(complex)).toBe(true);
    expect(
      shouldGenerateLazyPlan({
        messages: [{ role: 'user', content: '修一下这个 bug' }],
      })
    ).toBe(true);
    expect(
      shouldGenerateLazyPlan({
        messages: [{ role: 'user', content: '做点什么' }],
        tools: [{ type: 'function', function: { name: 'edit_file' } }],
      })
    ).toBe(true);
  });

  it('detects stall signals beyond error keywords', () => {
    expect(
      detectStallSignal({
        messages: [
          { role: 'user', content: 'fix' },
          { role: 'tool', content: 'Error: tests failed' },
        ],
      })
    ).toEqual({ stalled: true, reason: 'error' });

    const repeatedToolCall = {
      messages: [
        { role: 'user', content: 'fix' },
        {
          role: 'assistant',
          tool_calls: [
            {
              function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
            },
          ],
        },
        { role: 'tool', content: 'const a = 1;' },
        {
          role: 'assistant',
          tool_calls: [
            {
              function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
            },
          ],
        },
      ],
    };
    expect(detectStallSignal(repeatedToolCall)).toEqual({
      stalled: true,
      reason: 'repeated-tool-call',
    });

    expect(
      detectStallSignal({
        messages: [
          { role: 'user', content: 'fix' },
          { role: 'tool', content: 'same long output from tool result' },
          { role: 'tool', content: 'same long output from tool result' },
        ],
      })
    ).toEqual({ stalled: true, reason: 'repeated-result' });

    expect(
      detectStallSignal({
        messages: [
          { role: 'user', content: 'fix' },
          { role: 'tool', content: 'all tests passed' },
        ],
      })
    ).toEqual({ stalled: false });
  });

  it('detects failure signals in tool results', () => {
    expect(
      detectFailureSignal({
        messages: [
          { role: 'user', content: 'fix' },
          { role: 'tool', content: 'Error: tests failed' },
        ],
      })
    ).toBe(true);
    expect(
      detectFailureSignal({
        messages: [
          { role: 'user', content: 'fix' },
          { role: 'tool', content: 'all tests passed' },
        ],
      })
    ).toBe(false);
    expect(
      detectFailureSignal({
        messages: [
          { role: 'user', content: 'fix' },
          {
            role: 'user',
            content: [
              { type: 'tool_result', is_error: true, content: 'boom' },
            ],
          },
        ],
      })
    ).toBe(true);
  });
});
