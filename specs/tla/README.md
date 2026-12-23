# TLA+ による明細同期の検査

次を実行する。

```bash
mise exec -- pnpm verify:tla
```

このコマンドは Java と `tla2tools.jar` を用意し、TLC で `specs/tla/LedgerSync.tla` を検査する。不変条件違反またはデッドロックがあれば 0 以外で終わる。

## 準備

1. リポジトリ直下で `mise trust` と `mise install` を実行する。
2. `mise exec -- java -version` が Temurin `21.0.13.1` を出すことを確認する。
3. 初回の `pnpm verify:tla` は公式リリース v1.8.0 の `tla2tools.jar` を `.tla/` へ取得し、SHA-256 を照合する。

Java の固定バージョンは `mise.toml` と `mise.lock` にある。jar のバージョンと SHA-256 は `scripts/ensure-tla2tools.mjs` にある。jar は git に含めない。

## モデルが検査すること

対象は v0.4.0 の明細 1 件、端末 2 台、各端末の操作上限 2 回である。実装の対応は `src/ledger/document.ts` と `src/ledger/entry-map.ts` にある。

- 型不変条件 `TypeOK`
- 未配送メッセージが無くなったあと、両端末の表示状態（見えるかどうか、金額、メモ）が一致すること
- 一方が編集し、他方がその編集の `rev` を見ずに同時削除したとき、同期後も明細が見え、その編集が残ること
- メッセージの到着順入れ替え、重複配送、遅延

削除は親キーを残し、削除時点の `rev` スナップショットを墓石へ書く。表示は、墓石が無いとき、または現在の `rev` が墓石をいずれかの成分で上回るときである。同一フィールドの並行更新は、大きい `clientID` 側が残る。

## 反例の確認

墓石があれば `rev` を見ずに隠す設定は、本検証とは別コマンドである。

```bash
mise exec -- pnpm verify:tla:counterexample
```

TLC は `EditWinsOverDelete` の違反トレースを出す。このコマンドはその違反を確認できたときに 0 で終わる。`pnpm verify:tla` の合否は変えない。

## この検査が保証しないこと

- モデルと TypeScript 実装、Yjs の内部表現は同一ではない。モデルの成功は実装の証明ではない。
- IndexedDB への保存、画面表示、Service Worker、複数タブの書き込みロックは対象外である。
- 中継サーバーの WebSocket 手順そのもの、予算 PN-Counter、重複候補、変更履歴は対象外である。
- 端末数と操作回数は有界である。この範囲の外の挙動は検査していない。
