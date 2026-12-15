import { SlackAPIError } from 'slack-edge';

import type { AnyMessageChunk, SlackAPIClient, TaskUpdateChunk } from 'slack-edge';

// chat.appendStreamは毎分100回程度に制限されているため、生成されたテキストをまとめてから送る
// WorkersのDate.now()はI/Oが発生した時にしか進まず経過時間では間引けないため、Slack公式SDKのデフォルトに合わせて文字数で区切る
const APPEND_BUFFER_SIZE = 256;

const INTERRUPTED_NOTE = '\n\n（回答が途中で途切れてしまったのだ…）';

// stopped: ユーザーがSlack上でストリーミングを停止した
// unavailable: ストリーミングできなかったため、回答は最後に新しいメッセージとして送る
type StreamState
  = | { type: 'idle' }
    | { type: 'streaming'; ts: string }
    | { type: 'stopped' }
    | { type: 'unavailable' };

type Task = {
  id: string;
  key: string;
  title: string;
};

const isStoppedByUser = (error: unknown): boolean => {
  return error instanceof SlackAPIError && error.error === 'stopped_by_user';
};

export type CreateReplyParameters = {
  channel: string;
  threadTs: string;
  recipientUserId: string;
  recipientTeamId: string;
};

export type Reply = {
  startTask: (key: string, title: string) => Promise<void>;
  append: (delta: string) => Promise<void>;
  complete: (text: string) => Promise<void>;
  retry: () => Promise<void>;
  fail: (text: string) => Promise<void>;
};

