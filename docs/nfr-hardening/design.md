# Design: 非機能要件改善（NFR Hardening）

- **Baseline**: Branch `fix/m4-heading-code-and-md-links`（`HEAD`: `9f9f2ef1ea6ee7a86987b9c855895743ebd6cbaf` / ローカル `main`: `d3c134ac1bedcb84bcda5787bfdbcd78b82cdbc0` / `origin/main`・PR #20/#21 参照基準: `44f2adb`）、作業ツリー未コミット差分 14 ファイル（Level 3+ 角丸枠統一・`manifest.json` author 更新・`CLAUDE.md` ルール5追記・`docs/design.md` M4 検証事実追記等）＋未追跡 [map-editing-design.md](../map-editing-design.md)。関連並行 Open PR: PR #19（M4-c 枝切り出し）、PR #20（`8e1e449`, `DragOrigin` 保護）、PR #21（`372d06a`, `saveQueue` 直列化・`AllDraftsModal`・`pendingDeletes`/`rescues`）。仕様正本: [prd.md](../prd.md) (v0.5)・[design.md](../design.md) (v0.5)・[CLAUDE.md](../../CLAUDE.md)。
- **Mode / Depth**: `Execution Mode: Adaptive` / `Design Depth: Standard`
  - 分類根拠：Core・Sync・UI・Obsidian Host・CSS・検証ゲートの複数層に跨がり、`onExternalSettingsChange` における永続化データ調停、`FileCoordinator` 履歴 LRU 管理、カリング時ノード保持などの状態ライフサイクル変更を含むため `Lightweight` に適合しない。一方、決済・認証・機密データや破壊的データ移行を伴わず、全変更がコミット単位で切り戻し可能であるため `High Assurance` ではなく `Standard` と判定する。
- **Review Level**: 必須 `R2` / 実施済み `R2`（独立コンテキストの `research` サブエージェントによる初回設計書レビューに加え、外部コンテキスト設計レビュー Codex `#0d41c8ad` / `01a22b95` 及び第 2 回 `#c1136562` / `01a22b9c` を実施・反映済み。結果は Section 7 に記録）
- **Status**: `CONDITIONALLY READY`
  - 分類根拠：独立コンテキスト R2 レビュー（判定: `Pass with Fixes`）および Codex 外部設計レビュー第 1 回（`#0d41c8ad`）・第 2 回（`#c1136562`、P1×1・P2×2）の全指摘を反映し、すべての `NFR-*`・`INV-*`・`ADR-*`・`DES-*`・`FAIL-*`・`TEST-*`・`TASK-*` の追跡が整合した。`TASK-01`（実機レイアウト計算回数計測の追加）・`TASK-02`（削除・改名時の処理順厳密化）・`TASK-03`（非表示履歴合計上限の境界明示）の 3 件が条件を満たしたため、現行作業ツリーの未コミット差分（14ファイル）および Human Gate に干渉しない Wave 1（推奨着手順：`TASK-03` → `TASK-01` → `TASK-02`）を即時着手可能（`Ready`）とする（`TASK-01` の `App.tsx` のみ PR #20/#21 とのマージ順調整対象）。一方、作業ツリー既存差分と同一ファイルで衝突する `TASK-04`, `TASK-08`、依存タスク未完了の `TASK-06`, `TASK-07`、および Human Gate 待ちの `TASK-05` (`GATE-01`), `TASK-09` (`GATE-02`) は `Hold` とする。なお、設計上の着手可能判定は実装操作の許可を意味しない。

---

## 1. Summary / Scope

### 解決する問題（症状と原因の分離）
1. **大規模マップ描画の冗長再計算とイベント過負荷**
   - 症状：矢印キーによる選択移動、パン／ズーム、D&D、別ファイル更新のたびに UI がもたつく。
   - 原因：`App.tsx` で構造可視集合（`visibleNodeIds`）と選択連動ハイライト（`dimmedNodeIds`）が単一メモに結合されているため、選択変更だけで `computeLayout` が毎回再実行される。加えて `wheel`/`pointermove` の非集約 `setState`、ノード・エッジのメモ化欠如、Vault 全体の `metadataCache.on('changed')` による全ビュー再描画、テキスト計算時の逐次アロケーションが重なっている。
2. **マルチデバイス同期時の `data.json` 上書き（先祖返り）**
   - 症状：Obsidian Sync や Git 等で他端末から設定や下書きが同期されてもメモリ上の状態が更新されず、次の保存で外部変更を消す恐れがある。
   - 原因：`ThoughtForgePlugin` に Obsidian の `onExternalSettingsChange()` が未実装であり、設定スライダーもディスク書込を連続発行する。
3. **非表示ノートの Undo/Redo 全文履歴の無制限残留**
   - 症状：複数ノートを次々開いて編集すると、閉じたノートの編集前後 Markdown 全文（1 ファイル最大 5MB 文字数）がメモリ上に蓄積し続ける。
   - 原因：`FileCoordinator.histories` は `vault.on('delete')` 時のみ解放され、非表示ファイルに対するグローバル上限・LRU 回収がない。
4. **アクセシビリティ・i18n・OS 表記の不備（公開前残課題）**
   - 症状：スクリーンリーダーでツリー選択移動が読み上げられず、ダイアログのフォーカス移動／復帰や `prefers-reduced-motion` が未整備。また一部英語ハードコードと Windows/Linux でも macOS 固定の `⌘` 表記が残る。
   - 原因：キーボード操作のフォーカスが `.ito-root` に固定されたまま ARIA ツリー属性と連動しておらず、文言の一部と修飾キー表記が `Messages` 抽象化から漏れている。
5. **Obsidian Community Plugin 審査適合と CI 回帰検知の不足**
   - 症状：設定タブ先頭の見出し表記や CSS の `!important`（3箇所）が公式審査自動チェックで指摘されやすい。また `manifest.json`・`package.json`・`versions.json` の整合検証や Hook 依存警告のエラー化が未整備。

### 推奨案の要旨
- **可視状態二段分離 ＋ `rAF` 集約 ＋ 選択的メタデータ更新（`ADR-03`, `DES-01`〜`DES-03`）**：`visibleNodeIds` と `dimmedNodeIds` を分離して選択移動時のレイアウト再計算を 0 回にし、Pan/Zoom/D&D を `requestAnimationFrame` 集約＋`React.memo` 化、メタデータ更新は `changed → resolve → resolved` の全イベント列で表示中ノートと直接関連ノードのみに限定する。
- **`schemaVersion: 1` 維持の Read-Before-Write ＋ `onExternalSettingsChange` 非破壊マージ（`ADR-01`, `DES-04`）**：PR #21 の `saveQueue` 直列化と保存直前の `loadData()` 再検証を前提に、ローカルの未保存設定・未永続化下書き・削除保留を優先保持しつつ外部差分を取り込む（ただし Obsidian API の `loadData()`〜`saveData()` 間に OS ロック／CAS がない極小非アトミック I/O 窓の限界と復旧手段を `GAP-04` / `GATE-01` に明記）。
- **アクティブ保護付き `FileCoordinator` 履歴 LRU（`ADR-04`, `DES-05`）**：開いているマップとリンク履歴往復直後の Undo を壊さないよう、開いているビューのパスを保護（ピン留め）した上で、非表示ファイルの履歴だけをグローバル文字数／ファイル数上限で LRU 解放する。
- **名前空間付き `aria-activedescendant` ツリー ＋ 完全 i18n ＋ `!important` 全廃（`ADR-02`, `ADR-05`, `DES-06`）**：カリング時も選択／編集中ノードを DOM に保持し、`useId()` ベースの `aria-activedescendant`・ダイアログフォーカス管理・OS 別修飾キー・CSS 詳細度調整・ローカル整合検証スクリプトを整備する（GitHub Release 自動化のみ `GATE-02` 対象）。

### 主要なトレードオフ・利用者および既存機能への影響
- **主要なトレードオフ**：
  - `schemaVersion: 1` 互換と非破壊同期を最優先するため、マルチデバイスでの厳密な削除 Tombstone および OS レベルのファイルシステム CAS は持たない（ローカル `dirty` / `pendingDelete` 保護および書込直前 `loadData()` 調停と引き換えに、確定済み下書きの他端末同時復活リスクおよび `loadData()→saveData()` 極小 I/O 窓での外部版上書きリスクを受容・Sync 履歴等で復旧する）。
  - Pan/Zoom の `rAF` 集約（最大 1 フレーム ≒ 16ms の描画集約）および選択／編集中ノードのカリングピン留めにより、高速操作時のフレーム落ちと編集消失を防止する。
- **利用者・既存機能への影響**：
  - Markdown ファイルの内容・形式・既存ショートカット操作・下書き回復 UI は一切破壊されない。
  - 利用者には「大規模ノートでの矢印移動・フィルタ・パンの応答性向上」「同期後の設定・下書き保護」「スクリーンリーダー読み上げ・Win/Linux キー表記改善」のメリットがあり、非表示ファイルが 10 件（または 15M 文字）を超えた場合に限り古い閉じたノートの Undo 履歴が解放される。

### Non-Goals（今回やらないこと）
- PR #20（`DragOrigin` 保護）・PR #21（ローカル `saveQueue` 基本直列化・`AllDraftsModal`・下書き自動削除廃止）自体の再設計・巻き戻し。
- [map-editing-design.md](../map-editing-design.md)（C-01〜C-04：隙間ドロップ・記法変換・並置エディタ応答分離・中央コピー）の機能仕様設計。
- Markdown 本文への視覚・座標・ID データの書き戻し、および `data.json` の `schemaVersion: 2` への破壊的移行。
- HTML + SVG + React 19 描画アーキテクチャの Canvas / WebGL への置き換え（[prd.md](../prd.md) §5.3 で確定済み）。

---

## 2. Discovery / Evidence

