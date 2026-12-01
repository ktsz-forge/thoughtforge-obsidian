# Implementation Plan: 共有ノート閲覧・解析時のリソース枯渇（DoS・メモリ保持）対策

- **対応正本**: [design.md](./design.md) ／ [verification.md](./verification.md)（リモート正本 `origin/main`: `73cc823`［PR #22 マージ済み］／ 現作業ツリー `HEAD`: `5da7b2c`）
- **現在の設計 Status**: `READY FOR IMPLEMENTATION`（独立 R2 レビュー Round 2 `Pass` ＋ PR #22 `73cc823` 差分照合完了。ただし実装操作にはユーザーの明示許可が別途必要）

## 1. Implementation Governance Header

> 実装エージェントへの拘束事項：①本設計の Status が `READY FOR REVIEW` / `BLOCKED` の場合は実装禁止。`AWAITING APPROVAL` / `CONDITIONALLY READY` の場合は `Blocked By` が `None` のタスクのみ着手可。②実装中に設計との乖離を検知した場合、無断回避実装を禁ずる（D0:自律修正、D1:`design.md`更新＋報告、D2:作業一時停止＋3文書再評価、D3:即時停止＋Human Gate起票）。

**追加の権限・ブランチ起点・作業ツリー拘束事項（`CON-01`, `CON-02`, `RISK-06`, `AGENTS.md`）**：
- 本設計の Status が `READY FOR IMPLEMENTATION` / `CONDITIONALLY READY` となった場合でも、それは「設計上の実装準備完了」を意味するのみであり、**ユーザーからの別途明示的な実装実行許可がない限りプロダクションコードの変更は一切行わないこと**。
- **実装時の基準コミット（PR #22 差分保護）**：手元の `fix/m4-heading-code-and-md-links`（`5da7b2c`）には `origin/main`（`73cc823` / PR #22）の最後の履歴修正（`src/obsidian/MindMapView.ts` の `fileStateChanges` / `override setState` 18 行、`f990efd`）が入っていないため、実装着手時は既存の未コミット 14 ファイルを壊さないよう **`origin/main`（`73cc823` 以降）を起点とした新規ブランチまたは独立 `git worktree` 上で作業し**、`MindMapView.ts` の `fileStateChanges` 履歴保護ロジックを必ず維持すること。
- 作業ツリーに別件の未コミット差分（14 ファイル：`src/ui/DomNodeLayer.tsx`, `src/core/layout/treeLayout.ts`, `src/core/layout/theme.ts`, `tests/core/layout.test.ts`, `manifest.json` 等）が存在する場合、`git add -A` を絶対に使用せず、各 `TASK-xx` の Target Scope に列挙されたファイルのみを選択的にステージし、実装完了後に必ず `pnpm verify` を通過させること。

---

## 2. Task Breakdown（`TASK-xx`）

