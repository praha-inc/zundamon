import { DynamicStructuredTool } from '@langchain/core/tools';
import { MultiServerMCPClient } from '@langchain/mcp-adapters';
import dedent from 'dedent';
import { z } from 'zod';

import { clearGoogleAccessTokenCache, getGoogleAccessToken } from '../helper/get-google-access-token';
import { hasRestrictedAudience } from '../helper/has-restricted-audience';

import type { Env } from '../../../type/env';
import type { GoogleWorkloadIdentity } from '../helper/get-google-access-token';
import type { StructuredTool } from '@langchain/core/tools';
import type { JSONSchema } from '@langchain/core/utils/json_schema';
import type { SlackAPIClient } from 'slack-edge';

const MCP_SERVER_URL = 'https://bigquery.googleapis.com/mcp';

const BIGQUERY_SCOPE = 'https://www.googleapis.com/auth/bigquery';

// MultiServerMCPClientはツール名の頭にサーバー名を付ける
// データやジョブを変えられるexecute_sqlとcancel_jobは渡さず、読み取り専用のツールだけを使わせる
const ALLOWED_TOOL_NAMES = new Set([
  'bigquery_list_dataset_ids',
  'bigquery_get_dataset_info',
  'bigquery_list_table_ids',
  'bigquery_get_table_info',
  'bigquery_execute_sql_readonly',
  'bigquery_get_job',
  'bigquery_get_query_results',
]);

// クエリの結果が大きすぎてモデルのコンテキストを使い切らないように、結果の長さを抑える
const MAX_RESULT_LENGTH = 20_000;

const DESCRIPTION_PREFIX = dedent`
  Reads the company's internal data, such as business figures and records, from BigQuery.
  The project is fixed, so you never need to specify it.
`;

const EXECUTE_SQL_GUIDANCE = dedent`
  Before writing a query, read the descriptions of the tables and columns with bigquery_get_table_info.
  Before running a query on a large table, check how much data it reads with dryRun, and narrow down the period or columns if it reads too much.
  When you answer with the results, explain what you counted and how, such as the period, the conditions, and what you excluded.
`;

const JsonObjectSchema = z.looseObject({
  properties: z.record(z.string(), z.unknown()).optional(),
  required: z.array(z.string()).optional(),
});

type BigQueryConfig = {
  projectId: string;
  identity: GoogleWorkloadIdentity;
};

const getBigQueryConfig = (env: Env): BigQueryConfig | undefined => {
  if (
    !env.BIGQUERY_PROJECT_ID
    || !env.GOOGLE_WORKLOAD_IDENTITY_PROVIDER
    || !env.GOOGLE_SERVICE_ACCOUNT_EMAIL
    || !env.GOOGLE_OIDC_ISSUER
    || !env.GOOGLE_OIDC_SUBJECT
    || !env.GOOGLE_OIDC_KEY_ID
    || !env.GOOGLE_OIDC_PRIVATE_KEY
  ) {
    return undefined;
  }

  return {
    projectId: env.BIGQUERY_PROJECT_ID,
    identity: {
      workloadIdentityProvider: env.GOOGLE_WORKLOAD_IDENTITY_PROVIDER,
      serviceAccountEmail: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      issuer: env.GOOGLE_OIDC_ISSUER,
      subject: env.GOOGLE_OIDC_SUBJECT,
      keyId: env.GOOGLE_OIDC_KEY_ID,
      privateKey: env.GOOGLE_OIDC_PRIVATE_KEY,
    },
  };
};

// BigQueryのラベルの値に使えるのは小文字の英数字と_と-だけで、63文字まで
const toLabelValue = (value: string): string => {
  return value.toLowerCase().replaceAll(/[^\d_a-z-]/g, '_').slice(0, 63);
};

const truncate = (text: string): string => {
  if (text.length <= MAX_RESULT_LENGTH) return text;
  return `${text.slice(0, MAX_RESULT_LENGTH)}\n\n(The result was truncated because it is too long. Narrow down the query to see the rest.)`;
};

