import { ChatAnthropic } from '@langchain/anthropic';

import type { Env } from '../../../type/env';

// @langchain/anthropicの既定値はモデルによって4096まで下がり、考えるのに使ったトークンも上限に含まれるため、回答が途中で切れないように明示する
// ストリーミングしない呼び出しでは、21,000を超えるあたりからSDKが応答に時間がかかりすぎると判断してエラーにするため、それより小さくしておく
const MAX_OUTPUT_TOKENS = 16_000;

export const createModel = (env: Env, model: string) => {
  return new ChatAnthropic({
    model,
    maxTokens: MAX_OUTPUT_TOKENS,
    apiKey: env.ANTHROPIC_API_KEY,
    anthropicApiUrl: env.ANTHROPIC_BASE_URL,
  });
};