| Task | Target Scope（変更対象 / 対象外） | Depends On（並列可否） | Ref IDs (`REQ` / `DES` / `TEST`) | Observable DoD（観測可能な完了条件・検証コマンド） | Authority | Blocked By (`GATE` / `GAP` / `None`) |
|---|---|---|---|---|---|---|
| `TASK-01` | 【実装済み・レビュー待ち：`task/security-parser`、`pnpm verify` 通過】<br>**後方走査ジャンプ表 `InlineScanIndex`・タイトル後方走査・`TABLE_SEP_RE` 線形化**<br>対象：`src/core/parser/inlineMarkdown.ts`, `src/core/parser/titleRange.ts`, `src/core/parser/blockScanner.ts`, `src/core/view/imageEmbeds.ts`, `tests/core/parser.test.ts`, `tests/core/imageEmbeds.test.ts`, `tests/core/topicPresentation.test.ts`, 新規 `tests/core/inlineScanRegression.test.ts`<br>対象外：`topicResolver.ts`（`TASK-02`）、`treeBuilder.ts`（`TASK-04`） | `None`（**`TASK-03` と完全並列実行可**） | `REQ-01`, `NFR-01`, `CON-01`, `DES-01`, `RULE-01`, `TEST-01`, `TEST-02` | 1) `` \` `` 途中開始対応コードスパン索引、後方走査ジャンプ表による角括弧・丸括弧対応（`D1`、`design.md` `DES-01` 参照）、非空白（`' ' \| '\t' \| '\n' \| '\r'`）チャンク丸括弧メモ、`<...>`・クォート・`[[`・`![[`（`> i + 3` 厳密条件）単調カーソル、Bare URL 末尾ループ、`titleRange.ts` 後方文字走査、`TABLE_SEP_RE` 隣接空白曖昧性除去により、100 KB 最悪入力 **全 9 種** が各 **< 50 ms**（500 KB **< 200 ms**、25 KB→100 KB 比 **<= 6x**）で通過する。<br>2) 先行トークン内単発 `` ` `` 反例・`'![[]]pic.png]]'`・ランダム比較を含む `TEST-02` が 100% 一致し、`parseTitleParts` 内トークナイズが 1 回である。<br>検証：`pnpm verify` | `Autonomous` | `None` |
| `TASK-02` | 【実装済み・レビュー待ち：`task/security-parser`、`pnpm verify` 通過】<br>**見出しサブパス強調除去（`stripInlineFormatting`）の $O(L)$ 化**<br>対象：`src/core/view/topicResolver.ts`（`stripInlineFormatting` / `stripNonCodeFormatting`）, `tests/core/topicResolver.test.ts`, `tests/core/inlineScanRegression.test.ts`<br>対象外：履歴アンカー照合順（`TASK-04`） | `TASK-01`（`InlineScanIndex` コードスパン索引を利用するため直列） | `REQ-01`, `NFR-01`, `CON-01`, `DES-02`, `FAIL-04`, `TEST-03` | 1) 行終端リセット・明示長境界（`Int32Array(n+1)`）・サロゲートペアコードポイント境界・`MAX_FORMATTING_PASSES = 8` を備えた右→左閉じ候補索引により、100 KB 未閉鎖強調 3 種がすべて **< 50 ms** で完了する。<br>2) `"𠮷__bar__𠮷"` 保護、短小文字列安全、行終端非跨ぎ、`"**a** and **b**"` → `"a and b"` 最短一致、既存テスト全件（`TEST-03`）が 100% 通過する。<br>検証：`pnpm verify` | `Autonomous` | `None` |
| `TASK-03` | **常時 `adapter.stat` 事前実サイズ遮断・TOCTOU 二重確認・Host/React 両層 `blocked` 解放**<br>対象：`src/obsidian/viewGuard.ts`, `src/obsidian/MindMapView.ts`, `src/obsidian/ObsidianHostAdapter.ts`, `src/sync/ports.ts`, `src/sync/FileCoordinator.ts`, `src/ui/App.tsx`, `src/main.ts`, `tests/obsidian/obsidianStub.ts`, `tests/obsidian/viewGuard.test.ts`, 新規 `tests/obsidian/mindMapViewReload.test.ts`, `tests/sync/fileCoordinator.test.ts`<br>対象外：Core パーサー層、作業ツリー未コミットの `DomNodeLayer.tsx` 等 | `None`（**`TASK-01` と完全並列実行可**） | `REQ-02`, `REQ-03`, `INV-01`, `CON-01`, `DES-03`, `RULE-02`, `FAIL-01`〜`FAIL-03`, `TEST-04`〜`TEST-08` | 1) 読込・書込前に毎回 `vault.adapter.stat(path)` で実サイズを確認し、**キャッシュ `file.stat.size` が上限以下（古い値）であっても実ディスクサイズが `> maxBytes + 3` なら `vault.read` および `vault.process` ともに `0 回`** で安全遮断される（`stat` 直後の TOCTOU 変化は事後 `utf8ByteLength` 二重確認で捕捉、`stat` 例外/`null` 時も未確認読込 0 回でフェイルクローズ）。<br>2) 事前遮断・事後 `blocked`・`ok → blocked` 遷移・読込例外の全経路で `MindMapView.lastRenderedSnapshot === null` かつ `App.tsx` 内の旧 `MindMapDocument` state/ref も `null` へ解放される。<br>3) PR #22（`73cc823`）の `fileStateChanges` 履歴ピン保護を維持しつつ、アンロード再オープン時の白紙防止、バックグラウンド読込例外の Unhandled Rejection 抑止、`blocked-document` 拒否時の即時再読込同期（`TEST-04`〜`TEST-08` 全通過）を満たす。<br>検証：`pnpm verify` | `Autonomous` | `None` |
| `TASK-04` | **ゼロコピー `hashTextRange`・遅延メモ化 `ownRangeHash`・逆順祖先先行照合・バケット遅延索引**<br>対象：`src/core/hash.ts`, `src/core/parser/treeBuilder.ts`, `src/sync/DraftStore.ts`, `src/core/view/topicResolver.ts`（`matchesAncestorTitlePath`, `createHistoryAnchor`, `resolveHistoryAnchor`）, `src/core/view/viewStateRemap.ts`, `tests/core/parser.test.ts`, `tests/core/topicResolver.test.ts`, `tests/core/viewStateRemap.test.ts`, `tests/sync/draftStore.test.ts`<br>対象外：`data.json` スキーマ・`ownRangeHash` ダイジェスト計算式自体 | `TASK-01`, `TASK-02`（`parser.test.ts` と `topicResolver.ts` の同一ファイル編集競合を防ぐため直列） | `NFR-02`, `INV-01`, `INV-02`, `CON-01`, `DES-04`, `RULE-03`, `FAIL-05`, `TEST-09`〜`TEST-12` | 1) `hashTextRange` とボトムアップ `subtreeRange` が全境界で既存と 100% 一致し、`{ ...node }.ownRangeHash` 列挙性も維持され、初期パース時のノードハッシュ計算が **0 回**。<br>2) ゼロアロケーション `matchesAncestorTitlePath`（`DraftStore` 2 箇所＋`topicResolver` の `createHistoryAnchor` / `resolveHistoryAnchor` 計 4 箇所）と `viewStateRemap` バケット遅延索引により、深さ 800 + 1.4 MB 本文ノートのパース＋履歴記録＋変更後 `resolveHistoryAnchor`＋同一親内編集・リマップ合計が **< 200 ms** で通過し、全フェイルクローズ回帰（`TEST-11`）が通過する。<br>検証：`pnpm verify` | `Autonomous` | `None` |
| `TASK-05` | **隔離 Obsidian Desktop 実機スモーク・メモリ解放確認（`GAP-01` 解消）**<br>対象：隔離テスト Vault（`.agents/skills/obsidian-vault-verify/SKILL.md` 手順。プロダクションコード変更なし、検証記録のみ `verification.md` 更新）<br>対象外：ユーザーのメイン Vault | `TASK-01`, `TASK-02`, `TASK-03`, `TASK-04` | `REQ-02`, `REQ-03`, `NFR-01`, `NFR-02`, `CON-02`, `TEST-13`, `TEST-14` | 1) `git status --short` で既存の別件未コミット 14 ファイルへの干渉 0 件を確認（`TEST-13`）。<br>2) 隔離 Obsidian Desktop で最悪構文ノート・深さ 800 リスト・10 MiB 超過ノート（`ok → blocked → アンロード再オープン → 縮小 ok`）を確認し、UI 停止ゼロ・Host/React 本文非保持・正常復帰を実測して `GAP-01` をクローズする。<br>検証：`pnpm verify` + `obsidian-vault-verify` | `Report Only` | `None` |

