import type { DraftEntry, MindMapDocument, TopicNode } from '../core/model';

export const MAX_DRAFTS = 50;
export const MAX_DRAFT_TEXT_CHARS = 64 * 1024;

export interface SaveDraftInput {
  readonly filePath: string;
  readonly field: 'title' | 'note';
  readonly targetTitleRaw: string;
  readonly targetHeaderLine?: number;
  readonly targetOwnRangeHash?: string;
  readonly targetAncestorPath?: readonly string[];
  readonly targetHadIdenticalSibling?: boolean;
  readonly baseContentHash: string;
  readonly text: string;
}

export interface DraftIdentityKey {
  readonly filePath: string;
  readonly field: 'title' | 'note';
  readonly targetTitleRaw: string;
  readonly targetHeaderLine?: number;
  readonly targetOwnRangeHash?: string;
  readonly targetAncestorPath?: readonly string[];
  readonly targetHadIdenticalSibling?: boolean;
  readonly baseContentHash?: string;
}

export type DraftResolution =
  | { readonly status: 'matched'; readonly nodeId: string }
  | { readonly status: 'ambiguous'; readonly candidateNodeIds: readonly string[] }
  | { readonly status: 'unmatched' };

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Returns the ordered title path from root down to `node`'s direct parent (excluding `node`).
 * Used to distinguish identically-titled topics under different branches even after line shifts.
 */
export function buildAncestorPath(doc: MindMapDocument, node: TopicNode): readonly string[] {
  const path: string[] = [];
  let cursor = node.parentId;
  const visited = new Set<string>([node.id]);
  while (cursor !== null && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = doc.nodes.get(cursor);
    if (!parent) break;
    path.push(parent.titleRaw);
    cursor = parent.parentId;
  }
  path.reverse();
  return path;
}

/**
 * Returns true if another node in `doc` shares identical (titleRaw, ancestorPath, ownRangeHash)
 * with `node` (for example, two empty "- メモ" siblings under the same parent).
 */
