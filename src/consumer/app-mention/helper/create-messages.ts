import { AIMessage, HumanMessage, trimMessages } from '@langchain/core/messages';

import type { ThreadMessage } from './get-thread-messages';
import type { BaseMessage } from '@langchain/core/messages';

// 会話履歴が長いほど入力の料金と応答までの時間が増えるため、モデルのコンテキストウィンドウ(1Mトークン)よりも小さい上限を設ける
const MAX_HISTORY_TOKENS = 200_000;

// 正確なトークン数はAPIに問い合わせないと分からないため、文字数をトークン数の近似値として使う
// 実際のトークン数が文字数を上回っても、コンテキストウィンドウには収まるだけの余裕がある
const countTokens = (messages: BaseMessage[]): number => {
  return messages.reduce((sum, message) => sum + message.text.length, 0);
};

export type CreateMessagesParameters = {
  botUserId: string;
  history: ThreadMessage[];
  mention: {
    ts: string;
    userId: string;
    text: string;
    images: string[];
  };
};

// スレッドの会話履歴と今回のメンションから、グラフに最初に渡すメッセージを組み立てる
export const createMessages = async ({
  botUserId,
  history,
  mention,
}: CreateMessagesParameters): Promise<BaseMessage[]> => {
  const replies = history
    // 今回のメンションは画像と合わせて別のメッセージとして渡すため、会話履歴からは除外する
    .filter((message) => message.ts !== mention.ts)
    // 本文が空のメッセージはAPIに拒否されるため、ボット自身の発言で本文が無いものは除外する
    .filter((message) => message.userId !== botUserId || message.text.trim() !== '')
    .map((message) => {
      if (message.userId === botUserId) {
        return new AIMessage(message.text);
      }

      return new HumanMessage(`[UserId: ${message.userId}]\n${message.text}`);
    });

  return [
    ...await trimMessages(replies, {
      maxTokens: MAX_HISTORY_TOKENS,
      tokenCounter: countTokens,
      strategy: 'last',
      // 会話はユーザーの発言から始まっている必要があるため、古い履歴を削った結果がボットの発言から始まらないようにする
      startOn: 'human',
    }),
    new HumanMessage({
      content: [
        {
          type: 'text',
          text: `[UserId: ${mention.userId}]\n${mention.text}`,
        },
        ...mention.images.map((base64) => ({
          type: 'image_url',
          image_url: {
            url: base64,
          },
        })),
      ],
    }),
  ];
};