| Evidence ID | 種別 | 確認事実 | 参照箇所・版・実行条件 | 設計への影響 |
|---|---|---|---|---|
| `EV-01` | `Normative` | 必須ルール 1〜5（Markdown 非破壊、`.ito-*` スコープ、`innerHTML`/`console.log`/既定ホットキー/deprecated API 禁止、終了ゲート `pnpm verify`、トピック同一性フェイルクローズ原則） | [CLAUDE.md](../../CLAUDE.md#L10-L22) | すべての設計変更はこの 5 原則に違反不可。CSS `!important` 解消も `.ito-*` スコープ内で完結させる必要がある。 |
| `EV-02` | `Normative` | PRD v0.5 の上限・公開基準・残確認項目（2MB / 5,000 トピック上限、3,000 超で警告、HTML+SVG+React 19 固定、Desktop 3 OS・ja/en i18n、公開前残確認：Win/Linux 実機とスクリーンリーダー） | [prd.md](../prd.md#L51-L88) | Canvas/WebGL 化は `FAIL`。スクリーンリーダーと 3 OS 表記は公開前必須の解消対象。 |
| `EV-03` | `Normative` | 4 層クリーンアーキテクチャ（Core の純粋 TS 維持、Obsidian 依存は `src/obsidian/` 隔離）、および `manifest.json` の `id` とフォルダ一致不変と `onExternalSettingsChange` 言及 | [design.md](../design.md#L6-L20) | OS 判定や Obsidian API は Core/UI へ直輸入せず、Host 層から引数・Port 経由で渡す。 |
| `EV-04` | `Implemented` | `App.tsx` で `visibility = computeVisibilityAndEmphasis(..., selectedId: effectiveSelectedId, ...)` が `layout = computeLayout(..., visibility.visibleNodeIds, ...)` の依存に入り、`focusMode` が `'off'`/`'fixed'` でも選択移動のたび再レイアウトされる。`filterQuery` に `useDeferredValue` なし | [App.tsx](../../src/ui/App.tsx#L559-L587), [filterFocus.ts](../../src/core/view/filterFocus.ts#L140-L239) | `visibleNodeIds`（`focusMode`/`selectedId` 非依存）と `dimmedNodeIds` を分離可能。 |
| `EV-05` | `Implemented` | `camera` state が `App.tsx` にあり、`ViewportCanvas` の `wheel` / `pointermove` が `rAF` なしで `setCamera` / `setActiveNodeDrag` を呼ぶ。`DomNodeLayer` / `SvgEdgeLayer` に `React.memo` なし。`resolveDropTarget` が毎 `pointermove` で `collectForbiddenDropIds` と全ノード走査を実行。`cullLayoutToViewport` は選択中/編集中ノードを強制保持しない | [App.tsx](../../src/ui/App.tsx#L252), [ViewportCanvas.tsx](../../src/ui/ViewportCanvas.tsx#L191-L216), [ViewportCanvas.tsx](../../src/ui/ViewportCanvas.tsx#L238-L338), [DomNodeLayer.tsx](../../src/ui/DomNodeLayer.tsx#L153), [SvgEdgeLayer.tsx](../../src/ui/SvgEdgeLayer.tsx#L17), [dragDrop.ts](../../src/ui/dragDrop.ts#L44-L50), [treeLayout.ts](../../src/core/layout/treeLayout.ts#L651-L698) | パン/ズーム/D&D の描画負荷低減と、画面外選択ノードへの `aria-activedescendant` 整合・編集中 `InlineEditor` アンマウント防止が必要。 |
| `EV-06` | `Implemented` | `main.ts` の `metadataCache.on('changed')` が Vault 内任意のノート変更でグローバル `version` を増やし `refreshAllViews()` → `getResolvedNodeImages` / `getBacklinks` を全ビュー再実行する。さらに `metadataCache.on('resolved')` も無条件で `markAllFresh()` + `scheduleMetadataRefresh()` を行っており、`obsidian.d.ts`（L6524-6533）の契約上、単一ファイルのリンク解決は `resolve(file)` で通知され、`resolved()` は初回ロード後もファイル変更のたびに毎回発火する | [main.ts](../../src/main.ts#L154-L162), [main.ts](../../src/main.ts#L291-L303), [ObsidianMetadataProvider.ts](../../src/obsidian/ObsidianMetadataProvider.ts#L26-L74), `node_modules/obsidian/obsidian.d.ts` (L6524-6533) | `changed(file)` だけでなく `resolve(file)` と初回後の `resolved()` を含めたイベント列全体で無関係ノート時の全ビュー更新を抑止する必要がある。 |
| `EV-07` | `Implemented` | `utf8ByteLength` が毎回 `textEncoder.encode(text)` で全文配列を確保。`treeBuilder` で各ノードごとに `lines.slice(...).join('\n')` を生成して `hashText` に渡している | [hash.ts](../../src/core/hash.ts#L3-L5), [treeBuilder.ts](../../src/core/parser/treeBuilder.ts#L120), [treeBuilder.ts](../../src/core/parser/treeBuilder.ts#L564) | バイト長・`ownRangeHash` の結果値を 1bit も変えずにアロケーション削減可能。 |
| `EV-08` | `Implemented` | `onExternalSettingsChange()` が現行 `main.ts`・PR #21 (`372d06a`) 双方で未実装。PR #21 では `saveQueue` に `persist(update)` を直列化し `DraftStore` に `pendingDeletes` / `rescues`（上限超過自動削除廃止）を導入したが、`persist()` は `loadData()` を再読込せずメモリ上の `this.pluginData` から `saveData(next)` で `data.json` 全体を上書きする。また `obsidian.d.ts` の `loadData()`（L7338）/ `saveData()`（L7347）に OS ファイルロック・CAS はなく、`Workspace.layoutReady`（L10718）・`Platform.isMacOS`・`onExternalSettingsChange()`（L7367）定義がある | [main.ts](../../src/main.ts#L132-L336), [settingsTab.ts](../../src/obsidian/settingsTab.ts#L148-L150), PR #21 (`372d06a`, `src/main.ts` L176-189), `node_modules/obsidian/obsidian.d.ts` (L7087, L7338-L7367, L10718) | 先行投入済みの `persist()` が外部版を読み込む前に上書きしないよう書込直前 Read-Before-Write 調停を導入し、API 非アトミック極小 I/O 窓の限界を明記する必要がある。 |
| `EV-09` | `Implemented` | `FileCoordinator` は 1 ファイル最大 100 件 / 500 万文字の `beforeRawText`/`afterRawText` を保持し、`vault.on('delete')` のみ解放。`MindMapView.navigateToMarkdownFile` は同一リーフ内 `setViewState` を使うためリンク遷移でも `onUnloadFile` が呼ばれる | [FileCoordinator.ts](../../src/sync/FileCoordinator.ts#L14-L28), [FileCoordinator.ts](../../src/sync/FileCoordinator.ts#L93-L95), [MindMapView.ts](../../src/obsidian/MindMapView.ts#L566-L589), [MindMapView.ts](../../src/obsidian/MindMapView.ts#L813-L838) | `onUnloadFile` 即時解放にするとマップ間リンク遷移後に履歴 Back した際 Undo できない。非アクティブ LRU が妥当。 |
| `EV-10` | `Implemented` | `DomNodeLayer` に直書き英語（`"Mind map topics"`, `"(untitled)"`, `"Topic note"`, `"Open topic note"`, `"Preserved non-map content"`, `"Inspect preserved blocks"`, `"Open link ..."`, `"Expand branch"`, `"Collapse branch"`）、`Toolbar` に `"Mind map controls"`、`NodePopover` L347 に `"(untitled)"`。`ja.ts`/`en.ts` に `[⌘0]`, `[⌘⇧0]`, `⌘Z` や `Cmd/Ctrl+` 固定表記。`App.tsx` L2113 の `.ito-root` が `tabIndex={0}` でフォーカスを受け、内側 `.ito-world` 内の `.ito-node-layer` が `role="tree"`・各 `treeitem` が `tabIndex` を持ち `aria-activedescendant` なし。`NodePopover`/`QuickStylePopover`/`Toolbar` フィルタに Focus Trap・復帰なし。ノートホバープレビューに `onFocus` なし。`settingsTab.ts` L26 に `setName(msg.heading).setHeading()`。`styles.css` に `!important` 3 箇所、`prefers-reduced-motion` なし | [DomNodeLayer.tsx](../../src/ui/DomNodeLayer.tsx#L43-L55), [DomNodeLayer.tsx](../../src/ui/DomNodeLayer.tsx#L192), [DomNodeLayer.tsx](../../src/ui/DomNodeLayer.tsx#L308-L454), [NodePopover.tsx](../../src/ui/NodePopover.tsx#L336-L347), [QuickStylePopover.tsx](../../src/ui/QuickStylePopover.tsx#L68-L100), [Toolbar.tsx](../../src/ui/Toolbar.tsx#L105), [Toolbar.tsx](../../src/ui/Toolbar.tsx#L225-L240), [App.tsx](../../src/ui/App.tsx#L2113-L2118), [ja.ts](../../src/i18n/ja.ts#L26-L27), [settingsTab.ts](../../src/obsidian/settingsTab.ts#L26), [styles.css](../../styles.css#L3-L6), [styles.css](../../styles.css#L258), [styles.css](../../styles.css#L298) | 審査指摘回避（先頭見出し・`!important`）、3 OS キー表記統一、3 ダイアログ＋ツリー構造の a11y 修正対象。 |
| `EV-11` | `Implemented` | `eslint.config.mjs` で `'react-hooks/exhaustive-deps': 'warn'`。`vitest.config.ts` は `environment: 'node'`（`jsdom` / `@testing-library/react` 非搭載）。`ci.yml` は `pnpm verify` のみで `manifest.json`/`package.json`/`versions.json` 一致チェックや Release ワークフローなし。`tests/core/layout.test.ts` L86-113 に 3,000 トピック parse+layout `<1500ms` は既にあるが、5,000 トピック上限・Dry-Run 時間・選択移動時の再レイアウト抑止テストはなし | [eslint.config.mjs](../../eslint.config.mjs#L61), [vitest.config.ts](../../vitest.config.ts#L11-L12), [ci.yml](../../.github/workflows/ci.yml#L12-L24), [layout.test.ts](../../tests/core/layout.test.ts#L86-L113) | Unit テストは Node 上の純粋／静的検査とし、実ブラウザ DOM ライフサイクルは隔離 Obsidian E2E に割り当てる。 |
| `EV-12` | `Observed` | Baseline (`9f9f2ef` + 作業ツリー差分) 上で `pnpm typecheck` 通過、`pnpm lint` 通過（0エラー/0警告）、`pnpm test` 19 ファイル 116 テスト全通過（937ms）、`main.js` 443KB（本番 React 同梱・`process.env.NODE_ENV` 残存 0） | 2026-11-30 実測コマンド結果 | リグレッション基準線が健全であることを確認。 |

### 調査範囲・矛盾・探索終了理由
- **調査済み範囲**：`src/` 全層の関連モジュール（`main.ts`, `core/hash.ts`, `core/model.ts`, `core/parser/treeBuilder.ts`, `core/layout/treeLayout.ts`, `core/view/{filterFocus,topicPresentation}.ts`, `sync/{DraftStore,FileCoordinator,ports}.ts`, `obsidian/{MindMapView,ObsidianMetadataProvider,ObsidianHostAdapter,settingsTab,commands,viewGuard,ConfirmModal}.ts`, `ui/{App,ViewportCanvas,DomNodeLayer,SvgEdgeLayer,NodePopover,Toolbar,QuickStylePopover,InlineEditor,dragDrop,keyboardGuard}.ts*`, `i18n/{index,ja,en}.ts`）、`styles.css`, 設定ファイル群、GitHub Open PR #19/#20/#21 の差分構成。
- **未調査範囲**：実機 Obsidian（Chromium Renderer）における 3,000〜5,000 トピック時の実フレーム時間（ms）、実スクリーンリーダー（macOS VoiceOver / Windows NVDA）でのフォーカス読み上げ挙動、Windows/Linux 実機でのフォント描画と IME 修飾キー表示。
- **検出した仕様矛盾**：
  1. 削除済みノートの孤立下書き扱い：メモリ／ストレージ肥大化防止の観点では自動整理が望ましいが、PR #21 で「下書きは件数／サイズ超過や削除を理由に自動消去せず、`AllDraftsModal` でユーザーに回収・明示破棄させる」方針が採られた。本設計では **無断自動削除を行わない** 方針を正とし、`GATE-01` で未解決・長期滞留下書きの扱いを明示確認する。
  2. 作業ツリーの未コミット差分（[DomNodeLayer.tsx](../../src/ui/DomNodeLayer.tsx)、[treeLayout.ts](../../src/core/layout/treeLayout.ts)、[manifest.json](../../manifest.json) 等）が現行ブランチに存在するため、実装着手時は対象タスク単位のステージング境界（[AGENTS.md](../../AGENTS.md) 準拠）を厳守する必要がある。
- **探索終了理由**：設計判断・制約照合・ADR 比較・テスト導出に必要な全ソースと並行 PR 境界を特定し、追加探索で設計判断が覆る可能性が低いため終了条件を満たした。
- **残余リスク**：①Node テスト環境（`vitest`）の制約上、実際の Chromium DOM 上でのフレーム時間と実スクリーンリーダーの読み上げ品質は実装後 E2E まで未確定（`GAP-01`, `GAP-02`）。②並行 PR（#19〜#21）および作業ツリー既存差分のマージ順序によりリベース調整が発生する可能性（`GAP-03`）。③マルチデバイス同期（Obsidian Sync 等）での実ファイル競合再現試験が未実施であり、`loadData()`/`saveData()` に OS ファイルロック・CAS がないため極小非アトミック I/O 窓が残存する（`GAP-04`）。

---

## 3. Requirements / Constraints

| ID | 要件・不変条件 | 根拠 | 受入条件・検証可能な判定（観測可能な振る舞い） |
|---|---|---|---|
| `NFR-01` | **選択移動・フィルタ時のレイアウト計算効率** | `EV-04`, `EV-07` | 1) `focusMode` が `'off'` または `'fixed'` の状態で選択ノードを移動した際、ツリーレイアウト計算の呼び出し回数が **0 回** であること。2) 3,000〜5,000 トピックのフィルタ入力中、入力値が遅延反映され、`utf8ByteLength` と `ownRangeHash` が従来実装と **100% 一致する結果** をより少ない一時文字列・バイト配列生成で返すこと。 |
| `NFR-02` | **高頻度インタラクション（Pan/Zoom/D&D）の描画負荷抑制** | `EV-05` | 1 描画フレーム（1 `rAF` 周期）内に複数の `wheel` / `pointermove` イベントが発生してもカメラ更新・D&D ヒット判定の適用が最大 1 回へ集約され、非変更ノードおよびエッジの再レンダーが抑止されること。ドラッグ中の循環防止対象探索はドラッグ開始時の 1 回のみ実行されること。 |
| `NFR-03` | **メタデータ更新の選択的伝播** | `EV-06` | 表示中マップでもその参照元（既知 Backlink 元を含む）でもない無関係な `.md` の編集に伴う **`changed(file) → resolve(file) → resolved()` の一連のイベント列全体を通して**、開いているマップの埋め込み画像解決やビュー再描画が **0 回** であること（初回コールドスタート完了時の最初の `resolved()` を除く）。一方、`changed(file)` または遅延 `resolve(file)` で確定するリンクの**追加**と**削除**の双方が Backlink 表示へ反映されること。 |
| `NFR-04` | **外部設定・下書き変更との非破壊同期** | `EV-03`, `EV-08` | 外部で `data.json` が更新された際、プラグイン再起動なしで最新設定と他端末下書きを取り込み、ローカルで変更中の設定・未永続化下書き・削除保留下書きを巻き戻さないこと。さらに `onExternalSettingsChange()` より先に `saveQueue` 上のローカル `persist()` が走る書き込み順序でも、書込直前 `loadData()`（Read-Before-Write）により外部追加下書きや非競合設定を消さずにマージ保存すること（ただし `loadData()`〜`saveData()` 極小非アトミック I/O 窓で保全できない外部版については復旧手段を明示する）。スライダー操作時は UI を即時反映しつつディスク書込をデバウンスすること。 |
| `NFR-05` | **Undo/Redo 履歴のメモリ上限管理と継続性** | `EV-09` | 現在開いているビューのノートの履歴および最近の履歴を保持したまま、非表示ノートの履歴総量が設定上限（ファイル数／総文字数）を超えた場合に最も古い非アクティブファイルから履歴が解放され、メモリ増加が有界になること。 |
| `NFR-06` | **キーボード操作・スクリーンリーダー・モーション配慮（a11y）** | `EV-02`, `EV-10` | 1) マップ上の矢印キー移動で `aria-activedescendant` と `aria-posinset` / `aria-setsize` が更新され、選択中および編集中のノードが画面外へパンされても DOM 上に保持されること。2) 詳細・スタイル・フィルタ各ダイアログ開閉でフォーカスが適切に移動・復帰し、Tab がダイアログ外へ漏れないこと。3) ノートプレビューがキーボードフォーカスでも開閉でき、`prefers-reduced-motion: reduce` 時に CSS トランジションが無効化されること。 |
| `NFR-07` | **完全 i18n 化と OS 準拠の修飾キー表記** | `EV-02`, `EV-10` | すべての UI ラベル・ARIA ラベル・プレースホルダに英語直書きが残らず `ja`/`en` 辞書へ統一され、ショートカット表記が macOS（`⌘` 等）と Windows/Linux（`Ctrl+` 等）で切り替わること。 |
| `NFR-08` | **Obsidian 公開審査適合と CI 回帰防止ゲート** | `EV-01`, `EV-10`, `EV-11` | 1) 設定タブ先頭にプラグイン名／`settings` 見出しが存在せず、`styles.css` 内の `!important` が **0 件**、すべての CSS ルールが `.ito-*` スコープを維持すること。2) `eslint` の `react-hooks/exhaustive-deps` が `error` で通過すること。3) `manifest.json`・`package.json`・`versions.json` のバージョン整合検証および 5,000 トピック上限の性能回帰テストが自動検証できること。 |
| `INV-01` | **Markdown 正本・非破壊原則** | `EV-01` | 本設計のすべての改善において Markdown 本文への視覚・状態情報の書き戻しは 0 バイトであり、全パーサー／パッチ／Dry-Run の既存不変条件とバイト出力が完全に一致すること。 |
| `INV-02` | **下書き保全・フェイルクローズ原則** | `EV-01`, `EV-08` | ローカルの未確定下書きや編集中入力をいかなるローカル操作・外部同期通知・カリング・メモリ解放でもサイレント消失させず、トピック同一性を証明できない場合の選択・復元は未選択／確認 UI へフェイルクローズすること。なおマルチデバイス外部同期版に関しては `DES-04` に定義した保全成立条件（書込直前 Read-Before-Write）と OS 非アトミック I/O 窓の限界・復旧境界（`FAIL-01`, `GAP-04`）に従う。 |
| `INV-03` | **Obsidian 公開審査・4 層分離規約** | `EV-01`, `EV-03` | `src/core/` と `src/ui/` は `obsidian` / `electron` パッケージを直接インポートしない。`innerHTML`・`console.log`・既定ホットキー・deprecated API・`.ito-*` 外グローバル CSS セレクタを使用しない。 |
| `INV-04` | **PR #20 / PR #21 との契約互換** | Baseline, `EV-08` | PR #20 の `DragOrigin` 保護契約および PR #21 の `saveQueue`・`pendingDeletes`・`rescues` 契約を破壊せず拡張すること。 |
| `INV-05` | **カリング中編集入力の安全保全** | `EV-05`, `INV-02` | `InlineEditor` 起動中にパン／ズームを行っても、編集中ノードがカリングでアンマウントされて意図しない `onDiscard` 発火や入力中断を起こさないこと。 |

### Constraints / Preferences / Architectural Drivers / Assumptions / Unknowns
- **必須制約**：Obsidian Community Plugin ガイドライン準拠（`EV-01`, `INV-03`）、`schemaVersion: 1` の旧版クライアント互換・非破壊維持、外部 npm 依存を増やさずにローカル完結で検証可能であること（`ADR-05`）、プロダクションコード無変更（今回の設計フェーズ範囲）。
- **選好（Preferences）**：変更は独立した機能単位で小さく可逆であること。既存の PR #20/#21 の設計方針に自然に積み上げること。
- **Architectural Drivers**：①3,000〜5,000 トピック時の対話応答性維持（`NFR-01`, `NFR-02`, `NFR-03`）、②同期競合・編集中の絶対非破壊（`NFR-04`, `INV-01`, `INV-02`, `INV-05`）、③Obsidian 公開基準・3 OS・a11y 適合（`NFR-06`, `NFR-07`, `NFR-08`）。
- **Assumptions**：`Obsidian` 実行環境は `window.requestAnimationFrame`、CSS `@media (prefers-reduced-motion: reduce)`、React 19 `useId()`・`useDeferredValue()` をサポートする（`minAppVersion: "1.8.0"` は Chromium ベースのデスクトップ Electron を前提とするため妥当）。
- **Unknowns**：実 Vault 規模での実測フレーム時間（ms）、実スクリーンリーダーでの読み上げ UX 評価、PR #19/#20/#21 のマージ順、マルチデバイス実同期競合（`loadData`/`saveData` 極小 I/O 窓を含む）（→ `GAP-01`〜`GAP-04` へ記録）。

---

## 4. Decision Records

### ADR-01 — `onExternalSettingsChange` における `data.json` 競合調停方式
- **Authority / 状態**: `Approval Required` (`GATE-01`) / `Proposed`
- **関連要件 / 必須制約**: `NFR-04`, `INV-02`, `INV-04`

| 選択肢 | 構造・振る舞い | 制約判定 | 利点・欠点・リスク | 可逆性・運用負荷 |
|---|---|---|---|---|
| **A: `loadData()` でメモリ全体を単純置換** | `onExternalSettingsChange` で `parseStoredPluginData(await this.loadData())` を読み、ローカル状態を丸ごと上書きする。 | **FAIL** (`INV-02`・`INV-04` 違反) | 実装は最小だが、ローカルで編集中の設定・未永続化下書き・PR #21 の `pendingDeletes` を消失させ、削除済み下書きを復活させる重大リスクがある。 | 高 / 低 |
| **B: `schemaVersion: 1` 維持 ＋ `saveQueue` Read-Before-Write ＋ 3-way 競合コピー分岐 ＋ Dirty/PendingDelete 保護マージ（推奨）** | `onExternalSettingsChange` と `persist()` を同一 `saveQueue` で直列化する。さらに `persist()` は保存直前に `await this.loadData()` を実行して直近の既知ディスクスナップショット（`lastSyncedRawJson` および `lastSyncedTextByDraftId`）と比較し、外部変化があればその場で `DES-04` マージ（ローカル `dirtySettingKeys`・`dirtyRevisionByDraftId`・`pendingDeletes`・`rescues` 優先保持）を適用してから `saveData()` する。特に**同一 `draftId` でローカル `dirty` かつ外部も前回同期本文から更新（別本文）**のときは外部版も新規 `draftId` 競合コピーとして分岐保持（`!dataWritable` 時は `rescues` `concurrent-edit` 退避）する（未知/破損スキーマ時は `dataWritable = false` で保護停止）。 | **PASS** | 先行エンキュー済みローカル `persist()` による外部追加下書きの上書き消去と、**同一 `draftId`・別本文編集での外部版消失の双方を防ぎつつ**、旧版端末互換（`schemaVersion: 1`）とローカル操作保護を両立できる。**欠点**：①Tombstone・世代番号不在（`clean × removed` 及び保存後 `clean × updated` の意図解釈に曖昧さが残る）、②Obsidian API に OS ロック／CAS がないため `loadData()` 完了〜`saveData()` 完了間の極小 I/O 窓に発生した外部更新は上書きされ得る（`GAP-04`）。 | 高 / 中 |
| **C: `schemaVersion: 2` へ上げて削除 Tombstone 配列を永続化** | `data.json` に `deletedDraftIds` 等の Tombstone と端末別ベクタクロックを持たせる。 | **FAIL**（必須制約：`schemaVersion: 1` 旧版端末互換違反） | 端末間の削除伝播が厳密になる。**欠点**：現行 `main.ts` L53 は `schemaVersion !== 1` を未知バージョンとして `writable = false`（書込停止）にするため、旧版プラグイン稼働中の別端末で一切設定・下書きが保存できなくなる。 | 低 / 高 |

- **推奨案と根拠**：**Option B** を推奨。旧版端末の保存機能を壊さず（`schemaVersion: 1` 維持）、書込直前 Read-Before-Write と同一 `draftId` 3-way 競合コピー分岐により、先行キュー待機中の上書きおよび `dirty × updated` での外部本文消失を防ぎ、ローカルの未確定操作も保護できる現実的かつ非破壊な調停方式であるため。
- **不採用理由**：A はデータ消失リスク（`INV-02`）で `FAIL`。C は旧版クライアントが `dataWritable = false` に陥る互換制約違反で `FAIL`。
- **受け入れるトレードオフ**：①`schemaVersion: 1` には親世代リビジョン／Tombstone がないため、ローカル編集完了（`clean`）状態の `draftId` が他端末で更新／削除された場合（`clean × updated` / `clean × removed`）、形式上「他端末での順次更新・削除」と「オフライン並行編集後の古い同期データ到着」を完全には区別できない（`GATE-01` で両版保全範囲と保護／簡潔のどちらを優先するかを選択する）。②Obsidian 公開 `loadData()`/`saveData()`（`obsidian.d.ts` L7338-7347）に OS レベルのファイルロック／アトミック CAS が存在しないため、`persist()` の直前 `loadData()` 開始以前（および完了直前まで）にディスクへ届いた外部版は保全できる一方、`loadData()` 完了〜`saveData()` 書込完了（または既に発行中の `saveData` I/O 実行中）の極小時間窓に別端末 Sync が `data.json` を書き換えた場合だけは外部版が上書きされ得る。その場合の復旧は、別端末側メモリ／開いているビューからの再保存、Obsidian Sync バージョン履歴（または Git 履歴）からの復元、およびローカル `rescues`（`AllDraftsModal`）回収による。
- **最も有力な反論 / 再評価条件**：別端末で頻繁に下書き削除と同期衝突が起き、Tombstone 不在や親リビジョン不在、あるいは非アトミック窓での上書きが実運用で問題化する場合、十分な移行期間とバージョン互換告知を前提に `schemaVersion: 2`（C）や外部ファイルのチェックサム記録方式を再評価する。
- **Gate 参照**: `GATE-01`（`dirty × updated` を含む外部版保全境界、および `schemaVersion: 1` 制約下の `clean × removed`・保存後 `clean × updated` の扱い確定）。

---

### ADR-02 — マインドマップツリーのスクリーンリーダー選択通知・フォーカスモデル
- **Authority / 状態**: `Report Only` / `Proposed`
- **関連要件 / 必須制約**: `NFR-06`, `INV-03`, `INV-05`

| 選択肢 | 構造・振る舞い | 制約判定 | 利点・欠点・リスク | 可逆性・運用負荷 |
|---|---|---|---|---|
| **A: Roving `tabIndex` で選択ノード DOM に実 `.focus()`** | 選択移動のたびに `DomNodeLayer` 内の `[role="treeitem"]` 要素へ直接 `focus()` する。 | **PASS** | 標準 ARIA パターンに近い。**欠点**：CSS `transform: scale(...) translate3d(...)` 空間内の絶対配置要素に `.focus()` するとブラウザが `.ito-canvas-viewport` や親要素を自動スクロールしてカメラ座標と描画がズレるリスクがある。また内部ボタン（タスク・タグ・折りたたみ）との `Enter`/`Space` フォーカス競合も生じる。 | 中 / 中 |
| **B: 単一ツリーコンテナフォーカス ＋ `useId()` 名前空間 `aria-activedescendant` ＋ カリングピン留め（推奨）** | キーボード操作用のフォーカス受皿をステージ内キャンバスコンテナ（`.ito-canvas-viewport`、`role="tree"`）に置き、`tabIndex={0}` と `aria-activedescendant={activeNodeDomId}` を付与する（内側 `.ito-world`/`.ito-node-layer` は `role="none"`、各 `treeitem` は `tabIndex` なし）。選択ノード・編集中ノードはビューポート外でもカリング対象からピン留め除外して DOM に残し、ID は `useId()` 接頭辞で衝突を防ぐ。 | **PASS** | カメラ transform 空間と干渉せず、既存の単一キーボードディスパッチ（`canvasTreeRef` 等＋`MindMapView` スコープ）と完全調和する。複数マップペインを同時表示しても `id` 重複が起きない。**欠点**：ブラウザ／スクリーンリーダーの仮想カーソル操作時の読み上げ検証が実機で必要（`GAP-02`）。 | 高 / 低 |
| **C: 画面外を含め全件を `sr-only` ツリーとして別 DOM 構築** | 描画層とは別に非表示のセマンティックツリー（最大 5,000 要素）を常時維持する。 | **PASS** | カリングと完全に独立する。**欠点**：5,000 ノードの二重 DOM 生成・更新が性能要件（`NFR-01`/`NFR-02`）と衝突する。 | 中 / 高 |

- **推奨案と根拠**：**Option B** を推奨。描画用の絶対座標・ズーム空間（`.ito-world`）の安定性と既存の単一フォーカス操作モデルを壊さず、複数ビュー間の ID 衝突とカリング時の ARIA 参照切れを同時に解決できるため。
- **不採用理由**：A はカメラ位置の意図しないブラウザスクロール誘発と内部操作ボタンとのフォーカス競合リスク、C は大規模マップでの二重 DOM 負荷が理由。
- **受け入れるトレードオフ**：DOM 上の実際の `document.activeElement` はコンテナに留まり、個々の `treeitem` の位置強調は `aria-activedescendant` とビジュアル選択スタイルで担う。一部古い支援技術での相性は `GAP-02` で実機確認する。
- **最も有力な反論 / 再評価条件**：実スクリーンリーダー検証（`GAP-02`）で特定環境が `aria-activedescendant` を読み上げない場合、ピン留めされた選択ノードに対する不可視 `aria-live="polite"` アナウンス領域の補助追加を検討する。

---

### ADR-03 — 描画・レイアウト・メタデータ更新パイプライン最適化
- **Authority / 状態**: `Autonomous` / `Proposed`
- **関連要件 / 必須制約**: `NFR-01`, `NFR-02`, `NFR-03`, `INV-01`, `INV-03`

| 選択肢 | 構造・振る舞い | 制約判定 | 利点・欠点・リスク | 可逆性・運用負荷 |
|---|---|---|---|---|
| **A: Visibility 二段分離 ＋ `rAF` 集約 ＋ メモ化 ＋ 対象限定メタデータ更新（推奨）** | `filterFocus.ts` で「構造可視集合（折りたたみ・フィルタ）」と「Focus/選択連動減光（`dimmedNodeIds`）」を分離し、`useDeferredValue` でフィルタ遅延。`ViewportCanvas` で `wheel`/`pointermove` を `rAF` 集約し、`TopicNodeCard` / `SvgEdgeLayer` を `React.memo` 化。`ObsidianMetadataProvider` はファイル別 Embed 版数と Backlink 逆引き対象集合を保持して無関係通知をスキップ。 | **PASS** | 既存の宣言的 React 19 アーキテクチャ・テスト容易性・PR #20 境界を維持したまま、ボトルネックを段階的に解消できる。 | 高 / 低 |
| **B: カメラの React State 廃止 ＋ 命令的 DOM `transform` 直操作** | `camera` を React state から完全に外し、ドラッグ／ホイール中は DOM `.ito-world` の `style.transform` だけを直接書き換え、停止後にカリング同期する。 | **PASS** | React 再レンダー回数は最小。**欠点**：カリング境界（300px マージン）を超える高速パン時に画面端が空白になり、ズーム割合表示や D&D プレビューとの同期・React テストの複雑度が跳ね上がる。 | 低 / 高 |
| **C: Canvas 2D / WebGL レンダラーへ全面移行** | DOM + SVG ハイブリッドを廃止し Canvas で全描画する。 | **FAIL** (`EV-02` PRD §5.3・`NFR-06` 違反) | スコープ外かつ、テキスト選択・タグピル・インライン入力・DOM ARIA ツリーと相反する。 | 極低 / 極高 |

- **推奨案と根拠**：**Option A** を推奨。現状の 4 層設計と宣言的 React モデルを保ったまま、計測可能な計算量削減（選択時 `computeLayout` 0 回化、1 フレーム 1 更新、対象ファイル限定メタデータ更新）を達成できる。
- **不採用理由**：C は PRD 違反で `FAIL`。B は高速パン時の白紙露出と D&D・HUD との状態不整合リスクに見合わない。
- **受け入れるトレードオフ**：`rAF` 集約により極小（最大 1 フレーム ≒ 16ms）の更新集約が入るが、体感遅延よりフレーム落ち抑止の利益が大きい。また `TopicNodeCard` へはプリミティブ・安定参照 Props のみを渡す制約が生じる。
- **最も有力な反論 / 再評価条件**：5,000 トピックかつ全展開表示のように `culled.nodes` 自体が常時数百件以上になり `rAF` + `React.memo` でも 16ms を超える場合は、Pan 中だけ一時的に `camera` 確定デバウンスを併用する拡張を検討する。

---

### ADR-04 — `FileCoordinator` の Undo/Redo 履歴メモリ上限管理
- **Authority / 状態**: `Report Only` / `Proposed`
- **関連要件 / 必須制約**: `NFR-05`, `INV-01`, `INV-02`

| 選択肢 | 構造・振る舞い | 制約判定 | 利点・欠点・リスク | 可逆性・運用負荷 |
|---|---|---|---|---|
| **A: `onUnloadFile` で履歴即時破棄** | `MindMapView.onUnloadFile` で `fileCoordinator.clearHistory(file.path)` を呼ぶ。 | **PASS** | 最も単純。**欠点**：マップ間リンク遷移（`MindMapView.navigateToMarkdownFile`）でも `onUnloadFile` が発火するため、A → B へ飛んで「履歴を戻る」で A に戻った途端 A の Undo 履歴が消える。 | 高 / 低 |
| **B: アクティブ保護付き非表示履歴のグローバル LRU 上限（推奨）** | 各ファイルの最終アクセス順（LRU）と総文字数合計を `FileCoordinator` で追跡。開いている任意の `MindMapView` が表示中のファイル群を「保護対象（pinned）」とし、保護対象外ファイルの履歴が件数上限または総文字数上限を超えた場合に最も古い非アクティブファイルから履歴を解放する。 | **PASS** | 複数タブで開いているノートや直前まで開いていたノート（リンク往復を含む）の Undo を壊さず、メモリ消費をグローバル上限内に抑えられる。 | 高 / 低 |
| **C: 差分（行パッチ／逆デルタ）圧縮履歴へ変更** | `beforeRawText`/`afterRawText` 全文保持を差分テキスト保持へ変更する。 | **PASS** | メモリ効率は高い。**欠点**：既存の「外部編集と 1 文字でも違えば確実にフェイルクローズする厳密 CAS 照合（`currentRaw !== expectedCurrentRaw`）」およびテスト群を複雑化し、改行や行オフセットずれのリスクを増やす。 | 中 / 高 |

- **推奨案と根拠**：**Option B** を推奨。`FileCoordinator` の厳密な全文 CAS Undo/Redo モデル（`EV-09`）を 1 ミリも弱めることなく、閉じられた多数のノートの履歴蓄積だけを確実に抑止できる。
- **不採用理由**：A はリンク遷移＋履歴バック時の Undo 消失、C は複雑性と CAS 安全性トレードオフが見合わない。
- **受け入れるトレードオフ**：設定上限を超えた多数の別ファイルを次々開き直した後に古いファイルへ戻った場合、その古いファイルの Undo 履歴は解放済みになる（ただし Markdown ファイル自体と `DraftStore` は一切影響を受けない）。また既定 1,500 万文字上限は**非表示（非ピン留め）ノートの履歴合計**に適用されるため、多数のマップタブを同時に開いたまま編集した場合のアクティブ履歴は最大 `開いているマップ数 × 1 ファイル上限（500 万文字）` まで保持される（多数タブ同時開時の総メモリ量は実装後に確認する）。
- **最も有力な反論 / 再評価条件**：単一ファイルの上限（現在 500 万文字）自体が大きすぎるモバイル等への展開（Phase 3）時は、ファイル単位上限とグローバル上限の双方を縮小設定できるようにする。

---

### ADR-05 — Obsidian 公開審査適合と CI/Release ゲート範囲
- **Authority / 状態**: ローカルコード・CI 検証範囲 `Autonomous` / Release ワークフロー追加のみ `Approval Required` (`GATE-02`) / `Proposed`
- **関連要件 / 必須制約**: `NFR-08`, `INV-03`

| 選択肢 | 構造・振る舞い | 制約判定 | 利点・欠点・リスク | 可逆性・運用負荷 |
|---|---|---|---|---|
| **A: コード内審査適合 ＋ 外部依存ゼロのローカル検証スクリプト（推奨：自律範囲）** | 先頭見出し削除、`styles.css` `!important` 撤去、`exhaustive-deps: 'error'` 化、Node 標準モジュールのみのバージョン整合チェック（`scripts/check-versions.mjs`）と性能スモークテストを `pnpm verify` / CI へ統合する。 | **PASS** | `pnpm` ロックファイルや外部依存を増やさず（`pnpm-workspace.yaml` の `allowBuilds` 制約にも影響しない）、決定的な自動検証を増やせる。 | 高 / 低 |
| **B: Option A ＋ `manifest.version` 一致タグ Push 時の GitHub Release 自動公開ワークフロー** | `contents: write` 権限を持つ `.github/workflows/release.yml` を追加し、`manifest.version` と一致するタグ（例: `0.1.0`）Push 時に `manifest.json`・`main.js`・`styles.css` を自動添付する。 | **PASS**（公開副作用を伴うため `GATE-02` 要承認） | リリース作業の手動ミスを防げる。**欠点**：GitHub Actions の書込権限設定とリポジトリ側の Release 運用ポリシー決定が必要。 | 高 / 中 |
| **C: `eslint-plugin-obsidianmd` を devDependencies へ導入** | コミュニティ公式 ESLint プラグインを追加してルール検査する。 | **UNKNOWN**（依存互換・`pnpm-lock.yaml` 更新・`allowBuilds` 確認未実施） | 自動検査網羅性は上がるが、外部 npm 依存追加・React 19 / ESLint 9 フラット設定との互換確認が必要で、今回の自律設計根拠では `PASS` 扱いできない。 | 中 / 中 |

- **推奨案と根拠**：自律進行範囲は **Option A** を推奨し、Release ワークフロー追加（**Option B 差分**）は `GATE-02` で人間承認を得てから別タスク（`TASK-09`）として実施する。
- **不採用理由**：C は依存関係互換と `allowBuilds` の事前確認がないため `UNKNOWN` を `PASS` とみなさない規則により不採用。
- **受け入れるトレードオフ**：プラグイン本体以外の審査ルール（例：`eslint-plugin-obsidianmd` 固有の新規チェック）は `eslint.config.mjs` の現行ルール＋手動点検＋ローカル整合スクリプトで担保する。
- **最も有力な反論 / 再評価条件**：`obsidian-releases` PR 提出時に新しい自動レビュー指摘を受けた場合、その時点で `eslint-plugin-obsidianmd`（Option C）の互換検証と導入を改めて検討する。
- **Gate 参照**: `GATE-02`（Release ワークフロー新設と `contents: write` 権限・タグ形式の承認）。

### ADR 間の整合性
- **`ADR-02` × `ADR-03`**：`ADR-02` で `aria-activedescendant` の参照先と編集中ノードを DOM 上に残すため、`ADR-03` の `cullLayoutToViewport` に `pinnedNodeIds` 引数を設け、選択中ノード・編集中ノードをカリング除外する。これにより `React.memo` 化してもカリングの整合と `INV-05`（編集保護）が両立する。
- **`ADR-01` × `ADR-04` × `INV-04`**：`ADR-01` は PR #21 の `saveQueue`・`pendingDeletes` をそのまま拡張し、`ADR-04` は `FileCoordinator` のメモリ内 Undo 履歴のみを扱うため、`DraftStore` や `data.json` のデータ安全性に干渉しない。
- **`ADR-03` × `ADR-05`**：`ADR-05` で `react-hooks/exhaustive-deps` を `error` 化する一方、`ADR-03` で導入する `rAF` クリーンアップや安定コールバックはすべて依存配列違反のない ref／`useCallback` パターンで記述し、lint エラー 0 件を保つ。

---

## 5. Proposed Design

### 全体フロー（非同期メタデータ・外部設定同期・UI 描画境界）
```mermaid
flowchart LR
  MC["Obsidian metadataCache"] -->|"changed(file) / resolve(file) / 初回resolved"| MP["ObsidianMetadataProvider"]
  MP -->|"対象パス・既知Backlink関連時のみ通知"| MV["MindMapView / App"]
  OSYNC["外部同期 (data.json 更新)"] -->|"onExternalSettingsChange() + 直前loadData()"| SQ["saveQueue (Read-Before-Write + 直列調停)"]
  ST["SettingsTab / QuickStyle"] -->|"250msデバウンス書込"| SQ
  DS["DraftStore (dirty / pendingDeletes)"] --> SQ
  SQ -->|"非破壊マージ後リフレッシュ"| MV
  MV -->|"選択移動: focusMode !== 'follow' なら計算省略"| VIS["Visibility 2段分離"]
  VIS -->|"rAF 集約 + pinnedNodeIds"| VC["ViewportCanvas (React.memo 層)"]
```

### DES-01 — Visibility 二段分離・遅延フィルタ・省アロケーションハッシュ補助
- **関連**: `NFR-01`, `ADR-03`, `INV-01`
- **対象**: [filterFocus.ts](../../src/core/view/filterFocus.ts), [App.tsx](../../src/ui/App.tsx), [MindMapView.ts](../../src/obsidian/MindMapView.ts)（`getLayoutComputeCount()` 読み取り専用ゲッターのみ）, [hash.ts](../../src/core/hash.ts), [treeBuilder.ts](../../src/core/parser/treeBuilder.ts)
- **As-Is / To-Be**:
  - As-Is：`computeVisibilityAndEmphasis(doc, options)` が 1 関数で `visibleNodeIds` と `dimmedNodeIds` を算出し、`options.selectedId` が変わるたび全体が再計算され、`computeLayout` が呼ばれる。また `utf8ByteLength` は `new TextEncoder().encode(text)` で全文コピーし、`ownRangeHash` は `lines.slice(start, end).join('\n')` をノード数分確保する。
  - To-Be：
    1. `filterFocus.ts` に `computeVisibleTreeState(doc, { baseCollapsedIds, filterQuery, structuredFilter, userOpenedDuringFilterIds })` と `computeFocusDimming(doc, visibleState, focusMode, selectedId)` を新設する（既存の `computeVisibilityAndEmphasis` は両者を合成するラッパーとして残し、既存テストの公開契約を壊さない）。
    2. `App.tsx` では `deferredFilterQuery = useDeferredValue(filterQuery)` を `computeVisibleTreeState` へ渡し、`layout` の `useMemo` は既存の計算入力 `[doc, visibleState?.visibleNodeIds, settings.layoutMode, settings.edgeStyle, numberingLabels, thumbnailNodeIds]`（[App.tsx](../../src/ui/App.tsx#L579-L587)）をすべて維持して従来の `visibility` オブジェクト依存のみを `visibleState?.visibleNodeIds` に置き換える（構造変化がない限り前回 `Set` と同一要素であれば参照を維持し、表示ノード集合が同じでも `doc`・レイアウト方式・エッジ形式・番号ラベル・サムネイル有無が変われば正常に再計算され、`'off'`/`'fixed'` Focus での選択移動時のみ再計算 0 回となる）。さらに `const focusSelectedId = focusMode.kind === 'follow' ? effectiveSelectedId : null;` として `computeFocusDimming` の `useMemo` 依存から `'off'`/`'fixed'` 時の選択移動を完全に外す。`!focusActive && !visibleState.filterActive` のときはモジュール共有の不変空定数 `EMPTY_READONLY_SET` を返し、配列・集合の参照同一性を維持する。あわせて純粋セレクタ単体テストだけでは `App.tsx` の `useMemo` 依存配列残留を検知できないため、`treeLayout.ts` には触れず `App.tsx` の `layout` `useMemo` 内で実行回数をカウントして `MindMapView.getLayoutComputeCount()`（読み取り専用検査ゲッター、`console.log` 不使用）で公開し、隔離 Obsidian E2E（`TEST-01`）で実測可能とする。
    3. `hash.ts` の `utf8ByteLength(text)` は UTF-16 コードユニット走査でゼロアロケーション化し、サロゲートペア（4 バイト）および JS の孤立サロゲート（unpaired surrogate：TextEncoder と同じ U+FFFD 置換相当の 3 バイト）を厳密一致させる。`hashLinesSlice(lfText, lineStartOffsets, lines, range)` ヘルパーを追加して空範囲 `startLine >= endLine` では `hashText('')` を返し、それ以外は `lfText.slice(startOffset, endOffset)` を直接ハッシュして旧 `lines.slice(...).join('\n')` とバイト完全一致させる。

### DES-02 — `rAF` コアレッシング・ノードメモ化・ピン留めカリング・D&D キャッシュ
- **関連**: `NFR-02`, `NFR-06`, `ADR-02`, `ADR-03`, `INV-02`, `INV-04`, `INV-05`
- **対象**: [treeLayout.ts](../../src/core/layout/treeLayout.ts), [App.tsx](../../src/ui/App.tsx), [ViewportCanvas.tsx](../../src/ui/ViewportCanvas.tsx), [DomNodeLayer.tsx](../../src/ui/DomNodeLayer.tsx), [SvgEdgeLayer.tsx](../../src/ui/SvgEdgeLayer.tsx), [dragDrop.ts](../../src/ui/dragDrop.ts)
- **As-Is / To-Be**:
  - `cullLayoutToViewport(layout, viewport, margin = 300, pinnedNodeIds?: ReadonlySet<string>)` に省略可能な第 4 引数 `pinnedNodeIds` を追加する。ビューポート外であっても `pinnedNodeIds.has(node.id)` が真のノード（`useMemo` で安定化した現在選択中 `selectedId` および編集中 `editingSession.nodeId`）は `visibleNodes` に保持し、関連エッジも保持する。また `ViewportCanvas.tsx` の `stabilizeCulledResult` で直近の結果と現在入力を比較し、**前回の `sourceLayout === layout`（同一 `LayoutResult` インスタンス参照内のカメラ Pan/Zoom 移動）かつ可視ノード／エッジ ID 列が完全一致する場合にのみ**前回配列参照を再利用して `SvgEdgeLayer` / `DomNodeLayer` の不要再レンダーを抑止する（トピック改名・番号ラベル更新・レイアウト／エッジ方式切替等で新しい `LayoutResult` 参照が渡された場合は、ID 列が同一であっても各ノードの座標・幅・高さや `LayoutEdge.pathD` が変化しているため前回配列を再利用せず必ず新配列を返す）。
  - `ViewportCanvas.tsx` で抽出した純粋制御ヘルパー（`accumulateWheelCamera` / `createRafCoalescer` 等）を用い、`wheel` は 1 フレーム内の基準カメラ（`pendingWheelCameraRef`、未設定時は `cameraRef.current`）へ相対デルタ・ズーム倍率を順次積算してから `rAF` 内で 1 回だけ適用する。パンの `pointermove` / `pointerup` はレンダー閉包ではなく `cameraRef.current.zoom` を参照し、`pointerup` / `pointercancel` 時は保留 `rAF` をキャンセルした上で最終座標のカメラ更新・D&D 評価を即時に確定フラッシュし、アンマウント時は必ず `cancelAnimationFrame` で破棄する。
  - `App.tsx` 側の `onSelectNode`, `onOpenPopover`, `onToggleTagFilter` を `useCallback` で安定参照化し、`handleToggleCollapse` は `visibility` 全体ではなく `visibleState`（選択変更に非依存）へ依存させる。その上で `SvgEdgeLayer` および `DomNodeLayer` 内のノード描画（`TopicNodeCard` として切り出し）を `React.memo` でラップし、親から渡すハンドラも `nodeId` 引数の単一安定コールバックとする。
  - `dragDrop.ts` で `collectForbiddenDropIds` を外部利用または `resolveDropTarget` の省略可能引数 `precomputedForbidden?: ReadonlySet<string>` として受け取れるようにし、ドラッグ開始時に 1 回だけ計算して `pointermove` 毎の再帰走査を省く（PR #20 の `DragOrigin` 構造には手を触れず互換を保つ）。

### DES-03 — 選択的メタデータ更新と Backlinks 参照元差分追跡
- **関連**: `NFR-03`, `ADR-03`
- **対象**: [ObsidianMetadataProvider.ts](../../src/obsidian/ObsidianMetadataProvider.ts), [main.ts](../../src/main.ts)
- **As-Is / To-Be**:
  - `ObsidianMetadataProvider` に以下を追加する：
    1. `private readonly lastKnownBacklinkSourcesByTarget = new Map<string, Set<string>>()`：直近 `getBacklinks(targetPath)` を返した際の「`targetPath` を参照していた全 `sourcePath` 集合」を記憶し、`renamePath(oldPath, newPath)`・`removePath(deletedPath)` 時にはキーおよび値 `Set` 内の双方を同期更新・空集合整理する。`pruneBacklinkSourcesForSource(sourcePath)` は `resolvedLinks[sourcePath]` で `(resolvedLinks[sourcePath]?.[targetPath] ?? 0) <= 0` となった追跡元だけを除外する。
    2. `getAffectedViewPaths(changedPath: string, openViewPaths: readonly string[]): ReadonlySet<string>`：
       - `changedPath` が `openViewPaths` に含まれていれば該当パスを追加（自身の画像・リンク解決更新）。
       - `metadataCache.resolvedLinks[changedPath]` が `viewPath` を現在参照していれば該当 `viewPath` を追加（リンク追加・更新）。
       - `lastKnownBacklinkSourcesByTarget.get(viewPath)?.has(changedPath)` が真であれば該当 `viewPath` を追加（**リンク削除の検知**）。
    3. `main.ts` 側に `pendingRefreshPaths: Set<string>`、`pendingRefreshAll: boolean`、および初回コールドスタート未完了フラグ `awaitingColdStartResolve = !this.app.workspace.layoutReady`（`obsidian.d.ts` L10718）を設け、120ms デバウンス窓内の連続イベントを欠落なく累積統合する。イベント別の処理は以下の通りとし、無関係なノート編集に伴う **`changed → resolve → resolved` の全工程で再描画・画像再解決 0 回** を維持する：
       - `metadataCache.on('changed', (file) => ...)`：`updatingPaths.delete(file.path)` のみ実施し、`getAffectedViewPaths(file.path, openViewPaths)` が非空の場合のみ `bumpVersion()` + `pendingRefreshPaths` へ積んでスケジュールする（`changed` 時点では `resolvedLinks` 未更新の可能性があるため `pruneBacklinkSourcesForSource` は呼ばない）。
       - `metadataCache.on('resolve', (file) => ...)`（新設購読、`obsidian.d.ts` L6524-6528）：`updatingPaths.delete(file.path)` の上、リンク解決後の `resolvedLinks` を用いて `getAffectedViewPaths(file.path, openViewPaths)` を判定し、非空なら `bumpVersion()` + `pendingRefreshPaths` へ追加してスケジュールする。判定後に `pruneBacklinkSourcesForSource(file.path)` を実行する。
       - `metadataCache.on('resolved', () => ...)`（`obsidian.d.ts` L6529-6533 の通り初回ロード後も毎回発火）：`awaitingColdStartResolve === true` の初回発火時のみ `false` へ遷移し `markAllFresh()` + 開いている全ビュー更新を行う。初回完了後の通常 `resolved()` では `pendingRefreshAll = true` にも無条件 `bumpVersion()` にもせず、開いているビューのパスが `updatingPaths` に残留していた場合のみ当該パスを鮮度回復して更新する（通常無関係編集時は 0 回）。
       - `vault.on('delete', file)`（`.md` 削除時）：削除後は `changed`/`resolve` が発火せず `resolvedLinks[file.path]` も既に消えている場合があるため、**①`removePath` より前に `const affected = getAffectedViewPaths(file.path, openViewPaths)` で `lastKnownBacklinkSourcesByTarget` 経由の影響先ビュー集合を確保 → ②`removePath(file.path)` で追跡表を更新 → ③`affected.size > 0` なら `bumpVersion()` + `pendingRefreshPaths` へ予約**、の厳密な順序で実行する。
       - `vault.on('rename', file, oldPath)`（`.md` 改名時）：`obsidian.d.ts` L6511 の通り改名では `changed` が発火しないため、**①`renamePath` より前に `getAffectedViewPaths(oldPath, openViewPaths)` と `getAffectedViewPaths(file.path, openViewPaths)` の和集合 `affected` を確保 → ②`renamePath(oldPath, file.path)` で追跡表のキー・値双方を更新 → ③`affected.size > 0` なら `bumpVersion()` + `pendingRefreshPaths` へ予約**、の順序で実行する。
       - 非 `.md` の安全画像ファイル（`create`/`modify`、および新旧いずれかが安全画像パスの `rename`/`delete`）のみ `bumpVersion()` + `pendingRefreshAll = true` とする。

### DES-04 — `onExternalSettingsChange` 非破壊調停＋書込直前 Read-Before-Write＋3-way 競合分岐＋設定スライダーデバウンス
- **関連**: `NFR-04`, `ADR-01`, `INV-02`, `INV-04`, `GATE-01`
- **対象**: [main.ts](../../src/main.ts), [DraftStore.ts](../../src/sync/DraftStore.ts), [settingsTab.ts](../../src/obsidian/settingsTab.ts)
- **As-Is / To-Be**:
  - **保存直前 Read-Before-Write ＋ 3-way 本文追跡（`lastSyncedTextByDraftId`）**：PR #21（`372d06a`）の `persist(update)` はメモリ上の `this.pluginData` のみを入力に `saveData(next)` を実行するため、別端末がディスクへ下書きを追加・更新した直後、`onExternalSettingsChange()` より先に待機・実行中だったローカル `persist()` が完了すると外部版が消滅する。これを防ぐため、`saveQueue` 上で実行されるすべてのローカル `persist()` は `saveData()` を呼ぶ直前に `await this.loadData()`（`try/catch` 付き）を再実行し、直近のディスクスナップショット（`lastSyncedRawJson`：全体の生 JSON 比較用、および `lastSyncedTextByDraftId`：`draftId → 前回ディスク同期時の本文`）と比較する。ディスク内容が変化していた場合は `onExternalSettingsChange()` を待たずその場で `parseStoredPluginData` 検証＋下表マージ規則を先に適用し、`DraftStore` 側の保存時もクロージャに渡った古い `nextDrafts` スナップショットで外部マージ分を消さないようマージ後の最新下書き状態から書込 payload を組み立てて `saveData(next)` する（外部破損・未知スキーマを検出した場合は `saveData()` を実行せず `dataWritable = false` に遷移して外部ファイルを保護停止する）。
  - **同一 `draftId`・別本文競合時の分岐保持**：同一 `draftId` に対してローカルが `dirty` であり、かつ外部ディスク版 `ext` の本文が `baseText = lastSyncedTextByDraftId.get(draftId)` ともローカル本文 `local.text` とも異なる場合（`dirty × updated`：2 端末別本文編集）、ローカル版を元 `draftId` で保持しつつ、外部版 `ext` も新規 `draftId = generateId('draft')` を付与した競合コピーとして `PluginDataV1.drafts` へ分岐追加・永続化する（`dataWritable === false` の場合のみ `rescues` `reason: 'concurrent-edit'` へ退避し、同一対象・同一本文の再同期時は重複生成しない）。これにより既存の `AllDraftsModal` / `NodePopover` から両版とも回収・確認できる（合算 50 件超でも自動削除しない）。
  - **外部版の保全条件・非保全条件・復旧方法**：
    - **両版を自動保全できる条件**：①別 `draftId` の外部新規追加、②**同一 `draftId` の `dirty × updated`（ローカル未永続編集 × 直前 `loadData()` 開始前にディスク到着済みの外部別本文更新 → 競合コピー分岐で両版保持）**、およびローカル全未確定状態（`dirty` / `pendingDeletes` / `rescues` / `pendingSettings`）。
    - **`schemaVersion: 1` 形式制約により判断選択を要する条件（`GATE-01` 対象）**：ローカル保存完了済み（`clean`）の `draftId` に対して外部が別本文（`clean × updated`）または不在（`clean × removed`）となった場合。親世代・Tombstone がないため「他端末での順次更新・削除」と「オフライン並行編集後の古い同期到着」を形式区別できず、`GATE-01` で確定した方針に従って処理する。
    - **Obsidian API 制約により保全できない条件**：`loadData()` / `saveData()`（`obsidian.d.ts` L7338-7347）に OS レベルのファイルロック・ETag・CAS が存在しないため、**直前 `loadData()` 完了〜`saveData()` 書込完了（または既に発行中の `saveData()` I/O 実行中）の極小時間窓**に別端末 Sync が `data.json` を書き換えた場合だけは、OS ファイル置換で外部版が上書きされ得る（`GAP-04`）。
    - **保全できない場合の復旧方法**：①他端末メモリ／開いているビュー側からの再保存、②Obsidian Sync のファイル更新履歴（設定ディレクトリ履歴／Git 履歴）からの `data.json` 復元、③ローカル側で競合退避された下書きの `AllDraftsModal`（`rescues`）からの回収。
  - `ThoughtForgePlugin` に `async onExternalSettingsChange(): Promise<void>` を実装し、同一 `saveQueue` 上で直列実行して `loadData()` を `try/catch` で囲んだ上で `parseStoredPluginData` で検証し（JSON 破損等で `loadData()` 自体が reject した場合も未処理例外にせず保護停止）、`lastSyncedRawJson` と `lastSyncedTextByDraftId` を更新する。
  - 破損または未知 `schemaVersion !== 1` を検出した場合は `dataWritable = false` に遷移し、現在メモリ上のデータ・警告状態を保護する（Disk 上書きしない）。その後、`onExternalSettingsChange()` で正常な `schemaVersion: 1` が読み込めた場合に限り外部修復とみなして `dataWritable = true` を回復し、上記マージ規則を適用する。
  - 外部同期マージ時、PR #21 で導入された `DraftStore` の `rescues` / `promotedRescues` は一切消去せず維持し、ローカル保持分と外部新規分の合算が `MAX_DRAFTS`（50件）を超えても自動削除しない（`AllDraftsModal` での手動回収方針 `INV-04` を厳守）。
  - 設定スライダー（`imeGuardWindowMs`）のデバウンス（250ms）および保留設定状態（`pendingSettings` / `dirtySettingKeys`）の管理は正本である `ThoughtForgePlugin`（`main.ts`）側へ一元化する。スライダー操作時はメモリ上の `pendingSettings` と各ビュー外観のみ即時反映し、ディスク書込を 250ms デバウンスして、`MindMapSettingTab.hide()`（`obsidian.d.ts` L9310）および `Plugin.onunload()` 時に `flushPendingSettings()` で保留分を `saveQueue` へ流す（タブが開いたまま他の設定が変更された場合もデバウンス中の値を保持する）。

#### 外部 `data.json` マージ デシジョンテーブル（`draftId` 単位・3-way 比較）
| ローカル状態 | 外部（`loadData()`）状態 | 結果アクション | 根拠・維持される不変条件 |
|---|---|---|---|
| `clean`（未変更・同期済み） | `unchanged` | 変更なし（`rescues` 非干渉） | 既知状態維持 |
| `clean`（未変更・同期済み） | `updated`（外部 `text` 変化） | 外部の最新エントリを採用（※現セッションでローカル保存歴のある本文の `rescues` 退避 α vs 単純置換 β は `GATE-01` で確認） | 他端末での下書き更新を取り込みつつ保存後競合リスクを制御（`NFR-04`, `GATE-01`） |
| `clean`（未変更・同期済み） | `removed`（外部に不在） | 外部不在に追従除外（A） vs ローカル保持（B）（※`GATE-01` で確定） | 他端末破棄追従 vs 下書き回収優先の選択（`GATE-01`） |
| `dirty`（`dirtyRevisionByDraftId` あり） | `unchanged` / `removed`（または外部 `text === baseText` もしくは `ext.text === local.text`） | **ローカルを元 `draftId` で優先保持**し、`saveQueue` で再永続化 | 相手未更新・同内容・ローカル削除前の未保存入力を上書きしない（`INV-02`） |
| `dirty`（`dirtyRevisionByDraftId` あり） | `updated`（外部 `ext.text !== baseText` かつ `ext.text !== local.text`：**同一 `draftId` 別本文競合**） | **ローカルを元 `draftId` で保持しつつ、外部版 `ext` も新規 `draftId` 競合コピーとして `drafts` へ分岐追加・再永続化**（`!dataWritable` 時は `rescues` `concurrent-edit` 退避、重複抑止） | 同一 `draftId` への 2 端末同時編集で外部版・ローカル版を**両方回収可能**にする（`INV-02`） |
| `pendingDelete`（PR #21 の削除保留中） | `updated` / `unchanged` / `removed` | **ローカルの削除保留を維持**し、外部からの復活を抑止 | 削除完了前の再同期で破棄済み下書きが復活しない（`INV-04`） |
| 存在しない | `added`（他端末で新規作成） | 外部エントリを取り込む（合算 50 件超でも自動破棄しない） | マルチデバイスでの新規退避下書き共有（`NFR-04`, `INV-04`） |
| 任意 | `corruptOrUnknownSchema`（`loadData()` reject / `schemaVersion !== 1` 等） | 外部適用を中止し、`dataWritable = false` としてローカル保護 | 未知版・破損ファイルによるユーザーデータ破壊防止（`INV-02`） |

*注記*：`settings` のマージも同様の原則で、`pendingSettings` に記録された「現在ローカルで変更中（未コミット／デバウンス中）のキー集合（`dirtySettingKeys`）」のみローカル値を優先保持し、それ以外のキーを外部設定値で更新した上で `refreshAllViews()`（および設定タブが開いていれば `settingsTab.display()`）を呼ぶ。

### DES-05 — アクティブ保護付き `FileCoordinator` 履歴 LRU
- **関連**: `NFR-05`, `ADR-04`, `INV-01`, `INV-02`
- **対象**: [FileCoordinator.ts](../../src/sync/FileCoordinator.ts), [MindMapView.ts](../../src/obsidian/MindMapView.ts), [main.ts](../../src/main.ts)
- **API / 内部構造**:
  - `FileCoordinatorOptions` に `maxInactiveHistoryFiles?: number`（既定 `10`）、`maxTotalInactiveHistoryChars?: number`（既定 `15_000_000` ≒ UTF-16 約 30MB）を追加する。
  - `FileCoordinator` に `setPinnedFiles(paths: ReadonlySet<string>): void` と `touchFile(filePath: string): void`（`lastAccessedSeq` 単調カウンタ更新）を追加し、`renameHistoryPath(oldPath, newPath)` 実行時は `this.histories` と同時に `this.pinnedFiles` および `lastAccessedSeq` マップのキーも新パスへ移行する。
  - `MindMapView.onLoadFile` / `onUnloadFile` およびコマンド・Undo/Redo 実行時に `touchFile()` を呼び出すことで、リンク遷移で `onUnloadFile(A)` が先に発火して A が一時非ピン化されても直近アクセス順（最上位）を維持し、遷移往復時の LRU 誤解放を防ぐ。
  - `main.ts` では開いている全 `MindMapView` の `view.file?.path` 集合が変わるタイミング（`active-leaf-change` / ビューロード・アンロード・クローズ・リネーム）で `fileCoordinator.setPinnedFiles(openPaths)` を同期する。
  - 新規コマンド・Undo/Redo 実行後または `setPinnedFiles` 呼び出し後に、**`pinnedFiles` に含まれないファイル**のみを対象に `lastAccessedSeq` 昇順で、**`undoStack` と `redoStack` 両方の `charCost` 合計**を算入しながら「非アクティブファイル数が `maxInactiveHistoryFiles` 以下」かつ「非アクティブ合計文字数が `maxTotalInactiveHistoryChars` 以下」になるまで、**最も古い非アクティブファイルの `FileHistoryState`（ファイル丸ごと）単位**で解放する。アクティブ表示中ノートの履歴は 1 ファイルあたり既存上限（100件 / 500万文字）のまま無条件保護される。

### DES-06 — a11y・完全 i18n・OS 別修飾キー・Obsidian 審査適合・自動検証スクリプト
- **関連**: `NFR-06`, `NFR-07`, `NFR-08`, `ADR-02`, `ADR-05`, `INV-03`
- **対象**: [DomNodeLayer.tsx](../../src/ui/DomNodeLayer.tsx), [ViewportCanvas.tsx](../../src/ui/ViewportCanvas.tsx), [NodePopover.tsx](../../src/ui/NodePopover.tsx), [Toolbar.tsx](../../src/ui/Toolbar.tsx), [QuickStylePopover.tsx](../../src/ui/QuickStylePopover.tsx), [App.tsx](../../src/ui/App.tsx), [settingsTab.ts](../../src/obsidian/settingsTab.ts), [main.ts](../../src/main.ts), [en.ts](../../src/i18n/en.ts), [ja.ts](../../src/i18n/ja.ts), [index.ts](../../src/i18n/index.ts), [styles.css](../../styles.css), [eslint.config.mjs](../../eslint.config.mjs), [obsidianStub.ts](../../tests/obsidian/obsidianStub.ts), 新規 `scripts/check-versions.mjs`, [package.json](../../package.json), [.github/workflows/ci.yml](../../.github/workflows/ci.yml)（＋承認時のみ `.github/workflows/release.yml`）
- **詳細仕様**:
  1. **ARIA ツリーとダイアログフォーカス管理**：
     - `Toolbar`・`NodePopover`・`StatusBar` が `role="tree"` の子孫へ混入しないよう、`.ito-root` の `tabIndex={0}` および各 `role="treeitem"` の `tabIndex` を**完全に撤去**し、transform 空間 `.ito-world` の外側（`scrollTop=0, scrollLeft=0` 保証）であるステージ内のキャンバス受皿（`.ito-canvas-viewport`）へ `role="tree"`, `tabIndex={0}`, `aria-activedescendant={activeNodeDomId}` を集約する。内側の `.ito-world` / `.ito-node-layer` には `role="none"` を付与する。各 `role="treeitem"` は `useId()` 接頭辞付きの `id={`${treeInstanceId}-${ln.id}`}`・`aria-posinset`・`aria-setsize`（中央ルートは `1 / 1`、子ノードはカリング後の配列ではなく親の論理子一覧、フィルタ有効時は可視子一覧の 1-based 位置と総数）を備える（未選択時 `aria-activedescendant` は `undefined`）。あわせて `App.tsx` のすべてのキャンバスフォーカス復帰先（`rootRef.current?.focus` 計 7 箇所等）を `canvasTreeRef` へ統一し、`MindMapView.canHandleScopeShortcut`（`this.contentEl` 配下判定）との整合を維持する。
     - `NodePopover`（閲覧オープン時も）、`QuickStylePopover`、および `Toolbar` フィルタポップオーバーの 3 ダイアログすべてに初回オープン時フォーカス移動・`Tab`/`Shift+Tab` のダイアログ内循環（Focus Trap）・閉鎖時の元フォーカス要素（`canvasTreeRef` 等）への復帰を実装する。ただし、`InlineEditor` 開始やノート編集 `textarea` への遷移（`handleRestoreTitleDraft`, `Cmd/Ctrl+Shift+T` 等）で閉じる際はフォーカス復帰をスキップし、編集中入力欄からフォーカスを奪わない。
     - `DomNodeLayer` のノートアイコンボタンへ `onFocus` / `onBlur` を追加し、キーボード移動／タブフォーカスでもプレビューを表示可能にする。
     - `styles.css` に `@media (prefers-reduced-motion: reduce)` を追加し、`.ito-node`, `.ito-badge`, `.ito-collapse-handle` の `transition` を `none` にする。
  2. **完全 i18n 化・OS 別修飾キー**：
     - `src/i18n/index.ts` に `ShortcutPlatform = 'mac' | 'other'` と `formatShortcutHint(platform, spec)`（または `getMessages(rawLocale, platform)` 等）を定義し、`main.ts` でのみ `Platform.isMacOS ? 'mac' : 'other'` を渡して 4 層分離を維持する。`src/main.ts` が `obsidian` から `Platform` をインポートするのに伴い、`docs/design.md` L60 の規定通り [obsidianStub.ts](../../tests/obsidian/obsidianStub.ts)（および PR #21 の `settingsPersistence.test.ts` モック）へ `Platform: { isMacOS: false }` を追加する。
     - `DomNodeLayer.tsx`・`Toolbar.tsx`・`NodePopover.tsx`（L347 `'(untitled)'` 含む）の英語直書きをすべて `Messages` 辞書へ移動する。なお `en.ts` L221-229 の `Messages` 型は全葉が `string` である制約を守るため、リンク用 ARIA ラベルは関数プロパティにせず接頭辞キー（例：`openLinkAriaPrefix`）＋文字列連結方式とする。また `[⌘0]` / `[⌘⇧0]` / `⌘Z` だけでなく `popover.noteEditPlaceholder`・`popover.noteShortcutHint`・`edit.unmappedDeleteConfirmBody` の `Cmd/Ctrl+` 表記も `ShortcutPlatform` に応じて `⌘` 系 / `Ctrl+` 系へ出し分ける。
  3. **Obsidian 公開審査適合**：
     - `settingsTab.ts` L26 の `new Setting(containerEl).setName(msg.heading).setHeading();` を削除し、設定先頭にプラグイン名／`settings` 見出しを出さない。
     - `styles.css` L4-5 の `.ito-view-container` を `.ito-view-container.ito-view-container.ito-view-container`（詳細度 `(0,3,0)` で `.ito-*` スコープのみ）にして `!important` を除去する。また `DomNodeLayer.tsx` L222 のインライン `opacity` 指定を廃止し `.ito-node-dimmed`（`opacity: 0.24`）と `.ito-node-dragging`（`opacity: 0.4`）の CSS クラス順序で解決することで L298 の `!important` も撤去する。
  4. **CI / Lint / 検証ゲート・Release 運用**：
     - `eslint.config.mjs` L61 の `'react-hooks/exhaustive-deps'` を `'error'` へ昇格する。
     - `scripts/check-versions.mjs`（Node 標準モジュールのみ）で `package.json`, `manifest.json`, `versions.json` のバージョン整合（`manifest.version === package.version` および `versions[manifest.version] === manifest.minAppVersion`）を検査し、`pnpm verify` と CI へ組み込む。
     - `GATE-02` 承認時のみ、`.github/workflows/release.yml`（`manifest.version` と一致するタグ例 `0.1.0` Push で `main.js`, `manifest.json`, `styles.css` を添付）を追加する。

### 障害モデル（Failure Model）
| ID（FAIL） | 障害条件 | 内外状態・副作用 | 検知 | 復旧・最終状態 | 関連設計 |
|---|---|---|---|---|---|
| `FAIL-01` | ローカルの未保存設定スライダー操作または `DraftStore` 書込と、`onExternalSettingsChange` や他端末 Disk 更新が競合（①別端末新規下書き追加後に待機中ローカル `persist()` が先に走る順序、②**同期済み同一 `draftId` を両端末で別本文へ編集し相手版が先に Disk へ届く競合 `dirty × updated`**） | 旧メモリからの `saveData(next)` が外部下書きや外部別本文を消去する恐れ、または外部値がローカル未確定変更を上書きする恐れ | `saveQueue` 直列化＋書込直前 `loadData()`（Read-Before-Write）＋`lastSyncedRawJson` / `lastSyncedTextByDraftId` 3-way 比較＋`dirtySettingKeys`・`dirtyRevisionByDraftId`・`pendingDeletes` 照合 | 先行 `persist()` でも書込直前に外部変更を取り込み、同一 `draftId` 別本文（`dirty × updated`）では**ローカル版を元 ID で維持しつつ外部版も新規 `draftId` 競合コピーとして分岐保存（`!dataWritable` 時 `rescues` `concurrent-edit` 退避）して両版回収可能**にする。ただし保存後 `clean` 競合は `GATE-01` 方針、`loadData()` 完了〜`saveData()` 完了の極小非アトミック I/O 窓（`GAP-04`）での上書き時は Obsidian Sync 履歴・他端末再保存・`rescues` で復旧 | `DES-04` |
| `FAIL-02` | 同期された外部 `data.json` が構文破損または `schemaVersion !== 1`（未来版） | 外部データを取り込むとローカル設定・下書きや未来版の未知フィールドを破壊する恐れ | `parseStoredPluginData()` による `writable === false` 判定 | 外部データの適用を拒否し、`dataWritable = false` を維持してディスク書き込みを完全停止（`Notice` 通知） | `DES-04` |
| `FAIL-03` | 選択中またはインライン編集中のノードをパン・ズームで画面外へ移動 | 通常カリングで DOM から外れると `InlineEditor` アンマウントで `onDiscard` 誤発火や `aria-activedescendant` 参照切れが発生 | `cullLayoutToViewport(..., pinnedNodeIds)` が `selectedId` と `editingSession.nodeId` を常時参照 | 画面外でも対象ノードが DOM に保持され、編集入力・ARIA 参照・キー入力が継続する | `DES-02`, `DES-06` |
| `FAIL-04` | ノート A で編集後、マップ内リンクでノート B へ遷移し、履歴 Back で A に戻って `Cmd+Z` を実行 | `onUnloadFile` で履歴即時削除する実装だと Undo 不能になる | `FileCoordinator` の LRU は現在開いているビュー（`pinnedFiles`）および LRU 上限内（既定 10 ファイル）の非表示履歴を保持 | ノート A へ戻った際も履歴が維持され（かつ他ノート編集で上書きされていない限り）、CAS 一致で Undo が正常動作する | `DES-05` |
| `FAIL-05` | 参照元ノート X から表示中ノート A へのリンクが**削除**され `changed`→`resolve(X)` が発火、または**X 自体が削除・改名**され `resolvedLinks[X]` が既に消えて後続 `changed`/`resolve` が来ない | 現行 `resolvedLinks[X]` だけを見ると既に `X -> A` がなく、`removePath`/`renamePath` を先に呼ぶと保存済み追跡元も消えて A の Backlinks カードが古いまま残る | ①`changed`/`resolve` 時：`lastKnownBacklinkSourcesByTarget` で `resolve(X)` まで保持・判定後に整理。②**削除・改名時：`removePath`/`renamePath` より前に `getAffectedViewPaths` で `{A}` を確保** | `resolve(X)` 遅延確定でも、`changed`/`resolve` 一切なしの削除・改名でも A が確実に影響対象へ含まれ、A の Backlinks 表示が更新・整理される | `DES-03` |

---

## 6. Impact / Risks / Rollout

| 影響対象 | 変更・互換性 | リスク・発生条件 | 緩和・復旧 | 関連ID |
|---|---|---|---|---|
| `src/core/view/filterFocus.ts`, `src/core/hash.ts`, `src/core/parser/treeBuilder.ts`, `src/core/layout/treeLayout.ts` | 既存関数のシグネチャと返却値を維持し、新規関数・省略可能引数を追加。後方互換性 100% 維持 | `hashLinesSlice` の改行・空ファイル境界ミスによる `ownRangeHash` 不一致 | 全既存パーサー・パッチ・DraftStore テストに加え、3,000〜5,000 トピックおよびランダム行切片での旧実装完全一致テストを実施 | `DES-01`, `DES-02`, `INV-01` |
| `src/ui/ViewportCanvas.tsx`, `src/ui/DomNodeLayer.tsx`, `src/ui/dragDrop.ts` | PR #20（`8e1e449`）とファイル競合する領域あり。`ViewportCanvas` は `rAF` 集約とメモ化 props 化 | PR #20 未マージ状態で並列実装するとマージコンフリクトが発生。また `React.memo` 化に伴うイベントクロージャの古い参照残留（stale closure） | `TASK-07`（高頻度描画最適化）は PR #20 合流後にリベース実施推奨。`React.memo` 境界は E2E／Unit でクリック・ダブルクリック・D&D を検証 | `DES-02`, `INV-04`, `INV-05` |
| `src/main.ts`, `src/sync/DraftStore.ts`, `src/obsidian/settingsTab.ts` | PR #21（`372d06a`）と `main.ts`・`DraftStore.ts` が重複。PR #21 の `saveQueue`・`pendingDeletes` の上に `onExternalSettingsChange` とデバウンスを積む | PR #21 未合流／`GATE-01` 未承認のまま実装すると仕様乖離・二重実装になる | `TASK-05` を `GATE-01` 承認＋PR #21 取り込み待ちの `Hold` とし、明確に順序制御 | `DES-04`, `INV-02`, `INV-04` |
| `src/i18n/*`, `src/ui/*`, `styles.css`, `src/obsidian/settingsTab.ts` | 既存の `.ito-*` CSS スコープと `Messages` 型を拡張。既存テストに直書き英語文字列を検証するものがないか要確認 | `!important` 削除後に Obsidian 本体テーマ CSS が `.ito-view-container` の padding を上書きする恐れ。または既存テストが `"(untitled)"` を直接参照している可能性 | 詳細度 `(0,3,0)` を維持し、隔離 Obsidian 実機（`obsidian-vault-verify`）でレイアウト崩れなしを確認 | `DES-06`, `INV-03` |
| 作業ツリー既存未コミット差分 14 ファイル | 今回無変更。ただし `src/ui/DomNodeLayer.tsx`, `src/core/layout/treeLayout.ts`, `tests/core/layout.test.ts` が今回の設計対象ファイルと重複 | 実装時に `git add -A` すると別件差分と混ざる（[AGENTS.md](../../AGENTS.md) 違反） | 既存未コミット差分の確定／分離後に実装着手し、タスク単位で選択的ステージする | Baseline |

### リリース・移行条件・切り戻し手順・残余リスク
- **リリース・移行条件**：`schemaVersion: 1` を維持し、データ移行不要でアップデート可能。ただし `TASK-05` 実装時は PR #21（`372d06a`）先行マージおよび `GATE-01` 承認を前提とする。公開リリース前は隔離 Obsidian 1.15.1 で `TEST-13`・`TEST-15`（スクリーンリーダー・`!important` 削除後外観・a11y フォーカス復帰）の通過を確認すること。
- **切り戻し条件・手順**：各 `DES-xx`（および対応する `TASK-xx`）は Markdown フォーマットや永続化スキーマを変更しないため、異常発生時は該当 PR・コミットを `git revert` するだけで即時切り戻し可能。データ移行スクリプト等の不可逆操作は存在しない。
- **残余リスク**：`GAP-01`（実ブラウザでの 3,000〜5,000 トピック実フレーム計測）、`GAP-02`（実スクリーンリーダー読み上げ品質）、`GAP-03`（並行 PR マージ競合・作業ツリー未コミット差分整理）、`GAP-04`（マルチデバイス実同期競合再現未検証・`loadData()`/`saveData()` 非アトミック極小 I/O 窓）。

---

## 7. Gates / Gaps / Review

### Human Gates & Proof Gaps
| ID | 内容・根拠 | 影響範囲 | 対応・解除条件 | 状態 |
|---|---|---|---|---|
| `GATE-01` | **外部 `data.json` 同期時における下書き削除・競合方針の確定**（`ADR-01` / `DES-04`）。①判断理由：`schemaVersion: 1`（Tombstone・親リビジョン不在）制約下では、ローカル保存完了後（`clean`）の下書きが外部で更新・削除された場合、「他端末での順次操作」と「オフライン並行編集後の古い同期・上書き」を形式区別できず、利用者が引き受けるデータ消失・残存リスクを人間の承認で定める必要があるため。②保全範囲の前提：**両版保全可**＝別 `draftId` 外部追加および `dirty × updated`（同一 `draftId` 別本文競合 → 3-way 比較で外部版を新規 `draftId` 競合コピー分岐、または `!dataWritable` 時 `rescues` `concurrent-edit` で両版回収可）；**API 制約で保全不可**＝`loadData()` 完了〜`saveData()` 書込完了の極小非アトミック I/O 窓（Sync 履歴／他端末再保存／`rescues` で復旧、`GAP-04`）。③選択肢（2 論点＋互換外案）：<br>・**論点 1（`clean × removed`）**：**(A)** 外部にない `clean` 下書きを他端末削除とみなして除外、**(B)** 外部になくてもローカル保持し明示削除のみ許可（PR #21 自動削除廃止と整合）、**(C)** `schemaVersion: 2` Tombstone（※旧版端末書込停止のため `FAIL`）。<br>・**論点 2（保存後 `clean × updated`）**：**(α)** 外部版へ更新しつつ現セッションでローカル保存した本文があれば `rescues` `concurrent-edit` に退避、**(β)** 外部版で単純置換（オフライン競合時は Sync 履歴復旧）。④選択指針・トレードオフ：下書き回収を最優先する場合は **B ＋ α**（誤除外・保存後競合消失リスクゼロの代わりに、他端末で破棄済みの下書きや一時退避が残り手動整理が必要）、マルチデバイス間の破棄・更新追従を優先する場合は **A ＋ α**（または **A ＋ β**：Sync 遅延時の `clean` 除外・単純置換時はオフライン保存後本文の Sync 履歴復旧リスクを受容）。⑤未決定のまま並行進行できる範囲：Wave 1（`TASK-03` → `TASK-01` → `TASK-02`：即時着手可）および作業ツリー整理後の `TASK-04`, `TASK-06`, `TASK-07`, `TASK-08`。 | `src/main.ts`, `src/sync/DraftStore.ts`, `src/obsidian/settingsTab.ts` (`TASK-05`) | 人間による極小 I/O 窓リスク受容、論点 1 (A/B) × 論点 2 (α/β) の承認、および PR #21（`372d06a`）とのマージ順序確定 | **Open (Approval Required)** |
| `GATE-02` | **GitHub Release 自動化ワークフロー新設可否**（`ADR-05`）。①判断理由：`.github/workflows/release.yml` への `contents: write` 権限付与と自動タグ公開運用はリポジトリ公開権限・リリース手順の外部副作用に該当するため。②選択肢：(A) 今回の範囲はローカル/CI 整合チェック（`scripts/check-versions.mjs`）に留め自動 Release は作らない、(B) `manifest.version` と一致するタグ（例: `0.1.0`、先頭 `v` なし）の押下時に `main.js`, `manifest.json`, `styles.css` を添付するワークフローを追加。③推奨案：公開直前であれば B、まずローカル堅牢化先行なら A。④影響：A は自動配布なし；B は `contents: write` ワークフロー追加。⑤未決定のまま並行進行できる範囲：`TASK-01`〜`TASK-08`（ただし各タスクの依存条件に準ずる）。 | `.github/workflows/release.yml` (`TASK-09`) | 人間による公開運用方針とワークフロー追加の承認 | **Open (Approval Required)** |
| `GAP-01` | **実機 Chromium Renderer での大規模マップフレーム時間（ms）未計測**（Node 単体 `vitest` しかなく Electron/DOM 実測がない） | `NFR-01`, `NFR-02` の体感 60fps 担保 | 実装後に隔離 Obsidian 1.15.1（`obsidian-vault-verify`）＋ 3,000/5,000 トピックノートで実測し基準値を記録 | Open |
| `GAP-02` | **実スクリーンリーダー（macOS VoiceOver / Windows NVDA）での読み上げ未検証**（[prd.md](../prd.md) §4 の公開前残確認項目） | `NFR-06` | `TASK-06` 実装後に実機スクリーンリーダーでツリー移動・ポップオーバー開閉・編集通知を確認（読み上げ不足時は `aria-live` 補助を追加） | Open |
| `GAP-03` | **並行 Open PR（#19, #20, #21）および作業ツリー未コミット 14 ファイル差分の合流順未確定** | `TASK-01`, `TASK-04`, `TASK-05`, `TASK-06`, `TASK-07`, `TASK-08` | 既存作業ツリー差分の確定・分離、PR #20/#21 マージ後のリベース、およびファイル単位の選択的ステージング（`git add -A` 禁止） | Open |
| `GAP-04` | **マルチデバイス外部同期（Obsidian Sync 等）での実ファイル I/O 競合再現試験未実施、および `loadData()`/`saveData()` 非アトミック極小 I/O 窓の API 制約** | `NFR-04`, `INV-02`, `DES-04`, `FAIL-01`, `TEST-08` | `TASK-05` 実装後に実環境相当の書込競合順序テストを実施し、OS ファイルロック不在に起因する極小窓は Sync バージョン履歴・他端末再保存・`AllDraftsModal`（`rescues`）で運用補完 | Open |

### 独立コンテキストレビュー（R2）記録
- **初回内部サブエージェント R2 レビュー（`d7354db9-1023-4b08-a526-0a82617a2dc3`）**：
  - **レビュー方法・入力範囲**：`research` サブエージェントへ設計書 3 ファイル・`.agents/skills/design-document/SKILL.md` 及びテンプレート群・実コード・CSS・テスト・並行 PR #20/#21 差分・作業ツリー未コミット 14 ファイルを入力として渡し、制約適合・フォーカス／状態整合・検証可能性・追跡性・`Status` 妥当性を読み取り専用で監査した。
  - **実施結果**：判定 **`Pass with Fixes`**（指摘 12 件：High 5 件、Medium 6 件、Low 1 件）。ベースライン `pnpm typecheck && pnpm lint && pnpm test`（19 ファイル / 116 テスト）一致も独立確認済み。
  - **指摘・対処・再レビュー結果**：
    - [High 1] `role="tree"`・`aria-activedescendant` のフォーカス所有権矛盾 → `.ito-canvas-viewport` へ単一化、`.ito-root` / `treeitem` の `tabIndex` 撤去、`aria-posinset` / `aria-setsize` の論理配列算出を `ADR-02` / `DES-06` へ反映。
    - [High 2] `vitest` (`environment: 'node'`) 実行不能不整合と `NFR-02`（`React.memo`）検証欠落 → [verification.md](./verification.md) を Node 純粋/静的テストと隔離 Obsidian E2E へ再配分し、`TEST-18` を新設。
    - [High 3] `computeFocusDimming` の `selectedId` 依存漏れと `App.tsx`/`culled` 配列不安定性 → `focusSelectedId` 分離、`EMPTY_READONLY_SET` 返却、`App.tsx` コールバック安定化と `culled` 配列参照維持を `DES-01` / `DES-02` / `TASK-07` へ反映。
    - [High 4] `QuickStylePopover.tsx` の Focus Trap／復帰漏れと編集遷移フォーカス競合 → `DES-06` / `TASK-06` へ `QuickStylePopover.tsx` と編集遷移時スキップ条件を追加。
    - [High 5] R2 プレースホルダと `Ready`/`Hold`・作業ツリー重複不整合 → Wave 1 のみ即時 `Ready`、既存差分重複や依存待ちを `Hold` へ統一し本節へ記録。
    - [Medium 6〜11 / Low 12] `wheel` デルタ積算・パン `pointerup` フラッシュ（`DES-02`）、120ms `pendingRefreshPaths` 統合・`renamePath`/`removePath` 同期（`DES-03`）、`loadData()` `try/catch`・`rescues` 保持・50 件超非削除・`ThoughtForgePlugin` デバウンス一元化＋`SettingTab.hide()`（`DES-04`）、`redoStack` 算入・ファイル単位 LRU・`touchFile()`/`renameHistoryPath` 時 `pinnedFiles` 更新（`DES-05`）、`NodePopover` `'(untitled)'`・`Messages` 型制約・`obsidianStub.ts` `Platform` 追加（`DES-06`）、`TEST-17` 追加・`TEST-16` 閾値具体化（[verification.md](./verification.md)）、テンプレート項目補完・`ADR-01` C `FAIL` 統一・孤立サロゲート規定（本ファイル）を全件反映。
- **外部コンテキスト設計レビュー（Codex `#0d41c8ad` / 会話 `01a22b95`）記録**：
  - **レビュー方法・入力範囲**：設計 3 文書・現行コード（`HEAD` `9f9f2ef`）・ローカル `node_modules/obsidian/obsidian.d.ts`・PR #21 (`372d06a`) を静的に照合。
  - **指摘・対処結果（計 4 件：P1 × 2、P2 × 2 全件反映済み）**：
    - [P1-1] `TASK-05` 外部同期：PR #21 の `persist()` が `loadData()` を読まずメモリ上の `pluginData` から保存するため、先行待機・実行中 `persist()` が別端末追加下書き B を上書きする指摘 → `ADR-01`・`DES-04`・`FAIL-01`・`TEST-08`・`TASK-05` へ書込直前 Read-Before-Write（`loadData()` 再検証＋`DraftStore` 最新状態マージ書込）を追加し、OS 非アトミック極小 I/O 窓の限界・復旧手段（Sync 履歴／他端末再保存／`rescues`）と選択肢別利用者リスクを `GAP-04` / `GATE-01` に明記（過剰な無損失表現を是正）。
    - [P1-2] `TASK-02` メタデータ更新：無関係ノートの `changed` を弾いても `resolved` で `pendingRefreshAll = true` になる指摘（`obsidian.d.ts` L6524-6533）→ `EV-06`・`NFR-03`・`DES-03`・`FAIL-05`・`TEST-06`・`TEST-07`・`TASK-02` を改訂し、`resolve(file)` 単位追跡＋初回ロード完了後 `resolved()` の全ビュー更新抑止（`changed → resolve → resolved` 全工程で無関係ビュー更新 0 回）を規定。
    - [P2-1] `TASK-07` 描画配列再利用：ID 比較だけの `culled` 再利用はレイアウト切替や改名後に古い座標を残す指摘 → `DES-02`・`TEST-18`・`TASK-07` で再利用条件を「同一 `LayoutResult` 参照内のカメラ移動時のみ」に限定し、新 `LayoutResult` で ID 同一・座標変更の検証ケースを追加。
    - [P2-2] `TASK-01` レイアウト計算依存値：「`visibleState.visibleNodeIds` のみに依存」の誤記でレイアウト設定等が効かなくなる指摘 → `DES-01`・`TEST-01`・`TASK-01` で既存入力 `[doc, visibleState?.visibleNodeIds, settings.layoutMode, settings.edgeStyle, numberingLabels, thumbnailNodeIds]` 維持（`visibility` のみ置換）と条件変更時再計算テストを明記。
  - **再評価後の Wave 1 着手順**：PR 競合最小の `TASK-03` を先行候補とし、続いて `TASK-01` → `TASK-02` の順で着手を推奨（[tasks.md](./tasks.md) 反映済み）。
- **外部コンテキスト設計レビュー第 2 回（Codex `#c1136562` / 会話 `01a22b9c`）記録**：
  - **レビュー方法・入力範囲**：第 1 回改訂後の設計 3 文書・現行コード（`HEAD` `9f9f2ef`）・ローカル `obsidian.d.ts`・PR #21 (`372d06a`) を再照合。通常の `resolved()` 全更新および同 ID・新座標再利用の解消を確認した上で、残課題 3 件＋補足所見を受領。
  - **指摘・対処結果（計 3 件：P1 × 1、P2 × 2 及び補足所見 全件反映済み）**：
    - [P1-1] `TASK-05` 外部同期（同一 `draftId` 2 端末編集 `dirty × updated` での外部本文消失）→ `ADR-01`・`DES-04`・`FAIL-01`・`TEST-08`・`TASK-05` へ `lastSyncedTextByDraftId` 3-way 比較と新規 `draftId` 競合コピー分岐（`!dataWritable` 時 `rescues` `concurrent-edit` 退避）を追加。あわせて保存後 `clean × updated` の退避有無（α/β）と `clean × removed`（A/B）の選択指針を `GATE-01` へ整理し、保全範囲の過剰表現を解消。
    - [P2-1] `TASK-02` 参照元ノートの削除・改名順序未定義 → `DES-03`・`FAIL-05`・`TEST-07`・`TASK-02` で `removePath`/`renamePath` **より前**に `getAffectedViewPaths`（旧・新パス）で影響ビューを確保してから追跡表更新→再描画予約を行う厳密 3 段階順序を明記し、`changed`/`resolve` が一切後続しない削除・改名ケースを `TEST-07` へ追加。
    - [P2-2] `TASK-01` 実再計算回数の計測欠落 → `DES-01`・`TEST-01`（`UT + E2E`）・`TASK-01` で `App.tsx` 内の実 `layout` `useMemo` 回数を `MindMapView.getLayoutComputeCount()`（読み取り専用ゲッター）で公開し、隔離 Obsidian 実機 E2E での `'off'`/`'fixed'` 選択移動 `0 回`・`layoutMode` 変更時再計算ありを実測検証する手順を追加。
    - [補足] `TASK-03` 1,500 万文字上限は非表示ノート合計対象（多数アクティブタブ同時開時の総メモリは別途確認対象）であることを `ADR-04` と [tasks.md](./tasks.md) へ明記。
  - **再評価後の Wave 1 着手可否**：`TASK-03`（設計上着手可）、`TASK-01`（実機計測手順追記済み・着手可）、`TASK-02`（削除・改名処理順明文化済み・着手可）の 3 件とも条件充足で `Ready`、`TASK-05` は `GATE-01` 待ち `Hold`。
- **未実施の検証**：`TEST-01`〜`TEST-18` は設計段階のためすべて `Planned`（または `Blocked`）（プロダクションコード未変更）。既存のベースライン検証として `pnpm typecheck`, `pnpm lint`, `pnpm test`（19 ファイル / 116 テスト）の通過のみ実施済み（`EV-12`）。
- **着手可能タスク / 保留タスク / 次の対応**：詳細は [tasks.md](./tasks.md) を参照。次の対応は作業ツリー既存 14 ファイル差分の整理、並行 PR（#20, #21）マージ調整、および `GATE-01`（論点 1 A/B × 論点 2 α/β）・`GATE-02` の承認判断。
- **参照**：[verification.md](./verification.md) / [tasks.md](./tasks.md)