export function hasIdenticalStructuralSibling(doc: MindMapDocument, node: TopicNode): boolean {
  const targetPath = buildAncestorPath(doc, node);
  for (const other of doc.nodes.values()) {
    if (other.id === node.id) continue;
    if (
      other.titleRaw === node.titleRaw &&
      other.ownRangeHash === node.ownRangeHash &&
      sameStringArray(buildAncestorPath(doc, other), targetPath)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true only when `entry` carries complete structural identity proof captured at save time
 * (ancestorPath + ownRangeHash + explicitly proven `targetHadIdenticalSibling === false`).
 * Legacy drafts (e.g. from PR #6 without `targetHadIdenticalSibling`) return false and fail closed
 * whenever the document has changed since `baseContentHash`.
 */
function hasFullCrossEditStructuralProof(entry: DraftIdentityKey): boolean {
  return (
    entry.targetAncestorPath !== undefined &&
    entry.targetOwnRangeHash !== undefined &&
    entry.targetHadIdenticalSibling === false
  );
}

function isSameDraftTarget(entry: DraftIdentityKey, key: DraftIdentityKey): boolean {
  if (
    entry.filePath !== key.filePath ||
    entry.field !== key.field ||
    entry.targetTitleRaw !== key.targetTitleRaw
  ) {
    return false;
  }
  if (entry.targetAncestorPath !== undefined || key.targetAncestorPath !== undefined) {
    if (!sameStringArray(entry.targetAncestorPath, key.targetAncestorPath)) {
      return false;
    }
  }
  if (entry.targetOwnRangeHash !== undefined && key.targetOwnRangeHash !== undefined) {
    if (entry.targetOwnRangeHash !== key.targetOwnRangeHash) {
      return false;
    }
  }
  if (
    (!hasFullCrossEditStructuralProof(entry) || key.targetHadIdenticalSibling === true) &&
    key.baseContentHash !== undefined &&
    entry.baseContentHash !== key.baseContentHash
  ) {
    return false;
  }
  return entry.targetHeaderLine === key.targetHeaderLine;
}

/**
 * Resolves which topic a draft belongs to in the current document using strictly fail-closed
 * structural identity checks (never guessing by nearest line number):
 * 1. Byte-identical document (`doc.contentHash === draft.baseContentHash`):
 *    - Exact `targetHeaderLine` uniquely identifies any topic (even identical empty siblings
 *      and legacy PR #6 drafts).
 *    - Legacy drafts without `targetHeaderLine` match iff the title is unique.
 * 2. Modified document (`doc.contentHash !== draft.baseContentHash`):
 *    - Requires FULL structural proof (`hasFullCrossEditStructuralProof`): exact
 *      `targetAncestorPath` AND exact `targetOwnRangeHash` matching a single topic, AND
 *      explicitly proven `targetHadIdenticalSibling === false` (legacy drafts missing this field
 *      are treated as unknown and fail closed).
 *    - Otherwise fails closed as `'ambiguous'` so a renamed/deleted sibling's draft, a legacy
 *      draft on a modified document, or a draft on an externally edited topic is NEVER auto-filled
 *      into the wrong topic or over edits; the user explicitly confirms via "Restore here".
 */
export function resolveDraftTarget(doc: MindMapDocument, draft: DraftIdentityKey): DraftResolution {
  const candidates = [...doc.nodes.values()].filter(
    (node) => node.titleRaw === draft.targetTitleRaw,
  );

  if (candidates.length === 0) {
    return { status: 'unmatched' };
  }

  // 1. Byte-identical document since draft save
  if (doc.contentHash === draft.baseContentHash) {
    if (draft.targetHeaderLine !== undefined) {
      const exactLine = candidates.find((n) => n.headerLine === draft.targetHeaderLine);
      if (exactLine) {
        return { status: 'matched', nodeId: exactLine.id };
      }
      return {
        status: 'ambiguous',
        candidateNodeIds: candidates.map((n) => n.id),
      };
    }
    if (candidates.length === 1 && candidates[0]) {
      return { status: 'matched', nodeId: candidates[0].id };
    }
    return {
      status: 'ambiguous',
      candidateNodeIds: candidates.map((n) => n.id),
    };
  }

  // 2. Document changed since draft save: require full structural proof (fails closed on legacy drafts)
  if (!hasFullCrossEditStructuralProof(draft)) {
    const hintCandidates =
      draft.targetAncestorPath !== undefined
        ? candidates.filter((n) =>
            sameStringArray(buildAncestorPath(doc, n), draft.targetAncestorPath),
          )
        : candidates;
    return {
      status: 'ambiguous',
      candidateNodeIds: (hintCandidates.length > 0 ? hintCandidates : candidates).map((n) => n.id),
    };
  }

  const pathMatches = candidates.filter((n) =>
    sameStringArray(buildAncestorPath(doc, n), draft.targetAncestorPath),
  );
  if (pathMatches.length === 0) {
    // Original branch deleted or renamed: fail closed (never match another branch by ownRangeHash).
    return {
      status: 'ambiguous',
      candidateNodeIds: candidates.map((n) => n.id),
    };
  }

  const exactStructuralMatches = pathMatches.filter(
    (n) => n.ownRangeHash === draft.targetOwnRangeHash,
  );
  if (exactStructuralMatches.length === 1 && exactStructuralMatches[0]) {
    return { status: 'matched', nodeId: exactStructuralMatches[0].id };
  }

  // Either 0 hash matches (same-parent sibling renamed/deleted or target body externally edited)
  // or >1 hash matches (multiple identical siblings under the same parent): fail closed.
  return {
    status: 'ambiguous',
    candidateNodeIds: pathMatches.map((n) => n.id),
  };
}

/**
 * Convenience helper returning the nodeId only when `resolveDraftTarget` is unambiguously matched.
 */
export function resolveDraftNodeId(doc: MindMapDocument, draft: DraftEntry): string | null {
  const res = resolveDraftTarget(doc, draft);
  return res.status === 'matched' ? res.nodeId : null;
}

export type DraftPersistHandler = (drafts: readonly DraftEntry[]) => Promise<boolean>;

export interface RescueToken {
  readonly rescueId: string;
  readonly revision: number;
}

interface RescueEntry extends RescueToken {
  readonly input: SaveDraftInput;
  readonly capturedAt: number;
}

export type DraftOverLimitReason = 'text-too-long' | 'too-many-drafts';

export interface OverLimitRescueEntry extends RescueEntry {
  readonly reason: DraftOverLimitReason;
  readonly limit: number;
}

interface ConcurrentEditRescueEntry extends RescueEntry {
  readonly reason: 'concurrent-edit';
  readonly source: RescueToken | number;
}

export type DraftRescueEntry = OverLimitRescueEntry | ConcurrentEditRescueEntry;

export type SaveDraftResult =
  | {
      readonly status: 'saved' | 'persist-failed';
      readonly entry: DraftEntry;
      readonly draftRevision: number;
    }
  | {
      readonly status: 'over-limit';
      readonly reason: DraftOverLimitReason;
      readonly limit: number;
      readonly rescue: DraftRescueEntry;
    };

export type SaveRescueEditResult =
  | SaveDraftResult
  | { readonly status: 'concurrent-edit'; readonly rescue: DraftRescueEntry };

export type DeleteDraftResult = { readonly status: 'deleted' | 'persist-failed' | 'noop' };

export interface PendingDeleteDraft {
  readonly entry: DraftEntry;
  readonly deletedAtRev: number;
}

function sameToken(left: RescueToken, right: RescueToken): boolean {
  return left.rescueId === right.rescueId && left.revision === right.revision;
}

function generateId(prefix: string): string {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${randomPart}`;
}

/**
 * Persistent store for unsaved title/note drafts (`field: 'title' | 'note'`) backed by
 * `data.json` (`PluginDataV1.drafts`), ensuring user input is never silently lost when
 * a write is rejected due to dirty-editor conflict, CAS mismatch, or syntax validation.
 */
export class DraftStore {
  private drafts: DraftEntry[];
  private readonly rescues = new Map<string, DraftRescueEntry>();
  // Keep the originating rescue version only while its exact text is the current normal draft.
  private readonly promotedRescues = new Map<string, RescueToken>();
  private readonly pendingDeletes = new Map<string, PendingDeleteDraft>();
  private readonly deviceId: string;
  private readonly listeners = new Set<() => void>();
  /** Monotonic local mutation counter used so older writes/commits never supersede newer drafts. */
  private revision = 0;
  private readonly dirtyRevisionByDraftId = new Map<string, number>();
  private readonly entryRevisionByDraftId = new Map<string, number>();
  /** Serializes persist() calls in FIFO order so older snapshots cannot overwrite newer ones on disk. */
  private persistChain: Promise<void> = Promise.resolve();

  constructor(
    initialDrafts: readonly DraftEntry[],
    private readonly persist: DraftPersistHandler,
    deviceId?: string,
  ) {
    this.drafts = [...initialDrafts];
    this.deviceId = deviceId ?? generateId('dev');
    for (const entry of this.drafts) {
      this.entryRevisionByDraftId.set(entry.draftId, 0);
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private enqueuePersist(snapshot: readonly DraftEntry[], snapshotRev: number): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      let persisted = false;
      try {
        persisted = await this.persist(snapshot);
      } catch {
        persisted = false;
      }
      if (persisted) {
        for (const [id, pending] of this.pendingDeletes) {
          const excludesDraft = !snapshot.some((entry) => entry.draftId === id);
          if (pending.deletedAtRev <= snapshotRev && excludesDraft) {
            this.pendingDeletes.delete(id);
          }
        }
        for (const [draftId, dirtyRev] of this.dirtyRevisionByDraftId) {
          if (dirtyRev <= snapshotRev) {
            this.dirtyRevisionByDraftId.delete(draftId);
          }
        }
      }
      this.emitChange();
      return persisted;
    };

    const resultPromise = this.persistChain.then(run, run);
    this.persistChain = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  private persistCurrent(): Promise<boolean> {
    const result = this.enqueuePersist(this.drafts, this.revision);
    this.emitChange();
    return result;
  }

  getRescues(): readonly DraftRescueEntry[] {
    return [...this.rescues.values()];
  }

  getOverLimitRescues(): readonly OverLimitRescueEntry[] {
    return this.getRescues().filter(
      (rescue): rescue is OverLimitRescueEntry => rescue.reason !== 'concurrent-edit',
    );
  }

  getPendingDeleteDrafts(): readonly PendingDeleteDraft[] {
    return [...this.pendingDeletes.values()];
  }

  isCurrentRescue(token: RescueToken): boolean {
    return this.rescues.get(token.rescueId)?.revision === token.revision;
  }

  getAllDrafts(): readonly DraftEntry[] {
    return this.drafts;
  }

  getUnpersistedDraftIds(): ReadonlySet<string> {
    return new Set(this.dirtyRevisionByDraftId.keys());
  }

  getSnapshotRevision(): number {
    return this.revision;
  }

  getDraftRevision(draftId: string): number | undefined {
    return this.entryRevisionByDraftId.get(draftId);
  }

  getDraftRevisions(): ReadonlyMap<string, number> {
    return new Map(this.entryRevisionByDraftId);
  }

  isLatestDraftRevision(draftId: string, expectedRevision: number): boolean {
    return this.entryRevisionByDraftId.get(draftId) === expectedRevision;
  }

  isDraftPersisted(draftId: string): boolean {
    return !this.dirtyRevisionByDraftId.has(draftId);
  }

  listDraftsForFile(filePath: string): readonly DraftEntry[] {
    return this.drafts
      .filter((entry) => entry.filePath === filePath)
      .sort((a, b) => b.savedAt - a.savedAt);
  }

  findDraft(
    filePath: string,
    field: 'title' | 'note',
    targetTitleRaw: string,
    targetHeaderLine?: number,
    targetAncestorPath?: readonly string[],
    targetOwnRangeHash?: string,
    baseContentHash?: string,
    targetHadIdenticalSibling?: boolean,
  ): DraftEntry | undefined {
    return this.drafts.find((entry) =>
      isSameDraftTarget(entry, {
        filePath,
        field,
        targetTitleRaw,
        targetHeaderLine,
        targetOwnRangeHash,
        targetAncestorPath,
        targetHadIdenticalSibling,
        baseContentHash,
      }),
    );
  }

  private findRescueForInput(input: SaveDraftInput): OverLimitRescueEntry | undefined {
    return this.getOverLimitRescues().find((rescue) => isSameDraftTarget(rescue.input, input));
  }

  private recordRescue(rescue: DraftRescueEntry): DraftRescueEntry {
    this.rescues.set(rescue.rescueId, rescue);
    // A regular row may still hold older text. Preserve it, but require a fresh row action.
    const existing = this.drafts.find((entry) => isSameDraftTarget(entry, rescue.input));
    if (existing) this.entryRevisionByDraftId.set(existing.draftId, rescue.revision);
    this.emitChange();
    return rescue;
  }

  private retainConflictingEdit(source: RescueToken | number, input: SaveDraftInput): DraftRescueEntry {
    const duplicate = this.getRescues().find(
      (rescue) =>
        rescue.reason === 'concurrent-edit' &&
        (typeof source === 'number'
          ? rescue.source === source
          : typeof rescue.source !== 'number' && sameToken(rescue.source, source)) &&
        isSameDraftTarget(rescue.input, input) &&
        rescue.input.text === input.text,
    );
    if (duplicate) return duplicate;
    // A detached edit must not invalidate the newer pane's active draft or rescue version.
    const rescue: ConcurrentEditRescueEntry = {
      rescueId: generateId('rescue'),
      revision: ++this.revision,
      input,
      capturedAt: Date.now(),
      reason: 'concurrent-edit',
      source: typeof source === 'number' ? source : { rescueId: source.rescueId, revision: source.revision },
    };
    this.rescues.set(rescue.rescueId, rescue);
    this.emitChange();
    return rescue;
  }

  // Closing a list/editor may preserve locally edited text without starting a disk write.
  retainRescueEdit(
    token: RescueToken,
    original: SaveDraftInput,
    editedText: string,
  ): DraftRescueEntry | null {
    if (editedText === original.text) return null;
    const current = this.rescues.get(token.rescueId);
    if (current && sameToken(current, token)) {
      if (current.input.text === editedText) return current;
      return this.recordRescue({
        ...current,
        revision: ++this.revision,
        capturedAt: Date.now(),
        input: { ...current.input, text: editedText },
      });
    }
    const filePath = current?.input.filePath ?? original.filePath;
    return this.retainConflictingEdit(token, { ...original, filePath, text: editedText });
  }

  async saveRescueEdit(
    input: SaveDraftInput,
    token: RescueToken,
    originalText?: string,
  ): Promise<SaveRescueEditResult | null> {
    const current = this.rescues.get(token.rescueId);
    if (current && sameToken(current, token)) {
      // The editor can outlive a file rename while its captured token remains valid.
      return this.saveInput({ ...input, filePath: current.input.filePath }, current);
    }
    const promotedId = this.findPromotedDraftId(token);
    const promoted = this.drafts.find((entry) => entry.draftId === promotedId);
    if (promoted && !this.findRescueForInput(promoted)) {
      return this.saveInput({ ...input, filePath: promoted.filePath });
    }
    if (originalText === undefined || originalText === input.text) return null;
    const filePath = current?.input.filePath ?? promoted?.filePath ?? input.filePath;
    const rescue = this.retainConflictingEdit(token, { ...input, filePath });
    return { status: 'concurrent-edit', rescue };
  }

  async saveSessionDraft(input: SaveDraftInput, startRevision?: number): Promise<SaveRescueEditResult> {
    if (startRevision !== undefined) {
      const draft = this.drafts.find((entry) => isSameDraftTarget(entry, input));
      const draftRevision = draft ? this.getDraftRevision(draft.draftId) : undefined;
      const rescue = this.findRescueForInput(input);
      const newerDelete = this.getPendingDeleteDrafts().some(
        (pending) => pending.deletedAtRev > startRevision && isSameDraftTarget(pending.entry, input),
      );
      if ((draftRevision ?? 0) > startRevision || (rescue?.revision ?? 0) > startRevision || newerDelete) {
        return { status: 'concurrent-edit', rescue: this.retainConflictingEdit(startRevision, input) };
      }
    }
    return this.saveDraft(input);
  }

  saveDraft(input: SaveDraftInput): Promise<SaveDraftResult> {
    return this.saveInput(input);
  }

  async retryRescue(token: RescueToken, editedText?: string): Promise<SaveDraftResult | null> {
    const current = this.rescues.get(token.rescueId);
    if (!current || !sameToken(current, token)) return null;
    const input = editedText === undefined ? current.input : { ...current.input, text: editedText };
    return this.saveInput(input, current);
  }

  private async saveInput(input: SaveDraftInput, source?: DraftRescueEntry): Promise<SaveDraftResult> {
    const existingIndex = this.drafts.findIndex((entry) => isSameDraftTarget(entry, input));
    const textTooLong = input.text.length > MAX_DRAFT_TEXT_CHARS;
    if (textTooLong || (existingIndex < 0 && this.drafts.length >= MAX_DRAFTS)) {
      const reason = textTooLong ? 'text-too-long' : 'too-many-drafts';
      const limit = textTooLong ? MAX_DRAFT_TEXT_CHARS : MAX_DRAFTS;
      const previous = source ?? this.findRescueForInput(input);
      if (source && source.input.text === input.text && isSameDraftTarget(source.input, input)) {
        return { status: 'over-limit', reason, limit, rescue: source };
      }
      const base: RescueEntry = {
        rescueId: previous?.rescueId ?? generateId('rescue'),
        revision: ++this.revision,
        capturedAt: Date.now(),
        input,
      };
      const rescue: DraftRescueEntry = previous?.reason === 'concurrent-edit'
        ? { ...base, reason: 'concurrent-edit', source: previous.source }
        : { ...base, reason, limit };
      this.recordRescue(rescue);
      return { status: 'over-limit', reason, limit, rescue };
    }

    const previous = this.drafts[existingIndex];
    const entry: DraftEntry = {
      ...input,
      draftId: previous?.draftId ?? generateId('draft'),
      deviceId: this.deviceId,
      savedAt: Date.now(),
    };
    this.drafts = [...this.drafts];
    if (previous) this.drafts[existingIndex] = entry;
    else this.drafts.push(entry);
    const draftRevision = ++this.revision;
    // Keep independently rescued text available. An older list/editor must not overwrite this edit.
    for (const [id, rescue] of this.rescues) {
      if (id !== source?.rescueId && isSameDraftTarget(rescue.input, input)) {
        this.rescues.set(id, { ...rescue, revision: draftRevision });
      }
    }
    this.entryRevisionByDraftId.set(entry.draftId, draftRevision);
    this.dirtyRevisionByDraftId.set(entry.draftId, draftRevision);
    this.promotedRescues.delete(entry.draftId);
    if (source) {
      this.rescues.delete(source.rescueId);
      if (source.input.text === input.text) {
        this.promotedRescues.set(entry.draftId, {
          rescueId: source.rescueId,
          revision: source.revision,
        });
      }
    }
    const persisted = await this.persistCurrent();
    return { status: persisted ? 'saved' : 'persist-failed', entry, draftRevision };
  }

  async retryDraft(draftId: string, expectedRevision: number): Promise<SaveDraftResult | null> {
    const entry = this.drafts.find((draft) => draft.draftId === draftId);
    if (
      !entry ||
      this.getDraftRevision(draftId) !== expectedRevision ||
      !this.dirtyRevisionByDraftId.has(draftId)
    ) {
      return null;
    }
    const persisted = await this.persistCurrent();
    return { status: persisted ? 'saved' : 'persist-failed', entry, draftRevision: expectedRevision };
  }

  discardRescue(token: RescueToken): DeleteDraftResult {
    if (!this.isCurrentRescue(token)) return { status: 'noop' };
    this.rescues.delete(token.rescueId);
    this.emitChange();
    return { status: 'deleted' };
  }

  private findPromotedDraftId(token: RescueToken): string | undefined {
    for (const [draftId, source] of this.promotedRescues) {
      if (sameToken(source, token)) return draftId;
    }
    return undefined;
  }

  async resolveRescue(token: RescueToken): Promise<DeleteDraftResult> {
    const discarded = this.discardRescue(token);
    if (discarded.status === 'deleted') return discarded;
    const draftId = this.findPromotedDraftId(token);
    return draftId ? this.deleteDraft(draftId, this.getDraftRevision(draftId)) : { status: 'noop' };
  }

  async deleteDraft(draftId: string, expectedRevision?: number): Promise<DeleteDraftResult> {
    if (expectedRevision !== undefined && this.getDraftRevision(draftId) !== expectedRevision) {
      return { status: 'noop' };
    }
    const entry = this.drafts.find((draft) => draft.draftId === draftId);
    if (!entry) return { status: 'noop' };
    this.drafts = this.drafts.filter((draft) => draft.draftId !== draftId);
    this.dirtyRevisionByDraftId.delete(draftId);
    this.entryRevisionByDraftId.delete(draftId);
    this.promotedRescues.delete(draftId);
    this.pendingDeletes.set(draftId, { entry, deletedAtRev: ++this.revision });
    const persisted = await this.persistCurrent();
    return { status: persisted ? 'deleted' : 'persist-failed' };
  }

  async retryDiscardDraft(draftId: string, deletedAtRev: number): Promise<DeleteDraftResult> {
    if (this.pendingDeletes.get(draftId)?.deletedAtRev !== deletedAtRev) return { status: 'noop' };
    const persisted = await this.persistCurrent();
    return { status: persisted ? 'deleted' : 'persist-failed' };
  }

  async deleteMatchingDraft(
    filePath: string,
    field: 'title' | 'note',
    targetTitleRaw: string,
    targetHeaderLine?: number,
    targetAncestorPath?: readonly string[],
    targetOwnRangeHash?: string,
    baseContentHash?: string,
    targetHadIdenticalSibling?: boolean,
    maxRevision?: number,
  ): Promise<DeleteDraftResult> {
    const existing = this.findDraft(
      filePath,
      field,
      targetTitleRaw,
      targetHeaderLine,
      targetAncestorPath,
      targetOwnRangeHash,
      baseContentHash,
      targetHadIdenticalSibling,
    );
    if (!existing) return { status: 'noop' };
    const currentRev = this.entryRevisionByDraftId.get(existing.draftId) ?? 0;
    if (maxRevision !== undefined && currentRev > maxRevision) {
      return { status: 'noop' };
    }
    return this.deleteDraft(existing.draftId, currentRev);
  }

  async renameFilePath(oldPath: string, newPath: string): Promise<void> {
    if (oldPath === newPath) return;
    let memoryChanged = false;
    for (const [id, rescue] of this.rescues) {
      if (rescue.input.filePath === oldPath) {
        this.rescues.set(id, { ...rescue, input: { ...rescue.input, filePath: newPath } });
        memoryChanged = true;
      }
    }
    for (const [id, pending] of this.pendingDeletes) {
      if (pending.entry.filePath === oldPath) {
        this.pendingDeletes.set(id, { ...pending, entry: { ...pending.entry, filePath: newPath } });
        memoryChanged = true;
      }
    }
    if (!this.drafts.some((entry) => entry.filePath === oldPath)) {
      if (memoryChanged) this.emitChange();
      return;
    }
    const snapshotRev = ++this.revision;
    this.drafts = this.drafts.map((entry) => {
      if (entry.filePath !== oldPath) return entry;
      this.dirtyRevisionByDraftId.set(entry.draftId, snapshotRev);
      return { ...entry, filePath: newPath };
    });
    await this.persistCurrent();
  }
}
