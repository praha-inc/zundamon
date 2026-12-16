# ずんだもん

Claudeを利用したSlackBotです。  
親しみやすいキャラにしたかったので、ずんだもんにしました。

## 🔍 BigQuery

環境変数を設定すると、Google Cloud の [BigQuery リモート MCP サーバー](https://docs.cloud.google.com/bigquery/docs/use-bigquery-mcp) につなぎ、BigQuery のデータを読んで答えられるようになります。
環境変数が1つでも欠けている時は、BigQuery のツールを使いません。

- 渡すのは読み取り専用のツール（`list_dataset_ids`、`get_dataset_info`、`list_table_ids`、`get_table_info`、`execute_sql_readonly`、`get_job`、`get_query_results`）だけで、`execute_sql` と `cancel_job` は使わせません。
- クエリを流すプロジェクトは `BIGQUERY_PROJECT_ID` に固定し、モデルには選ばせません。
- クエリのジョブには、質問したユーザーとチャンネルを `slack_user_id` と `slack_channel_id` のラベルとして付けます。
- ゲストや社外のメンバーがいるチャンネルでは、BigQuery を読みません。
- Web 検索やコードの実行のように、外へデータを送れるツールは持たせません。外部の人が書いた文章に指示が仕込まれていても、読んだデータを外へ送れないようにするためです。

### 認証

サービスアカウントのキーは使わず、Workload Identity 連携でサービスアカウントの権限を借用します。
Bot が自分の秘密鍵で署名した ID トークンを STS でアクセストークンに交換し、そのトークンでサービスアカウントのアクセストークンを発行します。
公開鍵はワークロード ID プールのプロバイダに JWKS として直接登録するため、公開鍵を配信する URL は要りません。

鍵を作り、プロバイダに登録する JWKS を出力します。`key-1` の部分は鍵の ID で、`GOOGLE_OIDC_KEY_ID` と揃えます。

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out google-oidc-private-key.pem
```

```bash
node -e 'const { createPublicKey } = require("node:crypto"); const { readFileSync } = require("node:fs"); const jwk = createPublicKey(readFileSync(process.argv[1])).export({ format: "jwk" }); console.log(JSON.stringify({ keys: [{ ...jwk, kid: process.argv[2], alg: "RS256", use: "sig" }] }));' google-oidc-private-key.pem key-1 > jwks.json
```

秘密鍵はシークレットに登録し、手元のファイルは消します。

```bash
pnpm exec wrangler secret put GOOGLE_OIDC_PRIVATE_KEY < google-oidc-private-key.pem
```

Google Cloud 側では次のものを用意します。

- ワークロード ID プールと OIDC プロバイダ
  - 発行元（issuer）は `GOOGLE_OIDC_ISSUER` と同じ値にし、JWKS には上で出力した `jwks.json` を登録する（Terraform では `oidc.jwks_json`）
  - 属性マッピングは `google.subject=assertion.sub` にする（ID トークンの `sub` は `GOOGLE_OIDC_SUBJECT` の値）
  - 許可するオーディエンスは既定のまま（プロバイダのリソース名）にする
  - プールを置くプロジェクトで、Security Token Service API と IAM Service Account Credentials API を有効にする
- 権限を借用するサービスアカウント
  - `principal://iam.googleapis.com/projects/<プロジェクト番号>/locations/global/workloadIdentityPools/<プールID>/subject/<GOOGLE_OIDC_SUBJECT の値>` に `roles/iam.workloadIdentityUser` を付ける
  - `BIGQUERY_PROJECT_ID` のプロジェクトで、クエリを流す権限（`roles/bigquery.jobUser`）と MCP のツールを呼ぶ権限（`roles/mcp.toolUser`）を付ける
  - 読ませたいデータセットだけに、読み取りの権限を付ける

### 環境変数

| 名前 | 内容 |
|---|---|
| `BIGQUERY_PROJECT_ID` | クエリを流すプロジェクトの ID |
| `GOOGLE_WORKLOAD_IDENTITY_PROVIDER` | プロバイダのリソース名（`projects/<プロジェクト番号>/locations/global/workloadIdentityPools/<プールID>/providers/<プロバイダID>`） |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | 権限を借用するサービスアカウントのメールアドレス |
| `GOOGLE_OIDC_ISSUER` | ID トークンの発行元。プロバイダの issuer と揃える |
| `GOOGLE_OIDC_SUBJECT` | ID トークンの `sub`。権限を借用するサービスアカウントで `roles/iam.workloadIdentityUser` を付けた subject と揃える |
| `GOOGLE_OIDC_KEY_ID` | 鍵の ID。JWKS の `kid` と揃える |
| `GOOGLE_OIDC_PRIVATE_KEY` | ID トークンに署名する秘密鍵（PKCS#8 の PEM）。シークレットとして登録する |

## 🤝 Contributing

このプロジェクトへのコントリビュート、issue起票、機能リクエストは大歓迎です。

コントリビュートに興味がある方は[issues page](https://github.com/praha-inc/zundamon/issues)を気軽にチェックしてください。

Contributions, issues and feature requests are welcome.

Feel free to check [issues page](https://github.com/praha-inc/zundamon/issues) if you want to contribute.

## 📝 License

Copyright © 2024 [PrAha](https://www.praha-inc.com/).

このプロジェクトは [```MIT```](https://github.com/praha-inc/zundamon/blob/main/LICENSE) ライセンスです。
