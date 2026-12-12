import { AppMentionEventSchema } from '../../consumer/app-mention/event';
import { getActionToken } from './helper/get-action-token';

import type { Env } from '../../type/env';
import type { EventLazyHandler } from 'slack-edge';

export const appMentionHandler: EventLazyHandler<'app_mention', Env> = async ({
  env,
  context,
  payload,
}) => {
  if (payload.edited) return;

  const actionToken = getActionToken(payload);
  const threadTs = payload.thread_ts || payload.ts;

  // 回答の生成はキューで行うため、受け付けたことがすぐに伝わるようにSlack標準のローディング表示を先に出しておく
  // 表示は補助的なものなので、失敗しても回答の生成は続ける
  try {
    await context.client.agents.sessions.setStatus({
      channel_id: payload.channel,
      thread_ts: threadTs,
      status: 'processing',
    });
  } catch (error) {
    console.error('Failed to start the agent session.', error);
  }

  const images = payload.files
    ?.filter((file) => file.mimetype.startsWith('image'))
    .map((file) => ({
      mimetype: file.mimetype,
      url: file.url_private_download,
    })) ?? [];

  await env.QUEUE.send(AppMentionEventSchema.parse({
    type: 'app-mention',
    context: {
      channel: context.channelId,
      threadTs: threadTs,
      bot: context.botUserId,
      token: context.botToken,
      actionToken: actionToken,
    },
    payload: {
      ts: payload.ts,
      user: payload.user,
      team: payload.user_team ?? context.teamId,
      text: payload.text,
      images: images,
    },
  }));
};