// 考えている間やツールを使っている間の進捗はエージェントセッションのタスクとして、回答はその後に続くテキストとして、1つのメッセージにストリーミングで送る
// 新しいタスクが始まるか回答が始まった時点で、実行中のタスクを完了にする
export const createReply = (
  client: SlackAPIClient,
  {
    channel,
    threadTs,
    recipientUserId,
    recipientTeamId,
  }: CreateReplyParameters,
): Reply => {
  let state: StreamState = { type: 'idle' };
  let pending: AnyMessageChunk[] = [];
  let activeTask: Task | undefined;
  let taskCount = 0;
  let answering = false;

  // processingのままにしておくとSlack側のローディング表示が1時間残り続けるため、終わったら必ずactiveに戻す
  const setSessionStatus = async (status: 'active' | 'processing') => {
    try {
      await client.agents.sessions.setStatus({ channel_id: channel, thread_ts: threadTs, status });
    } catch (error) {
      console.error(`Failed to set the agent session status to ${status}.`, error);
    }
  };

  const toTaskChunk = (task: Task, status: TaskUpdateChunk['status']): TaskUpdateChunk => {
    return { type: 'task_update', id: task.id, title: task.title, status };
  };

  const settleTask = () => {
    if (!activeTask) return;
    pending.push(toTaskChunk(activeTask, 'complete'));
    activeTask = undefined;
  };

  const pushText = (text: string) => {
    const last = pending.at(-1);
    if (last?.type === 'markdown_text') {
      last.text += text;
      return;
    }
    pending.push({ type: 'markdown_text', text });
  };

  const getPendingTextLength = (): number => {
    const last = pending.at(-1);
    return last?.type === 'markdown_text' ? last.text.length : 0;
  };

  // 途中までしか送れていない回答が残らないように、ストリーミングを終了してから削除する
  // 削除に失敗した場合でも途中で途切れていることが分かるように、終了時に注記を付けておく
  const discardStream = async (ts: string) => {
    const chunks: AnyMessageChunk[] = [
      ...activeTask ? [toTaskChunk(activeTask, 'error')] : [],
      { type: 'markdown_text', text: INTERRUPTED_NOTE },
    ];
    activeTask = undefined;
    pending = [];

    try {
      await client.chat.stopStream({ channel, ts, chunks });
    } catch (error) {
      console.error('Failed to stop the partial answer.', error);
    }

    try {
      await client.chat.delete({ channel, ts });
    } catch (error) {
      console.error('Failed to delete the partial answer.', error);
    }
  };

  const flush = async () => {
    if (pending.length === 0) return;

    const chunks = pending;
    pending = [];

    try {
      // ストリーミングをchunksで始めた場合は、追記も終了もchunksで送る必要がある
      if (state.type === 'streaming') {
        await client.chat.appendStream({ channel, ts: state.ts, chunks });
        return;
      }

      // チャンネルでストリーミングする場合は受信するユーザーとそのチームの指定が必須になる
      const response = await client.chat.startStream({
        channel: channel,
        thread_ts: threadTs,
        recipient_user_id: recipientUserId,
        recipient_team_id: recipientTeamId,
        task_display_mode: 'plan',
        chunks: chunks,
      });
      if (!response.ts) {
        throw new Error('The ts of the streaming message was not returned.');
      }
      state = { type: 'streaming', ts: response.ts };
    } catch (error) {
      if (isStoppedByUser(error)) {
        state = { type: 'stopped' };
        return;
      }

      // ストリーミングに失敗しても回答の全文は最後に受け取れるため、新しいメッセージとして送る方法に切り替える
      console.error('Failed to stream the answer. Falling back to posting the answer at the end.', error);
      if (state.type === 'streaming') {
        await discardStream(state.ts);
        // chat.stopStreamでセッションがactiveに戻ってしまうため、回答を送るまでローディング表示が続くようにprocessingへ戻す
        await setSessionStatus('processing');
      }
      state = { type: 'unavailable' };
    }
  };

  const isStreamable = (): boolean => {
    return state.type === 'idle' || state.type === 'streaming';
  };

  const postText = async (text: string) => {
    // window.postMessageではなくSlackのchat.postMessageなので、targetOriginは不要
    /* oxlint-disable unicorn/require-post-message-target-origin */
    await client.chat.postMessage({
      channel: channel,
      thread_ts: threadTs,
      text: text,
      blocks: [{ type: 'markdown', text }],
      unfurl_links: false,
      unfurl_media: false,
    });
    /* oxlint-enable unicorn/require-post-message-target-origin */
  };

  return {
    startTask: async (key, title) => {
      // 同じツールが続けて呼ばれた時のように同じ通知が続けて届くことがあるため、実行中のタスクと同じなら何もしない
      if (!isStreamable() || activeTask?.key === key) return;

      settleTask();
      taskCount += 1;
      activeTask = { id: `task-${taskCount}`, key, title };
      pending.push(toTaskChunk(activeTask, 'in_progress'));
      await flush();
    },
    append: async (delta) => {
      if (!isStreamable()) return;

      settleTask();
      pushText(delta);
      // 回答が始まったことがすぐに伝わるように、最初の部分だけは溜めずに送る
      if (answering && getPendingTextLength() < APPEND_BUFFER_SIZE) return;
      answering = true;

      await flush();
    },
    complete: async (text) => {
      if (state.type === 'stopped') {
        await setSessionStatus('active');
        return;
      }

      if (state.type === 'streaming') {
        settleTask();
        const chunks = pending;
        pending = [];

        try {
          // chat.stopStreamはセッションをactiveに戻すため、ここではagents.sessions.setStatusを呼ばない
          await client.chat.stopStream({ channel, ts: state.ts, ...0 < chunks.length ? { chunks } : {} });
          return;
        } catch (error) {
          if (isStoppedByUser(error)) {
            await setSessionStatus('active');
            return;
          }

          console.error('Failed to complete the answer. Falling back to posting the answer as a new message.', error);
          await discardStream(state.ts);
        }
      }

      await postText(text);
      await setSessionStatus('active');
    },
    retry: async () => {
      if (state.type !== 'streaming') return;

      // やり直した時に新しいメッセージで答え直すため、失敗した回の回答は消しておく
      // chat.stopStreamでセッションがactiveに戻ってしまうため、待っている間もローディング表示が続くようにprocessingへ戻す
      await discardStream(state.ts);
      await setSessionStatus('processing');
    },
    fail: async (text) => {
      if (state.type === 'streaming') {
        await discardStream(state.ts);
      }

      try {
        await postText(text);
      } catch (error) {
        console.error('Failed to post the error message.', error);
      }

      await setSessionStatus('active');
    },
  };
};
