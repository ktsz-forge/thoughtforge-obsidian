# Design: 共有ノート閲覧・解析時のリソース枯渇（DoS・メモリ保持）対策

- **Header**:
  - **Title**: 共有ノート閲覧・解析時のリソース枯渇（CPU フリーズ・上限超過本文保持・深層ハッシュ再計算）対策
  - **Mode**: `Adaptive`
  - **Depth**: `Standard`
    - 分類根拠：変更が Core（`blockScanner.ts`, `inlineMarkdown.ts`, `titleRange.ts`, `treeBuilder.ts`, `hash.ts`）・View（`imageEmbeds.ts`, `topicResolver.ts`, `viewStateRemap.ts`）・Sync（`ports.ts`, `DraftStore.ts`, `FileCoordinator.ts`）・UI（`App.tsx`）・Obsidian Host（`MindMapView.ts`, `viewGuard.ts`, `ObsidianHostAdapter.ts`, `main.ts`）の全 4 層に跨がり、トピック同一性証明（`CLAUDE.md` ルール 5）の中核である `TopicNode.ownRangeHash` の評価方式および `MindMapView` / `MindMapApp` の非同期読込・本文解放状態遷移を変更するため `Lightweight` に該当しない。一方、決済・認証・機密データ送信・不可逆なディスク書込仕様変更・`data.json` スキーマ移行を伴わず、Markdown 本文への書き戻し結果が従来と 1 バイトも変わらずコミット単位で即時切り戻し可能であるため `High Assurance` ではなく `Standard` と判定する。
  - **Review Level**: 必須 `R2` / 実施済み `R2`（独立コンテキスト `research` サブエージェント `195a7dfe-3f8a-4734-ba14-d7a755ed01ab` による Round 1 指摘 P0×2・P1×4・P2×2 解消および Round 2 再検証 `Pass` 完了 ＋ PR #22 `73cc823` 差分照合反映済み — Section 7 参照）
  - **Ref Commit / Ver**: リモート正本 `origin/main`: `73cc823`（PR #22 マージ済み） ／ 現作業ブランチ `fix/m4-heading-code-and-md-links`（`HEAD`: `5da7b2c440d7c010add3dd3a9007835a1ca484ad`、ローカル `main`: `d3c134ac1bedcb84bcda5787bfdbcd78b82cdbc0`）。`5da7b2c` と `origin/main` (`73cc823`) の全ツリー差分は `src/obsidian/MindMapView.ts` の 18 行（`fileStateChanges` / `override setState` によるノート切替時の移動先 Undo/Redo 履歴保護）のみであり、`73cc823` 時点でも本設計対象の全問題が未修正で残存していることを確認済み（`F-09`）。作業ツリー未コミット差分 14 ファイル（`DomNodeLayer.tsx`, `treeLayout.ts`, `theme.ts`, `layout.test.ts`, `manifest.json` 等）と本設計の変更対象ファイルの重複は **0 件**。仕様正本 [prd.md](../prd.md) (v0.5)・[design.md](../design.md) (v0.5)・[CLAUDE.md](../../CLAUDE.md)。
  - **Status**: `READY FOR IMPLEMENTATION`
    - 判定根拠：必須レビュー水準 `R2`（独立コンテキストサブエージェントによる Round 1 批判的検証および Round 2 再検証 `Pass`・残指摘 0 件）、必須制約（`CON-01`, `CON-02`, `INV-01`, `INV-02`）適合確認、必須承認 Human Gate 0 件をすべて満たし、全実装タスク（`TASK-01`〜`TASK-05`）の外部ブロッカーが `None` であるため。（※本ステータスは設計上の実装着手準備完了を示すものであり、ユーザーからの別途明示的な実行許可がない限りプロダクションコードは変更しない。）

---

## 1. Executive Summary

### 解決する問題
Codex セキュリティ監査（`#477c1768` / `01a22be5`）で指摘された 3 件のリソース枯渇懸念を起点に全呼び出し経路と独立 R2 レビューで深掘り調査・実測した結果、共有ノートをマインドマップで開いた際または参照解決した際に Obsidian の UI スレッド停止や不要なヒープ占有を引き起こす以下の 3 系統（計 10 経路）の問題を特定した。
1. **パーサー・インライン・画像埋め込み・見出し強調解析の超線形計算量（最優先）**：2 MiB 上限内のノートであっても、①未完結のリンク角括弧・丸括弧・山括弧・クォート、②入れ子 Wiki リンク/埋め込み、③異長の未閉鎖バッククォート列、④Bare URL 末尾の大量句読点（`inlineMarkdown.ts`）、⑤見出し/リスト行内の大量空白に続く非 `#` / 非ブロック ID 文字（`titleRange.ts`）、⑥パイプ省略時の表区切り近似行（`blockScanner.ts`）、⑦未閉鎖の強調記号 `**` / `~~` / `__`（`topicResolver.ts`）のいずれかが含まれると、同一範囲の再走査または正規表現の二乗バックトラック（CWE-1333 / CWE-400）により $\Theta(L^2)$（一部 $\Theta(L\sqrt{L})$）となり、50〜100 KB の単一行・本文で **約 1.1〜9.7 秒**（2 MiB 換算で数十分規模）スレッドが停止する。特に `extractImageEmbeds` は最大約 2 MiB の `node.noteText` にも適用される。
2. **容量上限（2 MiB）判定前の全文読込と、拒否後の Host / React 両層での本文メモリ保持**：`MindMapView.reloadFromFile` が事前サイズ確認なしに `vault.read(file)` で全文を UTF-16 文字列へ展開し、`status: 'blocked'` 判定後も `MindMapView.lastRenderedSnapshot.rawText` に全文を保持し続ける。さらに正常表示から外部肥大化等で `blocked` へ遷移した際、マウント維持された `MindMapApp`（`App.tsx`）の state/ref にも旧 `MindMapDocument` が残り続ける。
3. **深層リストにおける部分木ハッシュ（`ownRangeHash`）と終端行伝播の反復計算**：2 MiB・5,000 トピック上限内の深いリスト（例：深さ 800 ＋ 末端 1.4 MiB 本文、計 1.65 MiB）を開く・履歴復帰する・編集するだけで、全先祖ノードが末端本文を含むスライスに対して毎回 `hashText` を計算し **約 1.95 秒**（編集時は Dry-Run 込みで約 3.9 秒）を要する。

### 推奨設計の結論
- **`ADR-01`（後方走査ジャンプ表＋後方文字走査による厳密 $O(L)$ 化）**：外部依存を追加せず、①バッククォートラン表、②先行トークンのジャンプ位置に依存しない**ラベル・丸括弧の後方走査ジャンプ表**（実装時 `D1`：初版の遷移森オイラーツアー案から縮約）、③`<...>`・クォート・`[[`・`![[` の次停止位置表、④Bare URL 末尾および `titleRange.ts`（閉じ `#`・末尾 `^id`）の線形後方文字走査と `blockScanner.ts` `TABLE_SEP_RE` の隣接空白曖昧性除去、⑤`topicResolver.ts` のコードポイント境界・行終端対応右→左閉じ候補索引（1 文字強調連続時の外側 greedy `?` 結合バグも解消）を導入し、全経路を最悪時間計算量 $O(L)$ に統一する。
- **`ADR-02`（BOM 境界考慮の常時 `adapter.stat` 事前遮断＋事後 TOCTOU 二重ガード＋Host/React 両層の拒否時即時解放）**：`TFile.stat.size` の古いキャッシュ（外部肥大化直後に上限以下の古い値を指すケース、および外部縮小直後に上限超過の古い値を指すケースの双方向）に依存せず、読込・書込前に毎回 `vault.adapter.stat(file.path)` で実ディスクサイズを確認し、`> maxBytes + 3` であればキャッシュ値に関わらず `vault.read` / `vault.process` を **0 回** で遮断する（直後の TOCTOU 競合は読込後の既存 `utf8ByteLength` ガードで捕捉）。またすべての `blocked` 遷移および読込例外時に `MindMapView.lastRenderedSnapshot` と `MindMapApp`（`App.tsx`）内の旧 `MindMapDocument` state/ref を即時クリアして本文保持を 0 バイトにする。
- **`ADR-03`（ゼロコピー `hashTextRange`＋`ownRangeHash` 遅延メモ化＋逆順祖先照合・バケット遅延評価）**：`TopicNode.ownRangeHash` の公開値（FNV-1a 64-bit）と既存 `data.json` 下書き互換を 100% 維持するため、`hashTextRange` と列挙可能なメモ化 getter を導入し、`subtreeRange` をボトムアップ $O(N)$ で確定する。さらにゼロアロケーション逆順祖先照合 `matchesAncestorTitlePath` による短絡評価順序修正（`DraftStore`・`createHistoryAnchor`・`resolveHistoryAnchor`）と `viewStateRemap` のバケット単位遅延索引化により、閲覧・履歴往復・通常編集時のハッシュ走査量を $O(B + N)$ に抑える。

### 主要変更範囲・トレードオフ・未解決事項・現在の Status
- **主要変更範囲**：
  - Core: `src/core/hash.ts`, `src/core/parser/{blockScanner,inlineMarkdown,titleRange,treeBuilder}.ts`
  - View: `src/core/view/{imageEmbeds,topicResolver,viewStateRemap}.ts`
  - Sync: `src/sync/{ports,DraftStore,FileCoordinator}.ts`
  - UI: `src/ui/App.tsx`
  - Host: `src/obsidian/{viewGuard,MindMapView,ObsidianHostAdapter}.ts`, `src/main.ts`
  - Tests: 対応する `tests/{core,sync,obsidian}/*`（作業ツリーの既存未コミット 14 ファイルとの重複は **0 件**）。
- **主要トレードオフ**：`ADR-03` では既存の永続化下書き（`DraftEntry.targetOwnRangeHash`）および既承認契約（`docs/nfr-hardening` `NFR-01`）との 100% 値互換を優先して Option B を採用する。その代償として、①正常表示中の `MindMapDocument` が正規化済み本文 `lfText`（上限 2 MiB 以内、`blocked` 遷移時は React 側含め即時解放）を参照保持する、②全階層が同一タイトルで深くネストし親をまたぐ Cross-Parent 検索が走る極端な編集操作のみ $\Theta(D \cdot B)$ が残る（`GAP-03`）。
- **未解決重大事項**：必須の未承認 Human Gate（`GATE-xx`）は **0 件**。実機 Electron ヒープ計測およびオンライン脆弱性 DB 照会は `GAP-01`〜`GAP-03` として管理する。

---

## 2. As-Is Analysis / Discovery

### 調査範囲と未調査範囲
- **調査済み範囲**：
  - 全対象モジュールと Caller / Callee：`src/core/parser/{inlineMarkdown,titleRange,treeBuilder,blockScanner,index}.ts`, `src/core/hash.ts`, `src/core/model.ts`, `src/core/patch/{planner,validator}.ts`, `src/core/view/{imageEmbeds,topicPresentation,topicResolver,viewStateRemap}.ts`, `src/sync/{ports,DraftStore,FileCoordinator}.ts`, `src/ui/{App,DomNodeLayer,NodePopover,editSession}.ts*`, `src/obsidian/{MindMapView,viewGuard,ObsidianHostAdapter,ObsidianMetadataProvider}.ts`, `src/main.ts`
  - DOM シンク・外部通信・プロトコル検証：リポジトリ全体の `innerHTML` / `dangerouslySetInnerHTML` / `eval` / `new Function` / `href=` / `src=` / `window.open` / `clipboard` 全検索
  - 型定義・ロックファイル・既存テスト・最悪入力実測：`node_modules/obsidian/obsidian.d.ts`、`package.json`, `pnpm-lock.yaml`、既存単体テスト 20 ファイル（122 件）およびオンメモリ最悪ケース計測
- **未調査範囲**：
  - 隔離 Obsidian Desktop 実機（Chromium Renderer）における巨大ファイル拒否前後の V8 ヒープスナップショット実測値および実フレーム停止時間（`GAP-01`）
  - 外部ネットワーク経由の npm 脆弱性データベース照会（`pnpm audit`）（`GAP-02`）

### 根拠付き Fact 一覧

