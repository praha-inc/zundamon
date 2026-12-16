import type { QueueMessageBody } from './queue-message-body';
import type { SlackEdgeAppEnv } from 'slack-edge';

export type Env = SlackEdgeAppEnv & {
  // AnthropicのAPIキーとモデル名
  ANTHROPIC_API_KEY: string;
  ANTHROPIC_MEDIUM_MODEL_NAME: string;
  ANTHROPIC_SMALL_MODEL_NAME: string;
  ANTHROPIC_BASE_URL: string;

  // BigQueryのプロジェクトIDとWorkload Identity Federationの設定
  // すべて揃っている時だけBigQueryを使えるようにする
  BIGQUERY_PROJECT_ID?: string;
  GOOGLE_WORKLOAD_IDENTITY_PROVIDER?: string;
  GOOGLE_SERVICE_ACCOUNT_EMAIL?: string;
  GOOGLE_OIDC_ISSUER?: string;
  GOOGLE_OIDC_SUBJECT?: string;
  GOOGLE_OIDC_KEY_ID?: string;
  GOOGLE_OIDC_PRIVATE_KEY?: string;

  // Cloudflareの他サービスとの連携
  QUEUE: Queue<QueueMessageBody>;
};
