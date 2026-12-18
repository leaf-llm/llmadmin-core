import { Context } from 'hono';
import { POWERED_BY } from '../../globals';
import { loadUiConfig } from '../../admin/config/store';
import { ModelCategory } from '../../admin/types';

const PATH_TO_CATEGORY: Record<string, ModelCategory> = {
  '/v1/chat/completions': 'text',
  '/v1/completions': 'text',
  '/v1/embeddings': 'text',
  '/v1/messages': 'text',
  '/v1/messages/count_tokens': 'text',
  '/v1/images/generations': 'image',
  '/v1/images/variations': 'image',
  '/v1/images/edits': 'image',
  '/v1/audio/transcriptions': 'audio',
  '/v1/audio/speech': 'audio',
  '/v1/audio/translations': 'audio',
  '/v1/video/generations': 'video',
};

export const configInjector = async (c: Context, next: any) => {
  const configHeader = c.req.header(`x-${POWERED_BY}-config`);
  const providerHeader = c.req.header(`x-${POWERED_BY}-provider`);
  const path = c.req.path;
  const category = PATH_TO_CATEGORY[path];

  if (category && !configHeader && !providerHeader) {
    const uiConfig = await loadUiConfig();
    const categoryConfig = uiConfig[category] as any;
    const smartRouting = categoryConfig?.smartRouting;
    const smartEnabled =
      category === 'text' &&
      smartRouting &&
      typeof smartRouting === 'object' &&
      smartRouting.enabled === true;

    if (smartEnabled) {
      c.set('smartRoutingEnabled', true);
    }

    const userConfig = categoryConfig?.userConfig ?? null;
    if (userConfig) {
      c.req.raw.headers.set(
        `x-${POWERED_BY}-config`,
        JSON.stringify(userConfig)
      );
    } else if (smartEnabled) {
      // The smart router resolves target models itself. Inject a syntactically
      // valid placeholder so requestValidator passes; the handler removes this
      // path before any upstream call if smart routing does not apply.
      c.req.raw.headers.set(
        `x-${POWERED_BY}-config`,
        JSON.stringify({
          provider: 'openai',
          api_key: 'llmadmin-smart-routing-placeholder',
        })
      );
      c.set('smartRoutingPlaceholder', true);
    } else {
      return new Response(
        JSON.stringify({
          status: 'failure',
          message:
            'No model routing configured. Please add a model route in the admin panel first.',
        }),
        {
          status: 400,
          headers: {
            'content-type': 'application/json',
          },
        }
      );
    }
  }
  return next();
};