| Fact ID | ラベル | 確認内容 | 参照箇所・版・観測条件 |
|---|---|---|---|
| `F-01` | `[Fact: Normative]` | 2 MB 超・5,000 トピック超・閉じない frontmatter は地図で開かない（Fail-Closed）。Markdown 正本・未対応ブロック 1 バイト非破壊・トピック同一性フェイルクローズ原則（行番号や連番 `n-*` フォールバック禁止）を厳守する。 | [prd.md](../prd.md#L51-L55), [CLAUDE.md](../../CLAUDE.md#L10-L23) |
| `F-02` | `[Fact: Normative]` | `innerHTML` 等の生 HTML 注入禁止、外部リンクは `http:` / `https:` のみ、内部リンクと画像は `..` およびスキーム指定を遮断。4 層アーキテクチャで `src/core/` は Obsidian 非依存の純粋 TS を維持する。また既承認 `NFR-01` にて `utf8ByteLength` と `ownRangeHash` は従来実装と 100% 一致する結果を返す契約がある。 | [design.md](../design.md#L8-L14), [design.md](../design.md#L59-L60), [nfr-hardening/design.md](../nfr-hardening/design.md#L84) |
| `F-03` | `[Fact: Implemented]` | ①`tokenizeInlineMarkdown`（`inlineMarkdown.ts:184-307`）と `extractImageEmbeds`（`imageEmbeds.ts:73-167`）は、`[` / `![` ごとに `parseMarkdownLinkOrImageAt`、`` ` `` ごとに `findCodeSpanEnd`、`[[` / `![[` ごとに `indexOf(']]')` + `slice` を呼び不成立時に `i += 1` しか進まず、Bare URL 末尾除去 `replace(/[.,;:!?]+$/, '')`（L292）も非アンカー二乗バックトラックを持つ。②`parseTitleParts`（`titleRange.ts:14-15, 67-68`）は非アンカー正規表現 `CLOSING_ATX_HASHES_RE`・`BLOCK_ID_SUFFIX_RE` を持ち同一 `titleRaw` を 2 回トークナイズする。③`blockScanner.ts:73` の `TABLE_SEP_RE` は先頭・末尾の `\|?` 空一致時に `[ \t]*[ \t]*` が隣接する。④`extractNodeImageEmbeds`（`imageEmbeds.ts:173-189`）は最大約 2 MiB の `node.noteText` にも実行される。 | [inlineMarkdown.ts](../../src/core/parser/inlineMarkdown.ts#L23-L307), [titleRange.ts](../../src/core/parser/titleRange.ts#L14-L109), [blockScanner.ts](../../src/core/parser/blockScanner.ts#L73), [imageEmbeds.ts](../../src/core/view/imageEmbeds.ts#L73-L189), [ObsidianMetadataProvider.ts](../../src/obsidian/ObsidianMetadataProvider.ts#L193-L206), [App.tsx](../../src/ui/App.tsx#L506-L521) (HEAD `5da7b2c`) |
| `F-04` | `[Fact: Implemented]` | 見出しサブパス解決 `resolveTopicBySubpath` 内の `stripNonCodeFormatting`（`topicResolver.ts:5-11, 66-70`）は `/(\*\*\|~~)([^\s](?:.*?[^\s])?)\1/g` と `/__(...)__/gu` を不動点ループ `while (stripped !== masked)` で実行しており、未閉鎖の `**a ` 等で二乗バックトラックを起こす。また外側の `?` が greedy であるため `"**a** and **b**"` が単一マッチ `"a** and **b"` に誤結合する潜在不具合を持つ。 | [topicResolver.ts](../../src/core/view/topicResolver.ts#L5-L73) (HEAD `5da7b2c`) |
| `F-05` | `[Fact: Implemented]` | `MindMapView.reloadFromFile`（`MindMapView.ts:433-453`）はサイズ事前確認なしに `vault.read(file)` を呼び、`blocked` 判定後も `lastRenderedSnapshot` に `rawText` を保持し続ける。さらに同一ファイルの `ok` → `blocked` 遷移時、`MindMapApp`（`App.tsx:234-280, 406-436`）の `selectionState.doc`・`prevDocStateRef`・`lastRemapIndexRef` が旧 `MindMapDocument` を保持し続ける。また `main.ts:277, 303` と `MindMapView.ts:566` は `void view.reloadFromFile(file)` で呼んでおり、`ObsidianHostAdapter.ts:11-25` にも事前サイズ確認がない。なお `obsidian.d.ts` には同期 `TFile.stat.size`（L4485, L9932）と非同期 `DataAdapter.stat`（L3218）が存在する。 | [MindMapView.ts](../../src/obsidian/MindMapView.ts#L433-L599), [App.tsx](../../src/ui/App.tsx#L234-L436), [main.ts](../../src/main.ts#L277-L303), [ObsidianHostAdapter.ts](../../src/obsidian/ObsidianHostAdapter.ts#L11-L25), `node_modules/obsidian/obsidian.d.ts` (L3218, L4485, L9932) |
| `F-06` | `[Fact: Implemented]` | `buildMindMapDocument`（`treeBuilder.ts:253-261, 564-587`）は各行で親鎖を辿る `propagateLastOwnedLine` を行い、終盤で全ノードの `ownSlice = lfText.slice(...)` から `hashText`（FNV-1a、`hash.ts:22-41`）を即時計算する。`ownRangeHash` を全ノード走査で参照する箇所は `viewStateRemap.ts:55-90`（無条件全件索引化）、`DraftStore.ts:74-78`（`hasIdenticalStructuralSibling`）、`topicResolver.ts:431-435`（`createHistoryAnchor`）、および **`topicResolver.ts:524-527`（`resolveHistoryAnchor`）** であり、後者 3 箇所はいずれも `ancestorPath` 照合より前に `ownRangeHash` を比較している。 | [treeBuilder.ts](../../src/core/parser/treeBuilder.ts#L253-L587), [hash.ts](../../src/core/hash.ts#L22-L41), [DraftStore.ts](../../src/sync/DraftStore.ts#L70-L211), [topicResolver.ts](../../src/core/view/topicResolver.ts#L414-L533), [viewStateRemap.ts](../../src/core/view/viewStateRemap.ts#L55-L90) |
| `F-07` | `[Fact: Implemented]` | DOM シンク・外部遷移・画像埋め込みの静的監査結果：`innerHTML` / `dangerouslySetInnerHTML` / `eval` / `new Function` は 0 件。外部 URL は `http:` / `https:` 限定＋`noopener,noreferrer`、内部リンク・画像は生文字列とデコード後の双方で `/`・`\`・スキーム・`..` を拒断、SVG も `<img src={...}>`（スクリプト非実行）でのみ描画。ランタイム依存は `react@19.3.1` と `react-dom@19.3.1` のみ。 | [MindMapView.ts](../../src/obsidian/MindMapView.ts#L94-L122), [imageEmbeds.ts](../../src/core/view/imageEmbeds.ts#L39-L57), [DomNodeLayer.tsx](../../src/ui/DomNodeLayer.tsx#L432-L438), [pnpm-lock.yaml](../../pnpm-lock.yaml#L10-L54) |
| `F-08` | `[Fact: Observed]` | 現行 HEAD（`5da7b2c`）上の Node 実測結果：①既存単体テスト 20 ファイル / 122 件全通過（893 ms）。②`"# " + "[a".repeat(50_000)`（100 KB）の `parseMarkdownToMap` に **9,680.3 ms**。③`"![a".repeat(33_333)`（100 KB）の `extractImageEmbeds` に **3,379.6 ms**。④`"# "` + `"[[".repeat(25_000) + "target]]"`（50 KB）に **83.8 ms**、異長未閉鎖バッククォート列（60 KB）に **57.5 ms**。⑤`"# https://" + ".".repeat(60_000) + "a"`（60 KB Bare URL）に **3,540.5 ms**。⑥`"# a" + " ".repeat(50_000) + "x"`（50 KB 見出し内部空白＋末尾非 `#`）で `titleRange.ts` 後方正規表現が **2,091.6 ms**。⑦`"\| h \|\n" + " ".repeat(30_000) + "---" + " ".repeat(30_000) + "\|---a"`（60 KB 表区切り近似行）で `TABLE_SEP_RE` が **1,119.4 ms**。⑧`"## " + "**a ".repeat(10_000)`（40 KB 見出し）への `resolveTopicBySubpath` に **616.5 ms**。⑨タブ字下げ深さ 800 ＋ 末端 1.4 MB 本文（1,725,899 B）の `parseMarkdownToMap` に **1,946.6 ms**。 | 2026-11-30 ローカル Node v22 + esbuild オンメモリ計測結果 |
| `F-09` | `[Fact: Implemented]` | PR #22 が `origin/main`（`73cc823`）へマージ済みであり、現作業ブランチ `HEAD`（`5da7b2c`）との全ツリー差分は `src/obsidian/MindMapView.ts` の 18 行（コミット `f990efd`：`fileStateChanges` カウンタ・`override async setState`・`onUnloadFile` 先頭の `if (this.fileStateChanges === 0) this.plugin.trackHistoryView(this, null)`）のみである。`73cc823` 時点でも `F-03`〜`F-06` の全問題が未変更のまま残存しており、実装時は `MindMapView.ts` の先祖返りを防ぐため `origin/main`（`73cc823`）を起点とする必要がある。 | `git diff HEAD..origin/main`（2026-11-30 確認、Codex `#d9ff85d6` 照合） |

### 仕様矛盾と残余リスク
- **検出した仕様矛盾・潜在不具合**：
  1. UTF-8 BOM（3 バイト）付きファイルで `file.stat.size` と `utf8ByteLength(rawText)` が最大 3 バイト乖離し得るため、`ADR-02` で事前遮断閾値を `maxBytes + 3` に揃える。
  2. `topicResolver.ts:7` の `/(\*\*|~~)([^\s](?:.*?[^\s])?)\1/g` は外側の `?` が greedy であるため、1 文字強調が 1 行に複数ある `"**a** and **b**"` を `"a** and **b"` と誤変換していた（`F-04`）。`DES-02` で本来の最短一致 `"a and b"` へ正す。
- **探索終了理由**：全対象経路と R2 独立レビューで検出された追加経路まで実測・反例確認が完了し、これ以上の探索で設計判断が変わる可能性が低いため終了条件を満たした。
- **残余リスク**：`GAP-01`（実機 Electron ヒープ実測）、`GAP-02`（オンライン `pnpm audit`）、`GAP-03`（同名深層ネスト Cross-Parent 編集時の残余走査）。

---

## 3. Problem, Goals / Non-Goals & Requirements

### Problem（症状と根本原因の分離）
- **症状 1**：上限（2 MiB）よりはるかに小さい 40〜100 KB の共有ノートを開いたりリンク解決したりするだけで、Obsidian 全体の画面操作が数秒〜数十分間完全にフリーズし得る。
  - **根本原因**：`inlineMarkdown.ts`・`imageEmbeds.ts` が不完全な括弧・コードスパン・Wiki リンクに遭遇した際に走査済み構造を保持せず 1 文字進めて再探索し、加えて `inlineMarkdown.ts`（Bare URL 末尾）・`titleRange.ts`（閉じ `#`・末尾 `^id`）・`blockScanner.ts`（`TABLE_SEP_RE`）・`topicResolver.ts`（`**`/`~~`/`__`）に非決定的な二乗バックトラック正規表現が存在する。
- **症状 2**：2 MiB を超える巨大ノートや構造上限超過ノートを開いた際、表示は拒否されるにもかかわらず一時的・継続的に大きなメモリを消費する。
  - **根本原因**：`MindMapView`・`ObsidianHostAdapter` に事前サイズ確認がなく、さらに `blocked` 遷移後も `MindMapView.lastRenderedSnapshot` およびマウント維持された `MindMapApp`（`App.tsx`）の state/ref が本文・旧 `MindMapDocument` を保持し続ける。
- **症状 3**：上限内の深い箇条書きノートで末端に長い本文があると、マップ表示・履歴復帰・編集検証処理が数秒間遅延する。
  - **根本原因**：`treeBuilder.ts` が全トピックの部分木スライス生成と FNV-1a ハッシュ計算を即時実行し、`viewStateRemap`・`DraftStore`・`topicResolver`（`createHistoryAnchor` / `resolveHistoryAnchor`）も祖先パスで絞り込む前に `ownRangeHash` を評価している。

### Goals / Non-Goals
- **Goals**：
  - 2 MiB・5,000 トピック上限内のあらゆる構文入力に対し、ブロック走査・タイトル境界抽出・インライン解析・画像抽出・見出し強調照合・マップ初期表示・履歴復帰の計算量を線形化し UI フリーズを根絶する。
  - 上限超過ノートの本文読込を事前に遮断し、すべての `blocked` 状態および読込例外時に Host 層・React 層の双方で本文・旧ドキュメント参照保持をゼロにする。
  - 既存の Markdown 解釈・最小差分パッチ・トピック同一性フェイルクローズ原則・永続化下書き互換を完全に維持する。
- **Non-Goals**：
  - `maxBytes`（2 MiB）や `maxTopics`（5,000）の上限値自体の変更、Web Worker 化、`data.json` スキーマ変更、`ownRangeHash` ダイジェスト計算式の変更、外部リンク/画像パストラバーサル仕様の変更。

### 要件・不変条件・必須制約と受入条件

| ID | 区分 | 要件・不変条件・制約（実装手段を含まない要求定義） | 観測・検証可能な受入条件（Acceptance Criteria） |
|---|---|---|---|
| `REQ-01` | 機能要件 | **構文解析・画像抽出・見出し照合の仕様互換維持**：ブロック分類・タイトル範囲抽出・リンク抽出・表示名整形・`#tag` 分割・画像埋め込み抽出・見出しサブパス解決が、既存の正常系・境界系入力に対して従来と同一の結果を返すこと（ただし `F-04` の 1 文字強調連続 `"**a** and **b**"` 等は正しい最短一致 `"a and b"` として解決すること）。 | 既存テスト全件に加え、先行リンク/Wiki/URL 内の単発 `` ` ``・末尾 `\`（例：`` `[a](b.md "foo`bar") and [c](d.md) `code` ` ``）、`![[]]pic.png]]`、`` \` `` 直後のバッククォート、サロゲートペア英数字に挟まれた単語内 `__`（`𠮷__bar__𠮷`）、行終端を含むサブパス、1 文字強調連続の全ケースで期待通りの結果と 100% 一致すること。 |
| `REQ-02` | 機能要件 | **上限超過ノートの事前読込抑止と双方向キャッシュ不整合・TOCTOU 耐性**：ディスク上の実サイズが安全上限を超えるノートをマップで開く際および編集書込前に、メモリ上の `file.stat.size` キャッシュの新旧に関わらず本文全体を読み込まずに安全停止し、外部で上限以下に縮小された場合は再読込で正常表示へ復帰すること。また UTF-8 BOM 付き上限境界（`2 MiB` 本文 + 3B BOM）で従来の判定結果と矛盾しないこと。 | 1) **キャッシュ `file.stat.size` が上限以下（古い値）であっても実ディスクサイズが `> maxBytes + 3` であれば、`vault.read` および `vault.process` の呼び出し回数がともに `0 回`** で安全拒否されること。2) 逆に古い `file.stat.size` が上限超過でも実ディスクサイズが縮小済みなら `vault.read` が実行され `status: 'ok'` へ遷移すること。3) `stat` 直後の TOCTOU 肥大化および 3B BOM 境界は読込後の `utf8ByteLength` 二重確認で正確に判定されること。 |
| `REQ-03` | 機能要件 | **表示拒否（`blocked`）・読込失敗時の全層本文非保持**：いかなる理由で表示が拒否された場合（初期 `blocked` および `ok` からの遷移の双方）も、Host ビューおよび React コンポーネントがノート本文や旧 `MindMapDocument` を保持しないこと。 | 1) 事前遮断・事後 `blocked`・`ok → blocked` 遷移のすべてで `MindMapView.lastRenderedSnapshot === null` かつ `MindMapApp` 内の旧 `MindMapDocument` state/ref が `null` に解放されること。2) アンロード後の同一 `blocked` ファイル再オープンで白紙にならず blocked 画面が描画され、正常化後の再読込で正常描画されること。 |
| `NFR-01` | 非機能要件 | **ブロック・タイトル・インライン・画像・強調解析の線形時間保証**：長さ $L$（上限 2 MiB 以内）の任意の単一行・ノート本文に対して、全解析経路が入力長に対し線形スケーリングで完了し、病的入力による UI スレッド停止を起こさないこと。 | 100 KB（および 500 KB）の最悪入力全 9 パターン（未閉鎖 `[a`・`[a](<`・`[a]((`・`[a](u "`・`[[`・異長 `` ` ``・Bare URL 連続 `.`・内部大量空白＋非 `#`/`^`・表区切り近似行・未閉鎖 `**a `/`~~a `/`__a `）の処理時間が Node 環境でそれぞれ **50 ms 未満（500 KB で 200 ms 未満）**、25 KB→100 KB 時間比が **6 倍以下** であること。 |
| `NFR-02` | 非機能要件 | **深層リスト閲覧・履歴往復・通常操作時のハッシュ計算負荷抑制**：2 MiB・5,000 トピック上限内の深いネスト構造を持つノートを開いた際、選択移動・履歴記録・履歴 Back 復帰・同一親内編集を行った際に、末端本文の深さ倍の反復ハッシュ計算が発生しないこと。 | 深さ 800・末端 1.4 MB 本文（全ノード同名 `- item` を含む、計約 1.7 MB）のノートに対する `parseMarkdownToMap`＋履歴アンカー記録＋変更後文書への `resolveHistoryAnchor`＋同一親内編集・リマップの合計時間が Node 環境で **200 ms 未満** であること。 |
| `INV-01` | 不変条件 | **Markdown 正本・非破壊原則**：Markdown ファイルへ色・座標・内部識別子を一切書き込まず、未対応ブロックを 1 バイトも改変しないこと。 | すべての既存パッチ・Dry-Run 検証テストが無変更で通過し、編集出力バイト列が従来と完全一致すること。 |
| `INV-02` | 不変条件 | **`ownRangeHash` 値互換とトピック同一性フェイルクローズ原則**：`TopicNode.ownRangeHash` の値が全ノードについて `hashText(lines.slice(startLine, endLine).join('\n'))` とビット単位で 100% 一致し、下書き復元・選択リマップ・ナビゲーション履歴復帰のフェイルクローズ判定が一切劣化しないこと。 | 全ノードの `node.ownRangeHash` 一致・列挙性テスト、`DraftStore` 曖昧判定テスト、`viewStateRemap` 誤選択防止テスト、`topicResolver` 重複ブロック ID フェイルクローズテストが 100% 通過すること。 |
| `CON-01` | 必須制約 | **4 層分離・公開審査基準・外部依存ゼロ追加**：`src/core/` から `obsidian` を参照せず、非公開 API・`innerHTML`・`console.log` を使用せず、新規 npm ランタイム依存を追加しないこと。実装完了時は `pnpm verify` を通過させること。 | `package.json` の `dependencies` 無変更、`pnpm verify` エラー/警告 0 件。 |
| `CON-02` | 必須制約 | **設計フェーズ権限境界と作業ツリー保護**：ユーザーからの明示的な実装許可があるまでプロダクションコードを変更しない。また実装時は作業ツリー上の既存未コミット 14 ファイルに干渉せず対象ファイルのみを扱うこと。 | 本設計工程における `src/`・`tests/` への変更差分が 0 件であること。 |

### Architectural Drivers（優先順位順）
1. **データ安全性・構文等価性・フェイルクローズ不変条件の死守（`REQ-01`, `INV-01`, `INV-02`）**
2. **2 MiB 上限内での全解析経路の最悪時間計算量 $O(L)$ / $O(B+N)$ 保証（`NFR-01`, `NFR-02`）**
3. **非同期 I/O・キャッシュ鮮度・React マウント状態との整合性（`REQ-02`, `REQ-03`）**

### Assumptions / Unknowns
- `[Assumption]` `ASM-01`：Obsidian Desktop の `vault.read(file)` は UTF-8 ファイルを文字列化する際、先頭 UTF-8 BOM（最大 3 バイト）を除きディスク上のバイト長と `utf8ByteLength` が一致する（崩れた場合の影響先：`REQ-02`, `DES-03`。事後 `utf8ByteLength` 二重ガードにより安全性は常に維持される）。
- `[Unknown]` `UNK-01`：実機 Electron（Chromium）プロセスにおける巨大ファイル拒否前後の V8 ヒープ実測値と GC 回収タイミング（解消先：`TASK-05` / `GAP-01`）。
- `[Unknown]` `UNK-02`：npm パッケージの最新オンライン脆弱性アドバイザリ照合結果（解消先：`GAP-02`）。

---

## 4. Design Exploration & ADRs

### ADR-01 — パーサー・インライン・画像埋め込み・見出し強調解析の線形時間化方式
- **Decision / Authority**: `[Decision]` **Option B を採用** ／ Authority: **`Autonomous`**（公開 I/F 不変の内部アルゴリズム改善および潜在正規表現バグ修正）
- **関連要件 / 制約**: `REQ-01`, `NFR-01`, `CON-01`, `F-03`, `F-04`, `F-08`

| 比較項目 | Option A：探索長・ネスト深さ固定キャップ打ち切り | Option B（推奨）：遷移森ポテンシャル索引＋単調カーソル＋線形後方走査＋右→左閉じ候補索引 | Option C：外部 CommonMark パーサー（`micromark` 等）の導入 |
|---|---|---|---|
| **構造・責務・状態所有権** | 走査文字数（例 1,024 文字）や深さを超えたら `null` で打ち切る | `inlineMarkdown.ts` が一過性の `InlineScanIndex`（バッククォート索引＋ラベル遷移森ポテンシャル索引＋単調カーソル群）を所有し `imageEmbeds.ts` と共有。`titleRange.ts` / `blockScanner.ts` / `topicResolver.ts` も非決定バックトラックを線形走査へ置換 | 外部 AST パーサーを `dependencies` に追加し、出力 AST を独自トークンへ変換 |
| **Hard Constraints Gate** | **`FAIL`**（`REQ-01` 違反：最大 2 MiB の正当な `node.noteText` 後半や長大 URL を見落とす） | **`PASS`**（`REQ-01`, `NFR-01`, `CON-01` すべて適合） | **`FAIL`**（`CON-01` 外部依存追加禁止に抵触、かつ Obsidian 固有 `[[Note\|A \| B]]`・`%20` 非デコード規約と不整合） |
| **既存への影響** | 長文ノートでの画像・リンク欠落という機能退行を招く | 公開関数シグネチャ完全維持。先行トークン内の単発 `` ` `` による位相ズレも遷移森法でゼロにし、1 文字強調連続の誤結合も解消 | バンドル肥大化と細部の解釈差による回帰リスク大 |
| **利点・欠点・リスク** | 利点：実装が極小。<br>欠点：正当データで誤判定する。 | 利点：任意の開始位置・任意の構文組合せで既存ループと数学的に恒等同値のまま厳密 $O(L)$ 時間・$O(L)$ 空間を保証。<br>欠点：`Int32Array` 遷移森索引の実装がやや緻密（Differential Test で完全検証）。 | 利点：標準構文の自前実装が減る。<br>欠点：Obsidian 拡張記法で結局独自前処理が必要。 |
| **コスト・運用負荷 / 可逆性** | 低 / 即時 Revert 可 | 中（純粋 TS 約 220 行）/ モジュール単位で即時 Revert 可 | 高 / 依存巻き戻し要 |
| **採用適性・不適条件** | 不適 | 出力等価性と最悪計算量 $O(L)$ の双方を妥協できない本件に最適 | 独自記法を持たない新規プロジェクト向き |

- **推奨案への最強の反論**：「角括弧対応は文字列先頭 `0` からエスケープとコードスパンを 1 パス走査してスタックで取ればもっと単純ではないか？」
  - **反論への検証応答（R2 `P0-1` で実証済み）**：先頭 `0` からの単純 1 パスでは、`` `[a](b.md "foo`bar") and [c](d.md) `code` ` `` や `` `[[Note|`alias]]` `` や `` `https://example.com/`path` `` のように先行トークン内部に単発の `` ` `` や末尾 `\` が含まれる正当入力において、後続の `` `code` `` と結合して偽のコードスパンを形成し、間にある正当な `[c](d.md)` を消失させる。ラベル走査の 1 ステップ遷移木（終端 $L$ を根とする森）上でポテンシャルオイラーツアーを行えば、先行トークンのジャンプ位置に一切依存せず全開始位置で現行 `while` ループと 100% 同一結果が $O(L)$ で得られるため、遷移森法が不可欠である。
- **結論が覆る条件（感度）**：将来 Obsidian 本体が公開同期 API としてタイトル・任意文字列断片の公式インライントークナイザを提供した場合のみ再評価する。
- **実装時の変更（`D1`）**：Option B の採用は維持したまま、索引の内部方式を遷移森オイラーツアーから後方走査ジャンプ表へ縮約した（詳細は `DES-01`）。上の比較表は採用判断時の記録として残す。

---

### ADR-02 — 上限超過ノートの事前サイズ判定と拒否時メモリ解放境界
- **Decision / Authority**: `[Decision]` **Option C を採用** ／ Authority: **`Autonomous`**（既存の `2 MiB` 安全停止仕様を守りつつ Host・React 両層の不要な読込・保持を除去）
- **関連要件 / 制約**: `REQ-02`, `REQ-03`, `CON-01`, `F-01`, `F-05`, `ASM-01`

| 比較項目 | Option A：`vault.read` 事後判定維持＋`blocked` 時のスナップショット解放のみ | Option B：`TFile.stat.size` キャッシュ優先判定（または `stat.size > maxBytes + 3` 時のみ `adapter.stat` 確認） | Option C（推奨）：常時 `vault.adapter.stat` 事前実サイズ確認（`maxBytes + 3` 閾値）＋事後 TOCTOU 二重ガード＋Host/React 両層解放＋Host 書込前ガード |
|---|---|---|---|
| **構造・責務・状態所有権** | 毎回全文読込し、`blocked` 時のみ参照を捨てる | メモリ上の `file.stat.size` が上限以下ならディスク照会せず `vault.read`/`process` へ進む | ①読込・書込前に毎回 `vault.adapter.stat(path)` で実ディスクサイズを確認し、`> maxBytes + 3` なら `file.stat.size` の値に関わらず `vault.read`/`process` を 0 回で遮断、②`stat`〜`read` 間の TOCTOU 変化は読込後の `utf8ByteLength` ガードで捕捉、③`blocked` 時は `MindMapView.lastRenderedSnapshot` と `MindMapApp` 内 `MindMapDocument` state/ref の双方を `null` 化 |
| **Hard Constraints Gate** | **`FAIL`**（`REQ-02` 未達：巨大ファイルで毎回全文 I/O とピークヒープが発生） | **`FAIL`**（`REQ-02` 未達：外部プロセスで 10 KB → 50 MiB に肥大化した直後で `file.stat.size` がまだ古い 10 KB のとき、巨大な本文を `vault.read`/`process` で読み込んでしまう — Codex `#bb5e98f8` 指摘） | **`PASS`**（`REQ-02`, `REQ-03`, `CON-01` すべて適合） |
| **既存への影響** | 数百 MiB ファイルを開いた瞬間のフリーズ・OOM リスクが残る | キャッシュ未更新窓での外部肥大化に対して無防備になる | 通常のノート読込・書込時にローカル `adapter.stat` 1 回（数十 $\mu\text{s}$）が増えるのみで、双方向のキャッシュ遅延と BOM 境界を完全に吸収 |
| **利点・欠点・リスク** | 利点：最小差分。<br>欠点：事前サイズ確認を満たさない。 | 利点：通常時の `stat` 1 回を省ける。<br>欠点：外部肥大化直後の古いキャッシュで破綻する。 | 利点：キャッシュ大小どちらのズレでも実サイズで正確に事前遮断し、TOCTOU・React 旧ドキュメント解放・再マウント整合まで完結。<br>欠点：通常ノートにも `adapter.stat` 1 回が加わり、非同期境界で `isStaleAsyncViewUpdate` 照合が必要。 |
| **コスト・運用負荷 / 可逆性** | 低 / 即時 Revert 可 | 低 / 即時 Revert 可 | 低（約 80 行）/ 即時 Revert 可 |
| **採用適性・不適条件** | 不適 | 外部プロセスによるファイル変更が起きない環境のみ可 | 外部エディタ・Git・Sync でファイルサイズが随時変化し得る Obsidian 環境に最適 |

- **推奨案への最強の反論**：「通常の小さなノートを開くたびにも `vault.adapter.stat` が 1 回増えること、および `adapter.stat` が `null` や例外を返した場合や `stat` 直後にファイルが書き換わった場合はどうなるのか？」
  - **反論への検証応答**：①ローカル FS 上の `stat` 1 回は本文読込の数十分の 1 未満（$< 0.1\text{ ms}$）であり体感遅延は生じない。②`adapter.stat` が `null`（ファイル不在）または非ファイルまたは例外を返した場合は、もし `file.stat.size > maxBytes + 3` なら `'file-too-large'`、それ以外は読込 I/O エラーとしてフェイルクローズし、実サイズ未確認のまま `vault.read` / `vault.process` を呼ばない（`RULE-02` Case R2-5, `FAIL-01`）。③`stat` 直後〜`read` 完了の極小窓で肥大化する TOCTOU は `parseMarkdownToMap` 冒頭の `utf8ByteLength(rawText) > maxBytes` 二重確認で確実に捕捉して本文を即時解放する。
- **結論が覆る条件（感度）**：Obsidian が将来ストリーミング上限付き読込 API（例：`readUpToBytes`）を公開した場合は `stat` と `read` を単一操作へ統合できる。

---

### ADR-03 — 深層リストにおける部分木ハッシュ（`ownRangeHash`）計算量の削減方式
- **Decision / Authority**: `[Decision]` **Option B を採用** ／ Authority: **`Autonomous`**（`ownRangeHash` の公開値と永続化下書き互換を 100% 維持）
- **関連要件 / 制約**: `NFR-02`, `INV-02`, `CON-01`, `F-02`, `F-06`, `F-08`

| 比較項目 | Option A：パース時全ノード即時 FNV-1a（`hashTextRange` によるスライス排除のみ） | Option B（推奨）：ゼロコピー `hashTextRange`＋`ownRangeHash` 遅延メモ化＋ボトムアップ範囲確定＋逆順祖先先行照合・バケット遅延評価 | Option C：行境界 64-bit 二重素数多項式ローリングハッシュ（Prefix Rolling Hash）による全ノード即時 $O(1)$ 区間計算 |
|---|---|---|---|
| **構造・責務・状態所有権** | `treeBuilder` が全ノード生成時にオフセット範囲を毎回ループ走査 | `treeBuilder` は `lfText` とオフセット範囲を束縛したメモ化 getter 付き `TopicNode` を返し、`subtreeRange` を逆順 1 パスで確定。`DraftStore`・`createHistoryAnchor`・`resolveHistoryAnchor` は逆順祖先パス先行照合、`viewStateRemap` はバケット単位遅延索引化 | `hash.ts` に新アルゴリズムを導入し、`treeBuilder` が行境界累積ハッシュ配列から全ノードを $O(\log B)$ で即時算出 |
| **Hard Constraints Gate** | **`FAIL`**（`NFR-02` 未達：深さ 800 × 1.4 MB の文字走査約 $1.12 \times 10^9$ 回が残る） | **`PASS`**（`NFR-02`, `INV-02`, `CON-01` すべて適合） | **`FAIL`（現行 `INV-02` 下）**（既承認 `NFR-01` の「従来実装と 100% 一致」契約および既存 `data.json` の `DraftEntry.targetOwnRangeHash` 値と非互換。採用には `GATE` 承認が必要） |
| **既存への影響** | 約 1.5〜1.9 秒の CPU 停止が残る | 全ノードの `ownRangeHash` 値が従来と 1 ビットも違わず一致。既存下書き・全単体テスト完全互換 | アップデート前から残っていた未確定下書きが、外部編集ノート上で自動紐付けから手動「ここへ復元」バナーへ降格する |
| **利点・欠点・リスク** | 利点：クロージャ保持なし。<br>欠点：二乗走査が解決しない。 | 利点：互換性リスクゼロで閲覧・履歴記録・履歴 Back 復帰・同一親編集・異名枝移動の計算量を $O(B + N)$ に削減。<br>欠点：①正常表示中 `MindMapDocument` が `lfText`（$\le 2\text{ MiB}$）を参照保持する（`ADR-02` により `blocked` 遷移時は React 側含め即時解放）。②全階層同名深層ネストでの Cross-Parent 編集のみ $\Theta(D \cdot B)$ が残る（`GAP-03`）。 | 利点：いかなる編集・全件列挙パターンでも厳密 $O(B + N)$ で完結し `lfText` 保持も不要。<br>欠点：ハッシュ値変更に伴う永続データ・契約変更が発生し、Revert 時の可逆性が低い。 |
| **コスト・運用負荷 / 可逆性** | 低 / 即時 Revert 可 | 中（約 130 行）/ 即時 Revert 可 | 中＋契約改定手続き / Revert 時下書き不一致あり |
| **採用適性・不適条件** | 不適 | 永続化データ互換と即時切り戻し性を保ったまま閲覧・履歴・通常編集の遅延を解消したい本件に最適 | ハッシュ値互換を破ってでも全件強制列挙を $O(B+N)$ にしたいメジャー更新向き |

- **推奨案への最強の反論**：「`MindMapDocument` が `lfText`（最大 2 MiB）をクロージャ保持すると、`ok → blocked` 遷移時にメモリが残らないか？」
  - **反論への検証応答**：`ADR-02`（`DES-03`）にて、`blocked` 遷移時に `MindMapView.lastRenderedSnapshot` だけでなく `MindMapApp`（`App.tsx`）の `selectionState.doc`・`prevDocStateRef`・`lastRemapIndexRef` も同時に `null` 化する設計を組み込んだため、`blocked` 状態で `lfText` が保持され続けることはない。正常表示中は従来から `lastRenderedSnapshot.rawText` 等が同等の文字列を保持しており上限 2 MiB 以内で有界である。
- **結論が覆る条件（感度）**：全階層同名深層ネストでの Cross-Parent 編集時の CPU スパイク（`GAP-03`）も無条件排除する要件へ引き上げる場合、Human Gate 承認のもと **Option C** へ切り替える。

### ADR 間の全体統合整合性
- **`ADR-01` × `ADR-02`**：`ADR-02` が `> 2 MiB` 入力を入口で遮断（事後 `utf8ByteLength` 二重ガード込み）するため、`ADR-01` の `Int32Array` 後方ジャンプ表も常に $L \le 2\text{ MiB}$ で有界（理論上限は配列本体で約 80 MiB、`DES-01` 参照）に収まる。
- **`ADR-02` × `ADR-03`**：`ADR-02` が Host 層と React 層（`App.tsx`）の双方で `blocked` / 読込例外時に旧 `MindMapDocument` 参照を切断するため、`ADR-03` の getter クロージャが不要な本文をピン留めすることはない。
- **`ADR-01` × `ADR-03`**：ブロック走査・タイトル抽出・インライン解析（`ADR-01`）とボトムアップ範囲確定・遅延ハッシュ（`ADR-03`）が直列に結合し、`parseMarkdownToMap` 全体が厳密に $O(B + N)$ となる。

---

## 5. Proposed Design

### 5.1 As-Is / To-Be アーキテクチャ差分

```mermaid
flowchart TD
  subgraph HostUI["Obsidian Host & UI Layer (src/obsidian/, src/ui/, src/main.ts)"]
    MV["MindMapView.reloadFromFile / applyOutcomeToView"]
    HA["ObsidianHostAdapter.readFile / processFile"]
    VG["viewGuard (RenderedFileSnapshot / BlockedFileSnapshot)"]
    APP["MindMapApp (App.tsx)\nblocked 時 doc state/ref 即時解放"]
  end

  subgraph Core["Core Layer (src/core/)"]
    BS["blockScanner.scanBlocks\n(TABLE_SEP_RE 隣接空白曖昧性除去)"]
    TB["treeBuilder.buildMindMapDocument\n(ボトムアップ subtreeRange + Lazy ownRangeHash)"]
    TR["titleRange.parseTitleParts\n(後方文字走査 O(L) + 単一パス tokenize)"]
    IM["inlineMarkdown (InlineScanIndex)\n(後方ジャンプ表 + URL後方走査)"]
    HS["hash.hashTextRange\n(ゼロスライス FNV-1a)"]
  end

  subgraph ViewSync["View & Sync Layer (src/core/view/, src/sync/)"]
    IE["imageEmbeds.extractImageEmbeds\n(InlineScanIndex 共有 O(L))"]
    TP["topicResolver\n(stripInlineFormatting O(L) + matchesAncestorTitlePath)"]
    VR["viewStateRemap\n(バケット単位遅延 Hash 索引)"]
    DS["DraftStore & FileCoordinator\n(逆順祖先先行照合 / HostFileTooLargeError)"]
  end

  MV -->|"1. 常時 adapter.stat 実サイズ確認 (>maxBytes+3)\n超過時は vault.read 0回 & snapshot=null"| TB
  MV -->|"blocked 通知"| APP
  MV -->|"status==='ok' のみ保持"| VG
  HA -->|"HostFileTooLargeError"| DS
  TB --> BS
  TB --> TR --> IM
  TB -.->|"初回参照時のみ評価"| HS
  IE --> IM
  VR -.->|"対象 key/title バケットのみ"| TB
  DS -.->|"matchesAncestorTitlePath 一致時のみ"| TB
  TP --> IM
  TP -.->|"create/resolveHistoryAnchor 先行照合"| TB
```

### 5.2 Component Design（`DES-xx`）

#### `DES-01`：後方走査ジャンプ表 `InlineScanIndex`・タイトル後方走査・表区切り線形化による厳密 $O(L)$ 化
- **関連 ID**：`REQ-01`, `NFR-01`, `CON-01`, `ADR-01`
- **対象ファイル**：`src/core/parser/inlineMarkdown.ts`, `src/core/parser/titleRange.ts`, `src/core/parser/blockScanner.ts`, `src/core/view/imageEmbeds.ts`
- **Design Drift 記録（`D1`、2026-12-01、`task/security-parser`）**：初版は ② を「遷移森上のポテンシャル非再帰オイラーツアー」、③・④ を単調カーソル群で設計していた。実装では同じ遷移関数を **文字列末尾から 1 回走査して各位置の到達先を `Int32Array` に記録する後方ジャンプ表（経路圧縮 DP）** に縮約した。公開関数のシグネチャ・出力・最悪時間計算量 $O(L)$ は不変で、外部契約に影響しないため人間の再承認は不要（`D1`）。等価性は固定シードの旧実装比較（Codex 1 万件、Antigravity 追加 15 万件・強調 5 万件、不一致 0 件）と永続回帰テスト（`TEST-01`〜`TEST-03`）で確認した。
- **責務・入出力・状態所有権**：
  - `InlineScanIndex` は 1 回のトークナイズ／画像抽出／見出し正規化の呼び出し内だけで生存する（モジュール外へ保持しない）。各表は該当構文が初めて問い合わせられたときにだけ遅延構築し、同一入力内の後続候補で再利用する。
  - **① コードスパン表 `ticks`（`codeEnd(start)`）**：末尾から各バッククォート連続ランを走査し、ラン内の各開始位置 $b$ について「実効長 `end - b` と同じ長さを持つ、右側で最初のランの終端」を `Map<長さ, 終端>` から引いて `ticks[b]` に記録する（未閉鎖時はラン終端の負値）。`\` 直後のラン途中開始でも実効長が正しく決まり、全位置で旧 `findCodeSpanEnd` と同一結果を $O(1)$ で返す。
  - **② ラベル／丸括弧の平衡ジャンプ表 `balancedStops`（`labels` / `destinations`）**：末尾から $i = L-1 \dots 0$ の 1 パスで `stops[i]` =「位置 $i$ から旧ループを進めたとき最初に止まる位置」を記録する。閉じ記号（ラベルは `]`、destination は `)` と空白・改行）は自位置、開き記号は `stops[i+1]` が対応する閉じ記号ならその次の `stops` へ（対応しなければ `L`＝不成立）、`\` は `stops[i+2]`、ラベル内の `` ` `` は ① のコードスパン終端の `stops` へジャンプする。各位置の値は先行トークンの終端位置に依存しないため、リンクタイトル・Wiki 別名・Bare URL 内の単発 `` ` `` や末尾 `\` による位相ズレは起きない（R2 `P0-1` の反例を回帰テスト化済み）。
  - **③ Destination・Optional Title**：`link(start)` は `labels[open+1]` で閉じ `]` を $O(1)$ で得て、直後が `(` のときだけ続行する。空白スキップ・`<...>` の `>`・クォート終端は、種類ごとの「次の停止位置」表 `nextStop(kind)`（`spaces` / `nonblank` / `>` / `"` / `'`、エスケープ考慮）で $O(1)$ 参照し、bare destination は ② の `destinations` 表を使う。閉じ `)` が確定するまで部分文字列を生成しない。
  - **④ Wiki リンク `[[...]]` / Wiki 埋め込み `![[...]]`**：`nextStop('wiki')`（最初の `[` / `]` / `\n`）と `nextStop('embed')`（最初の `]]` 開始位置または `\n`）で終端を $O(1)$ 参照し、`end > start && text.startsWith(']]', end)` のときのみ成立させる。`'![[]]...'` のような空ターゲットは旧 `indexOf(']]', i + 3)` と同じく不成立とする。
  - **メモリ上限（理論値）**：1 つの索引が保持し得る `Int32Array` は `ticks`・`labels`・`destinations` と `nextStop` 用 7 種の **最大 10 本**（各 $L$ または $L+1$ 要素、4 バイト）。入力が上限 $L = 2{,}097{,}152$ UTF-16 コード単位の場合、**配列本体だけで理論上約 80 MiB**。これは全構文が 1 つの文字列に混在した場合の上界であり、実測したピーク使用量ではない（実機ヒープは `GAP-01` で確認する）。通常の見出し（$L \approx 100$）では数 KB 以下。
  - **⑤ Bare URL 末尾句読点除去の線形化（`inlineMarkdown.ts:292`）**：
    - 正規表現 `replace(/[.,;:!?]+$/, '')` を廃止し、`urlEnd = end` から左へ `urlEnd > i && isTrailingUrlPunct(text[urlEnd - 1])` の間デクリメントする単純ループへ置換する（厳密 $O(L)$）。
  - **⑥ `titleRange.ts` の後方文字走査化と単一パストークナイズ**：
    - `CLOSING_ATX_HASHES_RE` と `BLOCK_ID_SUFFIX_RE` を廃止し、`contentEnd` から左へ走査する決定論的関数へ置換する（末尾 `[ \t]*` → `#` 連続ラン → 直前 `[ \t]+` を左端まで全て消費して `contentEnd = wsStart`、および末尾 `[ \t]*` → `[a-zA-Z0-9-]+` → `'^'` → 直前 `[ \t]+` を左端まで全て消費して `preservedBlockId = lineText.slice(caretPos, idEnd), contentEnd = wsStart`。正規表現の左端開始位置 `match.index` と 100% 一致し厳密 $O(L)$）。
    - `parseTitleParts` は `tokenizeInlineMarkdown(titleRaw)` を **1 回のみ** 呼び、`links` と `displayTitle` を同時に生成する。
  - **⑦ `blockScanner.ts` の `TABLE_SEP_RE` 隣接空白バックトラック除去**：
    - `TABLE_SEP_RE`（L73）を `/^[ \t]*(?:\|[ \t]*)?:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+(?:\|[ \t]*)?$/` に変更し、先頭・末尾の `\|` 省略時に 2 つの `[ \t]*` が隣接して空白列を二乗分割するバックトラックを排除する（受理文字列集合は現行と 100% 同一）。

#### `DES-02`：見出しサブパス強調除去（`stripInlineFormatting`）の厳密 $O(L)$ 化
- **関連 ID**：`REQ-01`, `NFR-01`, `CON-01`, `ADR-01`, `F-04`
- **対象ファイル**：`src/core/view/topicResolver.ts`
- **責務・入出力**：
  - `stripInlineFormatting` 冒頭のコードスパン退避ループで `DES-01` の $O(L)$ コードスパン索引を使用する。
  - `stripNonCodeFormatting(chunk)` のうち二乗バックトラックを起こしていた `**`/`~~` パスと `__` パスを、以下の 4 境界条件を満たす **右→左閉じ候補索引（`Int32Array(n)`）による厳密 $O(L)$ パス** に置換する（単一 `*` / `_` の既存正規表現も線形性を保ったまま `[^*\n\r\u2028\u2029]*` / `[^_\n\r\u2028\u2029]*` とし、全強調記号で行終端跨ぎを抑止する）：
    1. **行終端非跨ぎ**：右→左走査の各位置 `k = n - 1 .. 0` において、`chunk[k]` が行終端文字（`\n`, `\r`, `\u2028`, `\u2029`）であれば直近閉じ候補インデックスを `-1` にリセットしてから `nextClose*[k] = currentCandidate` を記録する（正規表現の `.` と完全一致）。
    2. **明示長境界ガードと最短一致**：`**` / `~~` の閉じ候補登録条件を `j > 0 && j + 1 < n && !/\s/.test(chunk[j - 1]!)`、開き条件を `i + 4 <= n && !/\s/.test(chunk[i + 2]!)` とし、`j = nextCloseStar[i + 3]`（`i + 3 <= n` の範囲内で定義済み）を参照する。これにより `"**a** and **b**"` 等の 1 文字強調連続ケースも外側の greedy `?` バグなく `"a and b"` へ正しく最短一致変換される（非貪欲正規表現 `(?:.*?[^\s])??` と 100% 等価）。
    3. **UTF-16 サロゲートペア対応のコードポイント単語境界判定**：`__` の開き前境界（`i > 0`）は上位＋下位サロゲートペアを考慮して直前 1 コードポイントを抽出し `/^[\p{L}\p{N}]$/u` が `false` であることを確認する。閉じ後境界（`j + 2 < n`）も `chunk.codePointAt(j + 2)` から直後 1 コードポイントを抽出し `/^[\p{L}\p{N}]$/u` が `false`（かつ `!/[\s_]/.test(chunk[j - 1]!)`）であることを確認する。これにより `"𠮷__bar__𠮷"` や `"𝐀__bar__𝟙"` 等のサロゲートペア単語内 `__` が破壊されない。
    4. **不動点ループの上限設定**：`while (stripped !== masked && pass < MAX_FORMATTING_PASSES)` に `MAX_FORMATTING_PASSES = 8` を設定し、多重記号ネスト入力に対しても最悪計算量を $8 \times O(L) = O(L)$ に保証する。

#### `DES-03`：常時 `adapter.stat` 事前実サイズ遮断・事後 TOCTOU 二重確認・Host / React 両層の `blocked` 時即時解放
- **関連 ID**：`REQ-02`, `REQ-03`, `CON-01`, `ADR-02`
- **対象ファイル**：`src/obsidian/viewGuard.ts`, `src/obsidian/MindMapView.ts`, `src/obsidian/ObsidianHostAdapter.ts`, `src/sync/ports.ts`, `src/sync/FileCoordinator.ts`, `src/ui/App.tsx`, `src/main.ts`
- **責務・入出力・状態所有権**：
  - **① 常時 `vault.adapter.stat` 事前実サイズ確認ヘルパー（`PRE_READ_UTF8_BOM_SLACK_BYTES = 3`）**：
    - `TFile.stat.size` の古いキャッシュで短絡通過せず、読込・書込前に毎回 `await vault.adapter.stat(path)` を実行して実ディスクサイズを照会する。
    - `stat !== null && stat.type === 'file'` の場合：`stat.size > maxBytes + 3` であれば（キャッシュ `file.stat.size` が上限以下でも）`{ status: 'oversized', actualBytes: stat.size }` を返し、`stat.size <= maxBytes + 3` であれば（キャッシュが上限超過でも）`{ status: 'within-limit' }` を返す。
    - `adapter.stat` が例外または `null` / 非ファイルを返した場合（フェイルクローズ）：`file?.stat.size !== undefined && file.stat.size > maxBytes + 3` なら `{ status: 'oversized', actualBytes: file.stat.size }`、それ以外は `{ status: 'stat-error', error }` を返し、実サイズ未確認のまま `vault.read` / `vault.process` を呼ばない。
  - **② `MindMapView` の状態管理・再マウント整合・読込例外安全性（PR #22 `73cc823` 互換）**：
    - `lastBlockedSnapshot: BlockedFileSnapshot | null`（`{ path, basename, reason }` — 本文は一切含まない）を追加する。
    - `shouldSkipBlockedRender` は **`this.reactRoot !== null && this.parseResult?.status === 'blocked'`** を必須条件とし、`onUnloadFile`・`onClose`・`S1: LoadedOk` 遷移時・読込例外時に必ず無条件で `this.lastBlockedSnapshot = null` にクリアする（アンロード後の同一 blocked ファイル再オープンで白紙にならないことを保証）。なお、PR #22（`73cc823` / `f990efd`）で導入された `fileStateChanges`・`override async setState`・`onUnloadFile` 先頭の `if (this.fileStateChanges === 0) this.plugin.trackHistoryView(this, null)` はそのまま無変更で保持し、ノート切替中の移動先 Undo/Redo 履歴保護とスナップショット無条件解放を両立させる。
    - `reloadFromFile(file, options?: { suppressReadError?: boolean })`：
      - 事前判定が `'oversized'` の時：`vault.read` を呼ばず（**0 回**）、`this.parseResult = blocked('file-too-large')`、**`this.lastRenderedSnapshot = null`**、`this.lastCommandFocus = null` とし、再描画スキップ条件に該当しなければ `this.renderApp()` を呼ぶ。
      - 事前判定が `'stat-error'` の時、または `'within-limit'` 後の `vault.read(file)` が例外を送出した時（非 stale 時）：`vault.read` 未実行（または失敗）のまま旧本文残留を防ぐため `this.parseResult = null`・**`this.lastRenderedSnapshot = null`**・`this.lastBlockedSnapshot = null`・`this.lastCommandFocus = null`・`this.unmountReact()` で `S0: Empty` へクリーンアップし、`options?.suppressReadError === true` では `new Notice(this.plugin.messages.edit.ioError)` を出して Unhandled Promise Rejection を防止、通常呼び出し（`onLoadFile` 経由）では例外を再送出して既存の `openMapFailed` 通知フローへ委ねる。
      - `vault.read` 成功後の事後二重確認（TOCTOU 保護含む）：`parseMarkdownToMap` が `status: 'blocked'`（`stat` 直後の肥大化による `utf8ByteLength > maxBytes`、3B BOM なし境界、`too-many-topics`、`unclosed-frontmatter`）を返した時は **`this.lastRenderedSnapshot = null`**・`this.lastCommandFocus = null` とし、`status: 'ok'` の時のみ `lastBlockedSnapshot = null` かつ `lastRenderedSnapshot = { path, basename, rawText }` を保持する。
    - `applyOutcomeToView`：`outcome.rejectCode === 'stale-target' || outcome.rejectCode === 'blocked-document'` の双方で `void this.reloadFromFile(file, { suppressReadError: true })` を呼び、外部肥大化直後のコマンド拒否時にも即座に `S2: BlockedClean` へ遷移させる。
  - **③ `MindMapApp`（`src/ui/App.tsx`）での旧 `MindMapDocument` 即時解放**：
    - `doc === null`（`parseResult.status === 'blocked'`）となった際の `useEffect` にて、`docRef.current = null`・`prevDocStateRef.current = null`・`lastRemapIndexRef.current = null`・`setEditingSession(null)`・`setPopoverOpen(false)`・`setSelectionState` の `doc: null, nodeId: null` リセットを実行し、同一ファイルの `ok → blocked` 遷移でもマウント維持された React ツリー内に旧 `MindMapDocument`（および `lfText` クロージャ）が一切残らないようにする。
  - **④ `ObsidianHostAdapter` / `FileCoordinator` の書込・読込前常時サイズガード**：
    - `src/sync/ports.ts` に `export class HostFileTooLargeError extends Error` を定義し、`ObsidianHostAdapter.readFile` / `processFile` は毎回 `vault.adapter.stat(path)` を先行実行する。`'oversized'` 時は `vault.read` / `vault.process` を **0 回** で `HostFileTooLargeError` を送出し、`'stat-error'` 時は通常の I/O Error を送出する。`FileCoordinator.executeSerialized` / `executeHistoryStep` は `HostFileTooLargeError` を捕捉して `{ accepted: false, rejectCode: 'blocked-document', reason: err.message }` へ変換する（万一 `stat` 直後の TOCTOU で `vault.process` コールバックに入った場合も、コールバック先頭の `parseMarkdownToMap` が `blocked` を返し `PatchAbortError('blocked-document')` でディスク無書込中断される）。

#### `DES-04`：ゼロコピー `hashTextRange`・遅延メモ化 `ownRangeHash`・逆順祖先先行照合・バケット遅延評価
- **関連 ID**：`NFR-02`, `INV-01`, `INV-02`, `CON-01`, `ADR-03`
- **対象ファイル**：`src/core/hash.ts`, `src/core/parser/treeBuilder.ts`, `src/sync/DraftStore.ts`, `src/core/view/topicResolver.ts`, `src/core/view/viewStateRemap.ts`
- **責務・入出力・状態所有権**：
  - **① `hashTextRange(text: string, start: number, end: number): string`（`src/core/hash.ts`）**：
    - 部分文字列 `slice` を作らず `text.charCodeAt(start + i)` で既存 `hashText` と 100% 同一の 64-bit ダイジェストを返す。
  - **② ボトムアップ `subtreeRange` 確定と列挙可能なメモ化 getter（`src/core/parser/treeBuilder.ts`）**：
    - 行走査中は直接所有行のみを $O(1)$ 記録し、全行分類後に `nodesMap` 挿入逆順（厳密な逆トポロジカル順序）の 1 パスで親へ `Math.max` 伝播して `subtreeRange` を $O(N)$ 確定する。
    - `TopicNode.ownRangeHash` は `enumerable: true` のメモ化 getter とし、初回参照時のみ `hashTextRange(lfText, ownStartOffset, ownEndOffset)` を計算してキャッシュする。
  - **③ ゼロアロケーション逆順祖先照合 `matchesAncestorTitlePath` と全 4 箇所の短絡評価順序統一**：
    - `topicResolver.ts` にエクスポート関数 `matchesAncestorTitlePath(doc: MindMapDocument, node: TopicNode, expectedAncestorPath: readonly string[]): boolean` を実装する。これは一時配列を生成せず、`node.parentId` から根へ向かって `expectedAncestorPath` を末尾から逆順照合し、途中でタイトル不一致・循環・または深さ不一致（親が余る／足りない）が判明した瞬間に $O(1)$〜$O(\text{一致深さ})$ で `false` を返す。
    - 以下の **全 4 箇所** で、必ず `matchesAncestorTitlePath` 一致を確認した **後** にのみ `ownRangeHash` を評価する：
      1. `DraftStore.ts`: `hasIdenticalStructuralSibling`
      2. `DraftStore.ts`: `resolveDraftTarget`（`pathMatches` 絞り込みにも利用）
      3. `topicResolver.ts`: `createHistoryAnchor`
      4. `topicResolver.ts`: **`resolveHistoryAnchor`**（`node.titleRaw === anchor.titleRaw && node.preservedBlockId === null && matchesAncestorTitlePath(doc, node, anchor.ancestorPath) && node.ownRangeHash === anchor.ownRangeHash` の順で評価）
  - **④ バケット単位遅延ハッシュ索引（`src/core/view/viewStateRemap.ts`）**：
    - `indexDocument(doc)` は初期パスで `keyById`・`groups`（`key` 別）・`byTitle`（`titleRaw` 別）・`ordinalById`・`byBlockId` のみを $O(N)$ 構築し、`ownRangeHash` には触れない。`getKeyHashMatches` / `getTitleHashMatches` が照会された対象バケットのみオンデマンドでハッシュ索引を構築・メモ化する。

---

### 5.3 Behavioral Design & Decision Tables（`RULE-xx`）

#### `RULE-01`：インライン・タイトル・表区切り構文の線形走査規則
| Case | 対象・入力パターン | 索引 / 走査判定 | 不成立時 `slice` | 結果・進行先 | 累積計算量 |
|---|---|---|---|---|---|
| R1-1 | コードスパン `` ` ``（`` \` `` 直後のラン途中開始含む） | `findCodeSpanEndWithIndex` 二分探索 | 0 回 | 閉鎖時は `end` へ、未閉鎖時は `r.end` へ進行 | $O(L)$ |
| R1-2 | `[[`（直前非 `!`） | `nextWikiStop` 単調カーソルで最初の `[\n\[\]]` 検査 | 0 回 | `]]` かつ非空なら `closeIdx + 2`、不成立は `i + 1` | $O(L)$ |
| R1-3 | `![[`（`'![[]]pic.png]]'` 等の空ターゲット境界含む） | `nextDoubleClose`（`>= i + 3` 最小 `]]`）と `nextNewline` を比較 | 0 回 | `nextDoubleClose > i + 3 && < nextNewline` のみ成立（`=== i + 3` は不成立で `i + 1`） | $O(L)$ |
| R1-4 | `[` / `![` ラベル走査（先行トークン内に単発 `` ` `` / `\` がある場合含む） | 後方ジャンプ表 `labels[open + 1]` を $O(1)$ 参照 | 0 回 | 対応 `]` 不在または直後非 `(` なら即 `i + 1` | $O(L)$ |
| R1-5 | `[...] (` 後の `<...>` または bare dest（`' ' \| '\t' \| '\n' \| '\r'` 境界）＋ optional title | `ltCursor` / チャンク丸括弧メモ / メモ化 `resolveAfterDest` で閉じ `)` を先に確定 | 0 回 | 閉じ `)` 確定時のみ `slice` 生成して `endIdx` へ、不成立は `i + 1` | $O(L)$ |
| R1-6 | Bare URL 末尾句読点・見出し閉じ `#`・末尾ブロック ID `^id`・表区切り行 | 末尾からの決定論的後方文字走査 / 非曖昧 `TABLE_SEP_RE` | 0 回 | 正規表現バックトラック 0 回で範囲確定 | $O(L)$ |

#### `RULE-02`：常時 `adapter.stat` 事前判定・事後 TOCTOU 判定とスナップショット解放デシジョンテーブル
| Case | キャッシュ `file.stat.size` | `adapter.stat` 実サイズ | `vault.read` / `process` 実行 | 解析 / 読込結果 | 最終状態 | `lastRenderedSnapshot` & `App.tsx` 旧 `doc` | 再描画・通知動作 |
|---|---|---|---|---|---|---|---|
| R2-1 | 任意（古い超過値含む） | `<= maxBytes + 3` | **実行する** | `status: 'ok'` | `S1: LoadedOk` | `lastRenderedSnapshot` 保存、`App` 新 `doc` 保持、`lastBlockedSnapshot = null` | `shouldSkipReloadRender` 非該当時に `renderApp()` |
| R2-2 | 任意 | `<= maxBytes + 3` | **実行する** | `status: 'blocked'`（`stat` 後の TOCTOU 肥大化 / 3B BOM なし境界 / 5,000 超 / frontmatter 未閉鎖） | `S2: BlockedClean` | **双方とも `null`（即時解放）** | `reactRoot !== null` かつ同一 blocked 状態ならスキップ、変化時は `renderApp()` |
| R2-3 | **`<= maxBytes + 3`（古い小さい値）** または `> maxBytes + 3` | **`> maxBytes + 3`** | **実行しない（0 回）** | （呼出なし） | `S2: BlockedClean` (`file-too-large`) | **双方とも `null`（保持 0B）** | 同上（Host 書込時は `HostFileTooLargeError` → `'blocked-document'`） |
| R2-4 | `> maxBytes + 3` | 例外 / `null` / 非ファイル | **実行しない（0 回）** | （呼出なし） | `S2: BlockedClean` (`file-too-large`) | **双方とも `null`（保持 0B）** | 同上 |
| R2-5 | `<= maxBytes + 3` | 例外 / `null` / 非ファイル、または `vault.read` 例外 | `stat` 失敗時は **0 回**、`read` 失敗時は中断 | I/O Error（非 stale） | `S0: Empty` | **双方とも `null`・`unmountReact()`** | `suppressReadError` 時は `Notice(ioError)`、初期ロード時は再送出 |
| R2-6 | 任意 | 非同期待機中に別ファイル遷移または後続 `reloadFromFile` 発火 | 待機完了時点で破棄 | Stale | **変更しない** | **変更しない** | `isStaleAsyncViewUpdate === true` で無操作帰還 |

#### `RULE-03`：`ownRangeHash` 評価タイミング規則
- **初期パース時（`buildMindMapDocument`）**：ノードの `ownRangeHash` 計算回数 **0 回**。
- **編集開始・履歴記録・履歴 Back 復帰・下書き解決時**：対象ノード 1 件 ＋ `titleRaw` かつ `matchesAncestorTitlePath` が一致する同一親パス兄弟のみ評価（兄弟間の `subtreeRange` は互いに素なため合計走査長 $\le B$）。
- **文書間リマップ時（`createDocumentRemapIndex`）**：一意キーの折りたたみ引き継ぎは **0 回**、選択リマップ・同名兄弟バケットは該当 `key` バケットのみ評価（合計 $\le B$）、`afterBucket` が空のときのみ該当 `titleRaw` バケットを評価。

---

### 5.4 State Model & Invariants（`MindMapView` & `MindMapApp` 本文保持ライフサイクル）

- **状態定義**：
  - `S0: Empty`（初期 / `onUnloadFile` / `onClose` / 読込例外クリーンアップ後：`reactRoot === null`, `parseResult === null`, `lastRenderedSnapshot === null`, `lastBlockedSnapshot === null`）
  - `S1: LoadedOk`（正常表示中：`reactRoot !== null`, `parseResult.status === 'ok'`, `lastRenderedSnapshot !== null`［`<= 2 MiB`］, `lastBlockedSnapshot === null`）
  - `S2: BlockedClean`（安全停止表示中：`reactRoot !== null`, `parseResult.status === 'blocked'`, **`lastRenderedSnapshot === null`**, **`App.tsx` 内旧 `doc` state/ref === `null`**, `lastBlockedSnapshot !== null`）

| 現在状態 | Event | Guard | 次状態 | Action |
|---|---|---|---|---|
| `S0` / `S1` / `S2` | `reloadFromFile` | `adapter.stat` 超過 かつ 非 stale | `S2: BlockedClean` | `vault.read` 不実行、`lastRenderedSnapshot = null`、`renderApp()` で `App.tsx` 旧 `doc` も `null` 化（既に `S2` で `reactRoot !== null` かつ同一 blocked ならスキップ） |
| `S0` / `S1` / `S2` | `reloadFromFile` | `vault.read` 後 `blocked` かつ 非 stale | `S2: BlockedClean` | `lastRenderedSnapshot = null`、`renderApp()` で `App.tsx` 旧 `doc` も `null` 化 |
| `S0` / `S2` | `reloadFromFile` | `vault.read` 後 `ok` かつ 非 stale | `S1: LoadedOk` | `lastBlockedSnapshot = null`、`lastRenderedSnapshot` 更新、`renderApp()` |
| `S1` | `reloadFromFile` | `shouldSkipReloadRender === true` かつ 非 stale | `S1: LoadedOk` | 再パース・再描画スキップ |
| `S1` | `applyOutcomeToView` | `accepted && nextDocument` | `S1: LoadedOk` | `lastBlockedSnapshot = null`、`lastRenderedSnapshot` 更新、`renderApp()` |
| `S1` | `applyOutcomeToView` | `rejectCode === 'stale-target' \|\| 'blocked-document'` | （非同期再読込起動） | Notice 表示後 `void reloadFromFile(file, { suppressReadError: true })` で最新状態（`S1` または `S2`）へ同期 |
| `S0` / `S1` / `S2` | `reloadFromFile` | `vault.read` 例外 かつ 非 stale | `S0: Empty` | 全スナップショット `null` 化、`unmountReact()`、モードに応じ Notice または再送出 |
| 任意 | `onUnloadFile` / `onClose` | なし | `S0: Empty` | `loadSequence += 1`、全スナップショット（`lastBlockedSnapshot` 含む）`null` 化、`unmountReact()` |

---

### 5.5 API / Interface Design
- **外部公開 HTTP Endpoint / 認証認可 / ネットワーク Timeout**：**該当なし**（ローカル完結プラグインのため）。
- **内部モジュール I/F 変更**：
  1. `src/core/hash.ts`：`export function hashTextRange(text: string, start: number, end: number): string` を追加。
  2. `src/core/parser/inlineMarkdown.ts`：遅延構築の索引クラス `InlineScanIndex`（`codeEnd(start)`, `wikiEnd(start, embed)`, `link(start)`）をエクスポートし、`imageEmbeds.ts`・`topicResolver.ts` が同一入力内で共有する。既存 `findCodeSpanEnd` / `parseMarkdownLinkOrImageAt` / `tokenizeInlineMarkdown` のシグネチャと戻り値は完全維持する（`D1`：初版の個別関数群 `createInlineScanIndex` 等から変更）。
  3. `src/core/view/topicResolver.ts`：`export function matchesAncestorTitlePath(doc: MindMapDocument, node: TopicNode, expectedAncestorPath: readonly string[]): boolean` を追加。
  4. `src/obsidian/viewGuard.ts`：`BlockedFileSnapshot`、`shouldSkipBlockedRender(hasMountedRoot: boolean, currentStatus: 'ok' | 'blocked' | null, lastBlocked: BlockedFileSnapshot | null, path: string, basename: string, reason: BlockedReason): boolean`、`PRE_READ_UTF8_BOM_SLACK_BYTES = 3` を追加。
  5. `src/sync/ports.ts` / `src/obsidian/ObsidianHostAdapter.ts` / `src/sync/FileCoordinator.ts`：`HostFileTooLargeError` を追加し、`FileCoordinator` で `'blocked-document'` rejectCode へ変換する。

---

### 5.6 Data Model & Consistency
- **SSOT**：Vault 内の `.md` ファイル（変更なし）。`data.json` スキーマ・永続値への変更は **0 件**。
- **`TopicNode.ownRangeHash`**：`enumerable: true` のメモ化 getter として実装し、型・値・スプレッドコピーのすべてで既存の文字列フィールドと 100% 互換を維持する。

---

### 5.7 Failure Model & Recovery（`FAIL-xx`）

| ID | 障害・異常条件 | 検知方法 | 内外状態・副作用 | 復旧・フォールバック・最終状態（再試行安全性） | 関連設計 |
|---|---|---|---|---|---|
| `FAIL-01` | 毎回呼ぶ `vault.adapter.stat(path)` が例外または `null` / 非ファイルを返す | `try/catch` および `stat?.type !== 'file'` 判定 | ディスク書込なし、`vault.read` / `vault.process` **0 回** | `file.stat.size > maxBytes + 3` なら `S2: BlockedClean`（`'file-too-large'`）、それ以外は未確認読込を行わず I/O Error（`S0: Empty` クリーンアップ）へフェイルクローズする。次回再読込で冪等に再試行可能。 | `DES-03`, `RULE-02` |
| `FAIL-02` | `reloadFromFile` の非同期待機中にノート遷移・クローズ・後続再読込が発生、またはバックグラウンド `modify` 読込で `vault.read` が I/O 例外を投げる | `isStaleAsyncViewUpdate` および `reloadFromFile` 内 `try/catch` | Stale 時は破棄、非 stale 例外時は `S0: Empty` へ全参照解放 | Stale 時は現ビュー無変更。非 stale 読込例外時は旧本文を解放し、`suppressReadError` 経路では Unhandled Rejection を起こさずエラー Notice を表示する。 | `DES-03`, `RULE-02` |
| `FAIL-03` | マップ表示中に外部プロセスが対象 `.md` を 50 MiB へ肥大化させ、直後にユーザーが編集コマンドまたは Undo を実行した | `ObsidianHostAdapter` が `HostFileTooLargeError` を送出 | ディスク無書込、Undo スタック無変更 | `FileCoordinator` が `'blocked-document'` を返して入力内容を `DraftStore` へ保全し、`MindMapView.applyOutcomeToView` が即座に `reloadFromFile` を呼んで `S2: BlockedClean`（旧本文解放）へ遷移させる。 | `DES-03` |
| `FAIL-04` | 極端な多重ネスト強調記号（`****************a****************` 等）やサロゲートペア・行終端を含む文字列でサブパス照合が呼ばれる | `MAX_FORMATTING_PASSES = 8`・行終端リセット・コードポイント境界判定 | Markdown 本文無変更 | 単語内 `__` や行境界を壊さず高々 8 パス $O(L)$ 時間で安全に完了する。 | `DES-02` |
| `FAIL-05` | 孤立 UTF-16 サロゲートや空範囲を含む部分木で `hashTextRange` が呼ばれる | `start .. end` 添字境界チェック | 例外送出なし | 既存 `hashText(text.slice(start, end))` と 100% 同一ダイジェストを返す。 | `DES-04` |

---

### 5.8 Security & Privacy / Performance & Capacity / Observability
- **Security & Privacy**：CWE-1333（非効率な正規表現複雑性）および CWE-400（制御されないリソース消費）に該当する全 10 経路を線形時間・上限前遮断へ修正する。既存の URL スキーム制限・パストラバーサル遮断・`<img src>` 隔離描画・生 HTML 禁止を維持し、エラーメッセージにノート本文を含めない。
- **Performance & Capacity（前提と計算根拠）**：
  1. **後方走査ジャンプ表と線形スキャナ（`DES-01`, `DES-02`）**：上限 $L \le 2,097,152$ に対し、`InlineScanIndex` が保持し得る `Int32Array` は最大 10 本（各 $L$〜$L+1$ 要素）で、**配列本体だけで理論上約 80 MiB**（全構文が 1 文字列に混在した場合の上界。実測ピークではなく `GAP-01` で確認）。各表は該当構文が出現したときだけ構築され、呼び出し終了後に解放される。通常の見出し（$L \approx 100$）では数 KB 以下。演算回数は表ごとに 1 パス（定数本）で厳密に $O(L)$ となる。
  2. **最大リスト深さ $D_{\max}$ と部分木ハッシュ（`DES-04`）**：2 MiB 上限内の最大リスト深さは $\sum_{k=0}^{D-1}(k+2) \le 2,097,152 \implies D_{\max} = 2,046$。ボトムアップ範囲確定は $N \le 5,000$ ステップ、`matchesAncestorTitlePath` により異階層の同名ノードに対するハッシュ計算は 0 回、同一親配下の同名兄弟は区間が互いに素（$\sum |S_j| \le B$）であるため通常操作すべてで $O(B + N)$ に収まる。
- **Observability & Operations**：外部送信なし。`vitest` 内の実時間スケーリング検証（25 KB vs 100 KB 倍率および 500 KB 上限）と隔離 Obsidian 実機検証で継続監視する。

---

## 6. Impact, Risks & Rollout

### 影響範囲と後方互換性
| 影響対象 | 変更内容・互換性 | 回帰影響と保護策 |
|---|---|---|
| `src/core/parser/{blockScanner,inlineMarkdown,titleRange,treeBuilder}.ts`, `src/core/hash.ts` | 後方ジャンプ表・後方文字走査・`TABLE_SEP_RE` 修正・遅延 `ownRangeHash` | 公開関数型・`ParseResult`・`TopicNode` 完全互換。Differential Test（`TEST-02`）で網羅検証。 |
| `src/core/view/{imageEmbeds,topicResolver,viewStateRemap}.ts`, `src/sync/DraftStore.ts` | 画像抽出 $O(L)$・強調除去 $O(L)$・`matchesAncestorTitlePath`・バケット遅延索引 | 1 文字強調連続バグ解消を除き全出力一致。フェイルクローズ条件 100% 維持。 |
| `src/obsidian/{viewGuard,MindMapView,ObsidianHostAdapter}.ts`, `src/sync/{ports,FileCoordinator}.ts`, `src/ui/App.tsx`, `src/main.ts` | 常時 `adapter.stat`・事後 TOCTOU 二重確認・Host/React 両層の `blocked` 解放・読込例外保護・`HostFileTooLargeError` | 正常ノートの読込・編集・枝コピー・ナビゲーション履歴（Back ボタン）・PR #22 履歴保護に一切悪影響なし。 |
| 作業ツリー未コミット差分（14 ファイル） | `DomNodeLayer.tsx`, `treeLayout.ts`, `theme.ts`, `layout.test.ts`, `manifest.json` 等 | **変更対象ファイルの重複 0 件**。完全独立にステージング・検証可能。 |

### リスク一覧（`RISK-xx`）
| ID | リスク内容・発生条件 | 影響度 | 予防策（設計への組込） | 発生時対応・残余リスク |
|---|---|---|---|---|
| `RISK-01` | 後方ジャンプ表や後方文字走査の境界ミスにより、単発 `` ` `` 混在行や特殊空白行で従来と異なるトークン・範囲を返す | 高 | R2 で発見された先行単発 `` ` `` 反例・`![[]]pic.png]]`・サロゲートペア `__`・行終端をすべて `DES-01`/`DES-02` で解消し、ランダム文字列を含む旧実装比較 Differential Test（`TEST-02`, `TEST-03`）を必須化する | 該当コミットの即時 Revert 可能 |
| `RISK-02` | `TopicNode.ownRangeHash` の getter 化でスプレッド `{ ...node }` 時にプロパティが欠落する | 中 | `enumerable: true` で定義し、`TEST-10` で `{ ...node }.ownRangeHash` を明示検証する | 検知時即時修正 |
| `RISK-03` | `blocked` ファイルをアンロード後に再オープンした際、`shouldSkipBlockedRender` が誤発火して空 DOM（白紙）になる | 中 | `this.reactRoot !== null && this.parseResult?.status === 'blocked'` ガードと `onUnloadFile` での `lastBlockedSnapshot = null` リセットを `DES-03` に明記し `TEST-05` で検証する | 解消済み |
| `RISK-04` | 全階層同名深層ネストでの Cross-Parent 編集時に `byTitle` バケット走査が発生する | 低 | 閲覧・履歴往復・同一親編集では `DES-04` で解消済み。データ破壊なし | `GAP-03` として受容管理 |
| `RISK-05` | `tests/obsidian/obsidianStub.ts` に `TFile.stat`・`FileView`（`setState` 含む）・`Scope`・`Notice` 等の最小スタブが不足する | 低 | `TASK-03` スコープにスタブ拡張を含める | 実装時同時解消 |
| `RISK-06` | 手元の旧作業ブランチ（`5da7b2c`）上でそのまま `MindMapView.ts` を編集すると、`origin/main`（`73cc823` / PR #22）の `fileStateChanges` 履歴保護修正（18 行）と競合または先祖返りを起こす | 中 | 実装着手前に必ず `origin/main`（`73cc823` 以降）を起点とした新規ブランチまたは独立 `git worktree` を作成して作業する拘束条件を `tasks.md` に明記する | 解消済み |

### 段階展開・移行・リリース判定・切り戻し計画
- **Feature Flag / データ移行**：**不要**（永続化データ形式・Markdown 書式無変更のため）。
- **リリース（マージ）判定条件**：① `pnpm verify` 全通過、② `TEST-01`〜`TEST-13` 全通過、③ 隔離 Obsidian Desktop での `TEST-14` 実機確認完了。
- **切り戻し発動条件・手順**：回帰検出時はタスク単位のコミットを `git revert` して `pnpm build` するだけで即時復旧可能（不可逆操作 **0 件**）。

---

## 7. Human Gates & Review / Proof Gaps

### Human Gates（`GATE-xx`）
- **起票件数：0 件（該当なし）**
  - 根拠：全 ADR が承認済み PRD v0.5・`CLAUDE.md`・`docs/design.md`・`docs/nfr-hardening` `NFR-01` の既存契約内で完結し、公開 I/F 破壊や永続化データ変更を伴わないため（`topicResolver.ts` の `"**a** and **b**"` 1 文字強調誤結合の修正も明白な正規表現不具合修正の範囲内）。

### Proof Gaps（`GAP-xx`）
| ID | 未証明・残余事項 | 影響範囲 | 解消方法・条件 | 状態 |
|---|---|---|---|---|
| `GAP-01` | 隔離 Obsidian Desktop（Electron 実機）における 2 MiB 超ファイル拒否前後の実ヒープメモリ使用量と UI フレーム応答時間が、設計フェーズ（コード無変更制約）のため未実測 | `REQ-02`, `REQ-03`, `NFR-01`, `NFR-02` の実機最終確認 | 実装許可後に `TASK-05`（`TEST-14`）で `obsidian-vault-verify` を用いて実機確認する | Open（実装後検証待ち） |
| `GAP-02` | オンライン脆弱性 DB 照会（`pnpm audit`）が外部通信外のため未実施（`pnpm-lock.yaml` 上のランタイム依存 `react@19.3.1` / `react-dom@19.3.1` は確認済み） | リリース前のサプライチェーン確認 | ネットワーク許可環境または CI で `pnpm audit --prod` を実行する | Open（設計ブロッカー外） |
| `GAP-03` | `ADR-03` Option B において、全階層が同一タイトルで深くネストしたノートに対し Cross-Parent リマップを誘発する編集を行った極端ケースのみ $\Theta(D \cdot B)$ 走査が残る | 病的構造ノートの特定編集操作時の一時レイテンシのみ | 現状は受容（無条件排除が必要になった場合は Human Gate 承認のもと `ADR-03` Option C へ移行） | Open（受容済みトレードオフ） |

### Phase 7 — Design Verification（R1 / 独立コンテキスト R2 検証記録）
- **R1（自己批判的検証）**：角括弧単独案での `<...>` / bare dest 再走査、`` \` `` 直後のバッククォート、BOM 3B 差と外部縮小キャッシュ遅延、`DraftStore` / `createHistoryAnchor` 短絡評価逆転を検出し初稿へ反映。
- **R2 Round 1（独立コンテキスト `research` サブエージェント `195a7dfe-3f8a-4734-ba14-d7a755ed01ab` による盲点・反例検証）**：
  - 入力範囲：設計 3 文書および対象全ソースコードの直接照合・ランダム Differential 検証・Node 実測。
  - 初回判定：`Fail`（P0×2・P1×4・P2×2）→ **全 8 件を以下の通り設計 3 文書へ完全反映済み**：
    1. `[P0-1]` 先行リンク/Wiki/URL 内の単発 `` ` `` による `closeBracketByOpen` 位相ズレ反例、および `'![[]]pic.png]]'` 空ターゲット境界 → `DES-01` ② を遷移森ポテンシャル非再帰オイラーツアー法へ刷新し、④ の `nextDoubleClose > i + 3` 条件を厳密化（`TEST-02` 追加）。
    2. `[P0-2]` Bare URL 末尾 `.` 除去・`titleRange.ts`（閉じ `#` / `^id`）・`blockScanner.ts`（`TABLE_SEP_RE`）に残存していた 3 つの $\Theta(L^2)$ 正規表現バックトラック → `F-08` を実測値で更新し、`DES-01` ⑤・⑥・⑦、`TEST-01`、`TASK-01` に線形化を追加。
    3. `[P1-1]` `DES-02` のサロゲートペア単語内 `__`・配列境界・行終端跨ぎ・1文字強調連続 greedy `?` 差 → `DES-02` の 4 条件として厳密定義し `REQ-01` / `TEST-03` に反映。
    4. `[P1-2]` `ok → blocked` 遷移時の `App.tsx` 内旧 `MindMapDocument` 残留 → `DES-03` ③ で `App.tsx` 側の state/ref 即時クリアを追加（`TEST-05`, `TASK-03` 更新）。
    5. `[P1-3]` アンロード再オープン白紙リスク・`vault.read` 例外時の旧本文残留と Unhandled Rejection・`blocked-document` 拒否時の再読込漏れ → `DES-03` ②・§5.4・`FAIL-02`/`FAIL-03`・`TEST-05`/`TEST-07`/`TEST-08` に反映。
    6. `[P1-4]` `topicResolver.ts` `resolveHistoryAnchor` の短絡評価漏れ → `DES-04` ③ にゼロアロケーション `matchesAncestorTitlePath` と全 4 箇所適用を明記（`TEST-09`, `TASK-04` 更新）。
    7. `[P2-1]` / `[P2-2]` `ADR-02` のルール参照 ID 誤記修正（`RULE-02` / `FAIL-01`）および全変更対象ファイル一覧の完全統一。
- **R2 Round 2（同一独立サブエージェント `195a7dfe-3f8a-4734-ba14-d7a755ed01ab` による修正後再検証）**：
  - 最終判定：**`Pass`（残指摘 0 件）**
  - 確認結果：①遷移森ポテンシャル索引＋単調カーソル＋チャンク丸括弧メモ＋Bare URL ループについて敵対的ランダム文字列 150,000 件で現行 `tokenizeInlineMarkdown` との不一致 0 件、②`titleRange.ts` 後方走査 300,000 パターン不一致 0 件、`TABLE_SEP_RE` 100,000 件不一致 0 件（100 KB `0.19 ms`）、③`DES-02` 強調除去のサロゲートペア・行終端・短小端・1 文字連続境界の整合、④`MindMapView` / `App.tsx` の全 state・ref 検査による `ok → blocked` 時の旧 `MindMapDocument` 強参照残留 0 箇所、⑤全 ID 追跡性（参照切れ 0 件）および作業ツリー既存未コミット 14 ファイルとの非衝突（積集合 $\emptyset$）を確認完了。
- **Codex 外部設計レビュー（`#d9ff85d6`・`#bb5e98f8`）反映**：
  1. `#d9ff85d6`：`origin/main`（`73cc823` / PR #22）との差分（`MindMapView.ts` `fileStateChanges` 18 行）を `F-09`・`DES-03` ②・`RISK-06`・`tasks.md` ブランチ起点拘束に反映。
  2. `#bb5e98f8`：旧 `DES-03` では `file.stat.size <= maxBytes + 3` のときに `adapter.stat` を省略していたため、外部編集で実ファイルが肥大化し `file.stat.size` キャッシュが古い小さい値のままだと巨大本文を読み込んでしまう指摘を受け、`ADR-02`・`DES-03`・`RULE-02`・`FAIL-01`・`TEST-04`/`05`/`07`/`08`・`TASK-03` を**常時 `vault.adapter.stat` 事前実サイズ確認＋事後 `utf8ByteLength` TOCTOU 二重確認**へ更新し、独立 R2 サブエージェントによる Round 3 差分再検証でも **`Pass`（残指摘 0 件）** を確認済み。
- **実装時 Design Drift（`D1`、2026-12-01、`TASK-01`・`TASK-02`）**：`DES-01` の内部方式を遷移森オイラーツアー＋単調カーソルから後方走査ジャンプ表へ変更した。索引方式の変更では解析結果と線形の計算量を維持した。`DES-02` の見出し照合では、単一の `*`・`_` が行終端をまたいで強調として扱われる誤一致を修正した。`DES-01`・`DES-02`・§5.5・§5.8・`RULE-01` R1-4・ADR 間整合性を同期し、メモリ見積もりを「配列本体の理論上限 約 80 MiB」に訂正した（旧記載の約 28 MB は旧方式の値）。永続回帰テスト `tests/core/inlineScanRegression.test.ts`（`TEST-01`〜`03`、単調増加長の未閉鎖バッククォート列・8/9 パス上限境界・全強調記号の行終端非跨ぎを含む 25 件）を追加し、`pnpm verify` 21 ファイル / 150 テスト通過。
- **関連文書**：[verification.md](./verification.md) ／ [tasks.md](./tasks.md)
