import { Buffer } from 'node:buffer';

import { createGraph } from './graph';
import { createMessages } from './helper/create-messages';
import { createReply } from './helper/create-reply';
import { createSlackClient } from './helper/create-slack-client';
import { getThreadMessages } from './helper/get-thread-messages';
import { isRetryableError } from './helper/is-retryable-error';

import type { Env } from '../../type/env';
import type { AppMentionEvent } from './event';
import type { Graph } from './graph';

// wrangler.tomlのmax_retriesと合わせる
const MAX_RETRIES = 3;

// 再試行の間隔は10秒、20秒、40秒と倍にしていく
const RETRY_BASE_DELAY_SECONDS = 10;

const THINKING_TASK_TITLE = '考えるのだ';

const DEFAULT_TASK_TITLE = 'ツールを使うのだ';

const TASK_TITLES: Record<string, string> = {
  slack_search: 'Slackを検索するのだ',
  bigquery_list_dataset_ids: 'BigQueryのデータを探すのだ',
  bigquery_get_dataset_info: 'BigQueryのデータを探すのだ',
  bigquery_list_table_ids: 'BigQueryのデータを探すのだ',
  bigquery_get_table_info: 'BigQueryのテーブルを調べるのだ',
  bigquery_execute_sql_readonly: 'BigQueryでクエリを実行するのだ',
  bigquery_get_job: 'BigQueryの結果を取得するのだ',
  bigquery_get_query_results: 'BigQueryの結果を取得するのだ',
};

export const appMentionEventHandler = async (
  env: Env,
  message: Message<AppMentionEvent>,
) => {
  const slackClient = createSlackClient(env);
  const reply = createReply(slackClient, {
    channel: message.body.context.channel,
    threadTs: message.body.context.threadTs,
    recipientUserId: message.body.payload.user,
    recipientTeamId: message.body.payload.team,
  });

  let graph: Graph | undefined;

  try {
    graph = await createGraph({
      env,
      slackClient,
      event: message.body,
      onProgress: async (progress) => {
        switch (progress.type) {
          case 'thinking': {
            await reply.startTask('thinking', THINKING_TASK_TITLE);
            break;
          }
          case 'tool-call': {
            await reply.startTask(progress.name, TASK_TITLES[progress.name] ?? DEFAULT_TASK_TITLE);
            break;
          }
          case 'answer': {
            await reply.append(progress.delta);
            break;
          }
        }
      },
    });

    const [history, images] = await Promise.all([
      getThreadMessages(slackClient, {
        channel: message.body.context.channel,
        threadTs: message.body.context.threadTs,
        latest: message.body.payload.ts,
      }),
      Promise.all(message.body.payload.images.map(async (image) => {
        const response = await fetch(image.url, {
          headers: {
            Authorization: `Bearer ${message.body.context.token}`,
          },
        });
        const buffer = await response.arrayBuffer();
        const base64 = Buffer.from(buffer).toString('base64');
        return `data:${image.mimetype};base64,${base64}`;
      })),
    ]);

    const messages = await createMessages({
      botUserId: message.body.context.bot,
      history: history,
      mention: {
        ts: message.body.payload.ts,
        userId: message.body.payload.user,
        text: message.body.payload.text,
        images: images,
      },
    });

    const result = await graph.invoke({ messages }, {
      context: {
        botUserId: message.body.context.bot,
      },
    });

    await reply.complete(result.messages.at(-1)?.text ?? '');

    message.ack();
  } catch (error) {
    console.error('Failed to answer the mention.', error);

    if (isRetryableError(error) && message.attempts <= MAX_RETRIES) {
      await reply.retry();
      message.retry({ delaySeconds: RETRY_BASE_DELAY_SECONDS * 2 ** (message.attempts - 1) });
      return;
    }

    await reply.fail('エラーが発生したっぽいのだ。。。');
    message.ack();
  } finally {
    await graph?.close();
  }
};
