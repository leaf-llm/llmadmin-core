import OpenAIConfig from '../openai';
import OpenCodeAPIConfig from './api';

const OpenCodeConfig = {
  ...OpenAIConfig,
  api: OpenCodeAPIConfig,
};

export default OpenCodeConfig;