type WrapToolParameters = {
  tool: StructuredTool;
  fixedArgs: Record<string, unknown>;
  isRestricted: () => Promise<boolean>;
};

// プロジェクトとラベルはモデルに選ばせず、こちらで決めた値を渡す
const wrapTool = ({ tool, fixedArgs, isRestricted }: WrapToolParameters): StructuredTool => {
  const schema = JsonObjectSchema.parse(tool.schema);
  const properties = schema.properties ?? {};
  const injectedArgs = Object.fromEntries(Object.entries(fixedArgs).filter(([key]) => key in properties));
  const isInjected = (key: string): boolean => key in injectedArgs;

  const description = [DESCRIPTION_PREFIX, tool.description];
  if (tool.name === 'bigquery_execute_sql_readonly') {
    description.push(EXECUTE_SQL_GUIDANCE);
  }

  return new DynamicStructuredTool({
    name: tool.name,
    description: description.join('\n\n'),
    schema: {
      ...schema,
      properties: Object.fromEntries(Object.entries(properties).filter(([key]) => !isInjected(key))),
      required: (schema.required ?? []).filter((key) => !isInjected(key)),
    } as JSONSchema,
    func: async (args, runManager) => {
      // 社内の数字が、ゲストや社外のメンバーに見えるところへ出ないようにする
      if (await isRestricted()) {
        return 'BigQuery is not available in this channel because it includes guests or members of external organizations.';
      }

      const result: unknown = await tool.invoke(
        { ...args, ...injectedArgs },
        runManager ? { callbacks: runManager.getChild() } : {},
      );

      return typeof result === 'string' ? truncate(result) : result;
    },
  });
};

export type CreateBigQueryToolsParameters = {
  env: Env;
  slackClient: SlackAPIClient;
  channel: string;
  userId: string;
};

export type BigQueryTools = {
  tools: StructuredTool[];
  close: () => Promise<void>;
};

const NO_TOOLS: BigQueryTools = {
  tools: [],
  close: async () => {},
};

export const createBigQueryTools = async ({
  env,
  slackClient,
  channel,
  userId,
}: CreateBigQueryToolsParameters): Promise<BigQueryTools> => {
  const config = getBigQueryConfig(env);
  if (!config) return NO_TOOLS;

  // x-goog-user-projectは付けない
  // 付けるとそのプロジェクトのserviceusage.services.useが要るが、サービスアカウントのトークンなら付けなくてもサービスアカウントのプロジェクトのクォータが使われる
  const client = new MultiServerMCPClient({
    mcpServers: {
      bigquery: {
        transport: 'http',
        url: MCP_SERVER_URL,
        authProvider: {
          token: async () => await getGoogleAccessToken(config.identity, BIGQUERY_SCOPE),
          // トークンが拒否されたら、使い回しているトークンを捨てて取り直す
          onUnauthorized: () => {
            clearGoogleAccessTokenCache();
            return Promise.resolve();
          },
        },
      },
    },
  });

  const close = async () => {
    try {
      await client.close();
    } catch (error) {
      console.error('Failed to close the BigQuery MCP client.', error);
    }
  };

  let restrictedAudience: Promise<boolean> | undefined;
  const isRestricted = async (): Promise<boolean> => {
    restrictedAudience ??= hasRestrictedAudience(slackClient, channel);
    return await restrictedAudience;
  };

  // 誰の質問で流れたクエリかを後から分かるように、BigQueryのジョブにSlackのユーザーとチャンネルを残す
  const fixedArgs = {
    projectId: config.projectId,
    labels: {
      slack_user_id: toLabelValue(userId),
      slack_channel_id: toLabelValue(channel),
    },
  };

  try {
    const tools = await client.getTools();
    return {
      tools: tools
        .filter((tool) => ALLOWED_TOOL_NAMES.has(tool.name))
        .map((tool) => wrapTool({ tool, fixedArgs, isRestricted })),
      close: close,
    };
  } catch (error) {
    // BigQueryに繋がらない時も、ほかのツールで答えられる質問には答えられるようにする
    console.error('Failed to load the BigQuery tools.', error);
    await close();
    return NO_TOOLS;
  }
};