---

## 3. 実行順序（Wave 構成）と Design Drift 対応

```mermaid
flowchart LR
  T1["Wave 1: TASK-01\n(Transition-Forest O(L) & Regex Fix)"] --> T2["Wave 2: TASK-02\n(topicResolver Strip O(L))"]
  T3["Wave 1: TASK-03\n(Pre-read stat & Host/React Clear)"] --> T5["Wave 4: TASK-05\n(Isolated Obsidian E2E)"]
  T2 --> T4["Wave 3: TASK-04\n(Lazy ownRangeHash & Ancestor Match)"]
  T4 --> T5
```

- **並列実行ガイドライン**：
  - **Wave 1** では `TASK-01`（Core/View 構文スキャナ系）と `TASK-03`（Host/Sync/UI サイズガード・スナップショット解放系）の変更対象ファイルが 100% 非重複であるため並列実装が可能。
  - **Wave 2 (`TASK-02`) → Wave 3 (`TASK-04`)** は `topicResolver.ts` 等を共有するため直列に適用する。
  - 全タスク（`TASK-01`〜`TASK-05`）の変更対象ファイルは、作業ツリーの既存未コミット 14 ファイルと **重複 0 件** である。
- **Design Drift 発生時の対応**：
  - **D0**（内部補助関数名・ローカル変数名等の軽微調整）：自律修正して進行可。
  - **D1**（公開契約・計算量保証を変えない内部データ構造変更）：`design.md` の該当 `DES-xx` を同期更新し報告する。
  - **D2**（モジュール間責務・エラー型契約・テスト戦略の変更）：作業を一時停止し、`design.md`・`verification.md`・`tasks.md` の 3 文書を再評価・R2 再検証する。
  - **D3**（`ownRangeHash` のダイジェスト値変更、`maxBytes` 境界変更、`CLAUDE.md` 必須ルールへの抵触）：**即時作業停止**とし、更新案と Human Gate（`GATE-xx`）を起票して人間の承認を待つ。
