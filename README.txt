ROYAL MINI CASINO - 修正版

起動方法:
1. Node.js 18以降をインストール
2. このフォルダで npm install
3. npm start
4. http://localhost:3000 を開く

Render:
- GitHubの royal-mini-casino リポジトリでファイルを上書き
- server.js, package.json, render.yaml, public/index.html を配置
- Commit後、Renderで再デプロイ

修正:
- ブラウザとサーバーの通信形式を統一
- ラウンド結果とゲーム状態を全員に配信
- 全員の操作完了後に精算
- 誰かが退出/切断した場合は部屋全体を終了
- ハイ&ローの基準カードを表示
- チンチロの追加ロール、ブラックジャックのヒット/スタンドに対応

注意:
- チップはゲーム内の仮想ポイントです。
- 部屋情報はメモリ上に保持され、サーバー再起動で消えます。
