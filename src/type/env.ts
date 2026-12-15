import type { QueueMessageBody } from './queue-message-body';
import type { SlackEdgeAppEnv } from 'slack-edge';

export type Env = SlackEdgeAppEnv & {
  ANTHROPIC_API_KEY: string;
  ANTHROPIC_MEDIUM_MODEL_NAME: string;
  ANTHROPIC_SMALL_MODEL_NAME: string;
  ANTHROPIC_BASE_URL: string;
  QUEUE: Queue<QueueMessageBody>;
};
