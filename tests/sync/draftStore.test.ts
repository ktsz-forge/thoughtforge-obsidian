import { describe, expect, it } from 'vitest';
import type { DraftEntry } from '../../src/core/model';
import { parseMarkdownToMap } from '../../src/core/parser';
import {
  buildAncestorPath,
  DraftStore,
  type SaveDraftInput,
  hasIdenticalStructuralSibling,
  resolveDraftNodeId,
  resolveDraftTarget,
} from '../../src/sync/DraftStore';

async function saveWithinLimits(store: DraftStore, input: SaveDraftInput) {
  const result = await store.saveDraft(input);
  if (result.status === 'over-limit') throw new Error('Unexpected draft limit');
  return result;
}

function draftInput(filePath: string, text: string): SaveDraftInput {
  return { filePath, field: 'note', targetTitleRaw: 'Item', baseContentHash: 'h', text };
}

function fullDrafts(): DraftEntry[] {
  return Array.from({ length: 50 }, (_, i) => ({
    ...draftInput(`other-${i}.md`, 'other'),
    draftId: `d${i}`,
    savedAt: 0,
    deviceId: 'test',
  }));
}

async function overLimitRescue(store: DraftStore, input: SaveDraftInput) {
  const result = await store.saveDraft(input);
  if (result.status !== 'over-limit') throw new Error('Expected an over-limit rescue');
  return result.rescue;
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

describe('DraftStore (M2-c field:title|note persistence & fail-closed resolution)', () => {
  it('saves, upserts, finds, deletes, and renames drafts while persisting snapshots', async () => {
    const persistedSnapshots: Array<readonly DraftEntry[]> = [];
    const store = new DraftStore(
      [],
      async (drafts) => {
        persistedSnapshots.push([...drafts]);
        return true;
      },
      'dev-test',
    );

    // Save a note draft
    const { entry: d1, status: d1Status } = await saveWithinLimits(store, {
      filePath: 'notes/a.md',
      field: 'note',
      targetTitleRaw: 'Topic A',
      targetHeaderLine: 2,
      targetOwnRangeHash: 'own-a',
      targetAncestorPath: ['Root'],
      targetHadIdenticalSibling: false,
      baseContentHash: 'hash1',
      text: 'Unsaved paragraph 1',
    });
    expect(d1Status).toBe('saved');
    expect(d1.field).toBe('note');
    expect(d1.deviceId).toBe('dev-test');
    expect(store.listDraftsForFile('notes/a.md')).toHaveLength(1);

    // Upsert same (filePath, field, targetTitleRaw, ancestorPath, ownRangeHash, headerLine) updates text
    const { entry: d1Updated } = await saveWithinLimits(store, {
      filePath: 'notes/a.md',
      field: 'note',
      targetTitleRaw: 'Topic A',
      targetHeaderLine: 2,
      targetOwnRangeHash: 'own-a',
      targetAncestorPath: ['Root'],
      targetHadIdenticalSibling: false,
      baseContentHash: 'hash2',
      text: 'Unsaved paragraph 2',
    });
    expect(d1Updated.draftId).toBe(d1.draftId);
    expect(store.listDraftsForFile('notes/a.md')).toHaveLength(1);
    expect(store.findDraft('notes/a.md', 'note', 'Topic A', 2, ['Root'])?.text).toBe(
      'Unsaved paragraph 2',
    );

    // Separate field:'title' draft on same topic coexists cleanly
    const { entry: dTitle } = await saveWithinLimits(store, {
      filePath: 'notes/a.md',
      field: 'title',
      targetTitleRaw: 'Topic A',
      targetHeaderLine: 2,
      targetAncestorPath: ['Root'],
      baseContentHash: 'hash2',
      text: 'Rescued Title',
    });
    expect(store.listDraftsForFile('notes/a.md')).toHaveLength(2);
    expect(store.findDraft('notes/a.md', 'title', 'Topic A', 2, ['Root'])?.text).toBe(
      'Rescued Title',
    );

    // Rename file updates draft paths
    await store.renameFilePath('notes/a.md', 'notes/renamed.md');
    expect(store.listDraftsForFile('notes/a.md')).toHaveLength(0);
    expect(store.listDraftsForFile('notes/renamed.md')).toHaveLength(2);

    // Delete matching note draft leaves title draft intact
    await store.deleteMatchingDraft('notes/renamed.md', 'note', 'Topic A', 2, ['Root']);
    expect(store.listDraftsForFile('notes/renamed.md')).toHaveLength(1);

    // Delete by draftId clears remaining draft
    await store.deleteDraft(dTitle.draftId);
    expect(store.listDraftsForFile('notes/renamed.md')).toHaveLength(0);
    expect(persistedSnapshots.length).toBeGreaterThanOrEqual(5);
  });

  it('keeps all 65,536 UTF-16 units, rescuing the whole input when one more unit is added', async () => {
    const writes: Array<readonly DraftEntry[]> = [];
    const store = new DraftStore([], async (drafts) => {
      writes.push(drafts);
      return true;
    });
    const boundary = '😀'.repeat(32_768);
    await saveWithinLimits(store, draftInput('A.md', boundary));
    const oversized = boundary + '!';
    const rescue = await overLimitRescue(store, draftInput('A.md', oversized));
    expect(rescue).toMatchObject({
      reason: 'text-too-long',
      limit: 65_536,
      input: { text: oversized },
    });
    expect(writes.map((snapshot) => snapshot.map((d) => d.text))).toEqual([[boundary]]);
    expect(store.getAllDrafts().map((d) => d.text)).toEqual([boundary]);
    expect((await store.retryRescue(rescue))?.status).toBe('over-limit');
    expect(store.getOverLimitRescues()).toEqual([rescue]);
    expect(writes).toHaveLength(1);
  });

  it('updates a full store without eviction and retries a 51st draft after freeing a slot', async () => {
    const store = new DraftStore([], async () => true);
    for (let i = 0; i < 50; i += 1) {
      await saveWithinLimits(store, draftInput(`file-${i}.md`, `draft ${i}`));
    }
    const updated = await saveWithinLimits(store, draftInput('file-0.md', 'updated'));
    expect(updated.status).toBe('saved');
    const before = [...store.getAllDrafts()];
    const rescue = await overLimitRescue(store, draftInput('new.md', 'draft 51'));
    expect(rescue.reason).toBe('too-many-drafts');
    expect(store.getAllDrafts()).toEqual(before);
    expect((await store.deleteDraft(updated.entry.draftId, updated.draftRevision)).status).toBe('deleted');
    expect((await store.retryRescue(rescue))?.status).toBe('saved');
    expect(store.getOverLimitRescues()).toHaveLength(0);
    expect(store.getAllDrafts()).toHaveLength(50);
    expect(store.listDraftsForFile('new.md')[0]?.text).toBe('draft 51');
  });

  it.each(['retry', 'other draft'] as const)('confirms a pending discard after a successful snapshot (%s)', async (action) => {
    let disk: readonly DraftEntry[] = [];
    let allowWrites = true;
    const store = new DraftStore([], async (snapshot) => {
      if (allowWrites) disk = snapshot;
      return allowWrites;
    });
    const a = await saveWithinLimits(store, draftInput('A.md', 'original'));
    allowWrites = false;
    expect((await store.deleteDraft(a.entry.draftId, a.draftRevision)).status).toBe('persist-failed');
    expect(disk.map((d) => d.text)).toEqual(['original']);
    const [pending] = store.getPendingDeleteDrafts();
    if (!pending) throw new Error('Missing pending discard');
    expect(pending.entry.draftId).toBe(a.entry.draftId);
    expect(store.getAllDrafts()).toEqual([]);
    allowWrites = true;
    if (action === 'retry') {
      expect((await store.retryDiscardDraft(a.entry.draftId, pending.deletedAtRev)).status).toBe('deleted');
    } else {
      await saveWithinLimits(store, draftInput('B.md', 'unrelated'));
    }
    expect(store.getPendingDeleteDrafts()).toEqual([]);
    expect(disk.find((d) => d.filePath === 'A.md')).toBeUndefined();
    const reloaded = new DraftStore(disk, async () => true);
    expect(reloaded.listDraftsForFile('A.md')).toEqual([]);
  });

  it('leaves a later discard pending if an earlier snapshot succeeds and the discard fails', async () => {
    const started = gate();
    const release = gate();
    let disk: readonly DraftEntry[] = [];
    const store = new DraftStore([], async (snapshot) => {
      if (snapshot.length === 2) {
        started.open();
        await release.wait;
      }
      if (!snapshot.some((d) => d.filePath === 'A.md')) return false;
      disk = snapshot;
      return true;
    });
    const a = await saveWithinLimits(store, draftInput('A.md', 'A'));
    const saving = saveWithinLimits(store, draftInput('B.md', 'B'));
    await started.wait;
    const removing = store.deleteDraft(a.entry.draftId, a.draftRevision);
    release.open();
    await saving;
    expect((await removing).status).toBe('persist-failed');
    expect(disk.map((d) => d.text)).toEqual(['A', 'B']);
    expect(store.getPendingDeleteDrafts().map((d) => d.entry.text)).toEqual(['A']);
  });

  it('updates file paths for pending and memory-only rows when a file has no active drafts', async () => {
    let allowWrites = true;
    const store = new DraftStore([], async () => allowWrites);
    const active = await saveWithinLimits(store, draftInput('A.md', 'note draft'));
    allowWrites = false;
    await store.deleteDraft(active.entry.draftId, active.draftRevision);
    const title: SaveDraftInput = { ...draftInput('A.md', 't'.repeat(65_537)), field: 'title' };
    const rescue = await overLimitRescue(store, title);
    await store.renameFilePath('A.md', 'renamed.md');
    expect(store.getAllDrafts()).toHaveLength(0);
    expect(store.getPendingDeleteDrafts().map((d) => d.entry.filePath)).toEqual(['renamed.md']);
    expect(store.getOverLimitRescues().map((r) => r.input.filePath)).toEqual(['renamed.md']);

    allowWrites = true;
    const result = await store.saveRescueEdit({ ...title, text: 'edited before rename' }, rescue, title.text);
    expect(result?.status).toBe('saved');
    expect(store.listDraftsForFile('A.md')).toEqual([]);
    expect(store.listDraftsForFile('renamed.md').map((d) => d.text)).toEqual(['edited before rename']);
  });

  it('keeps the new input when an older discard finishes and its modal row is retried', async () => {
    const started = gate();
    const release = gate();
    let disk: readonly DraftEntry[] = [];
    const store = new DraftStore([], async (snapshot) => {
      if (snapshot.length === 0) {
        started.open();
        await release.wait;
      }
      disk = snapshot;
      return true;
    });
    const old = await saveWithinLimits(store, draftInput('A.md', 'old'));
    const removing = store.deleteDraft(old.entry.draftId, old.draftRevision);
    await started.wait;
    const [pending] = store.getPendingDeleteDrafts();
    if (!pending) throw new Error('Expected a pending discard');
    const saving = saveWithinLimits(store, draftInput('A.md', 'new'));
    release.open();
    await removing;
    expect((await saving).status).toBe('saved');
    expect((await store.retryDiscardDraft(old.entry.draftId, pending.deletedAtRev)).status).toBe('noop');
    expect(disk.map((d) => d.text)).toEqual(['new']);
    expect(store.getAllDrafts()).toEqual(disk);
  });

  it('resolves one rescue and rejects stale row actions without writing or touching another file', async () => {
    let writes = 0;
    const store = new DraftStore([], async () => {
      writes += 1;
      return true;
    });
    const long = 'x'.repeat(65_537);
    const first = await overLimitRescue(store, draftInput('A.md', long));
    const second = await overLimitRescue(store, draftInput('B.md', long + 'B'));
    expect(store.getOverLimitRescues().map((r) => r.input.text).sort()).toEqual([long, long + 'B']);
    expect((await store.resolveRescue(first)).status).toBe('deleted');
    expect(store.getOverLimitRescues()).toEqual([second]);
    expect(await store.retryRescue(first, 'stale')).toBeNull();
    expect(store.discardRescue(first).status).toBe('noop');
    expect(writes).toBe(0);
  });

  it('preserves a newer rescue from another pane when the old editor or list acts', async () => {
    let writes = 0;
    const store = new DraftStore([], async () => {
      writes += 1;
      return true;
    });
    const input = draftInput('A.md', 'x'.repeat(65_537));
    const old = await overLimitRescue(store, input);
    const next = await overLimitRescue(store, { ...input, text: input.text + 'newer' });
    expect(next.revision).toBeGreaterThan(old.revision);
    expect((await store.resolveRescue(old)).status).toBe('noop');
    expect(store.discardRescue(old).status).toBe('noop');
    expect(await store.retryRescue(old, 'short')).toBeNull();
    const failedEdit = { ...input, text: 'stale failed edit' };
    const saved = await store.saveRescueEdit(failedEdit, old, input.text);
    if (saved?.status !== 'concurrent-edit') throw new Error('Missing independent rescue');
    expect(await store.saveRescueEdit(failedEdit, old, input.text)).toEqual(saved);
    expect(store.retainRescueEdit(old, input, failedEdit.text)).toEqual(saved.rescue);
    expect(store.getOverLimitRescues()).toEqual([next]);
    const conflicts = store.getRescues().filter((r) => r.reason === 'concurrent-edit');
    expect(conflicts).toEqual([saved.rescue]);
    expect(saved.rescue.input.text).toBe(failedEdit.text);
    expect(saved.rescue.rescueId).not.toBe(next.rescueId);
    expect((await store.resolveRescue(saved.rescue)).status).toBe('deleted');
    expect(store.getRescues()).toEqual([next]);
    expect(writes).toBe(0);
  });

  it('updates a current memory edit synchronously and gives stale editor changes their own token', async () => {
    const writes: Array<readonly string[]> = [];
    const store = new DraftStore([], async (snapshot) => {
      writes.push(snapshot.map((draft) => draft.text));
      return true;
    });
    const input = draftInput('A.md', 'X'.repeat(65_537));
    const original = await overLimitRescue(store, input);
    const edit = store.retainRescueEdit(original, input, 'revised');
    if (!edit) throw new Error('Missing updated rescue');
    expect(edit.rescueId).toBe(original.rescueId);
    expect(edit.revision).toBeGreaterThan(original.revision);
    expect(edit.input.text).toBe('revised');
    store.retainRescueEdit(edit, edit.input, edit.input.text);
    expect(store.getRescues()).toEqual([edit]);
    expect(writes).toEqual([]);

    await saveWithinLimits(store, { ...input, text: 'normal' });
    const conflict = store.retainRescueEdit(edit, edit.input, 'my other edit');
    if (!conflict) throw new Error('Missing stale editor rescue');
    expect(conflict.rescueId).not.toBe(original.rescueId);
    expect(conflict.reason).toBe('concurrent-edit');
    expect(store.retainRescueEdit(edit, edit.input, 'my other edit')).toEqual(conflict);
    expect((await store.resolveRescue(conflict)).status).toBe('deleted');
    expect(store.getRescues().map((row) => row.input.text)).toEqual(['revised']);
    expect(store.getAllDrafts().map((row) => row.text)).toEqual(['normal']);
    expect(writes).toEqual([['normal']]);
  });

  it('discards a rescue transferred to a pending write when its Markdown edit succeeds', async () => {
    const started = gate();
    const release = gate();
    const writes: Array<readonly string[]> = [];
    const store = new DraftStore(fullDrafts(), async (snapshot) => {
      const textsForA = snapshot.filter((d) => d.filePath === 'A.md').map((d) => d.text);
      if (textsForA.length) {
        started.open();
        await release.wait;
      }
      writes.push(textsForA);
      return true;
    });
    const rescue = await overLimitRescue(store, draftInput('A.md', 'X'));
    await store.deleteDraft('d0');
    const retry = store.retryRescue(rescue);
    await started.wait;
    const cleanup = store.resolveRescue(rescue);
    release.open();
    await Promise.all([retry, cleanup]);
    expect(writes).toEqual([[], ['X'], []]);
    expect(store.listDraftsForFile('A.md')).toEqual([]);
    expect(store.getPendingDeleteDrafts()).toEqual([]);
    expect(store.getOverLimitRescues()).toEqual([]);
  });

  it('keeps a later normal draft when resolving a rescue already transferred by retry', async () => {
    const writes: Array<readonly string[]> = [];
    const store = new DraftStore(fullDrafts(), async (snapshot) => {
      writes.push(snapshot.filter((d) => d.filePath === 'A.md').map((d) => d.text));
      return true;
    });
    const input = draftInput('A.md', 'X');
    const rescue = await overLimitRescue(store, input);
    await store.deleteDraft('d0');
    expect((await store.retryRescue(rescue))?.status).toBe('saved');
    await saveWithinLimits(store, { ...input, text: 'newer draft' });
    expect((await store.resolveRescue(rescue)).status).toBe('noop');
    expect(writes).toEqual([[], ['X'], ['newer draft']]);
    expect(store.listDraftsForFile('A.md').map((d) => d.text)).toEqual(['newer draft']);
  });

  it('invalidates the old rescue row when another pane saves a normal draft for the same target', async () => {
    const writes: Array<readonly string[]> = [];
    const store = new DraftStore([], async (snapshot) => {
      writes.push(snapshot.map((draft) => draft.text));
      return true;
    });
    const input = draftInput('A.md', 'X'.repeat(65_537));
    const rescue = await overLimitRescue(store, input);
    const normal = await saveWithinLimits(store, { ...input, text: 'Y' });
    expect(normal.status).toBe('saved');

    expect(await store.retryRescue(rescue, 'old row')).toBeNull();
    expect(store.discardRescue(rescue).status).toBe('noop');
    expect((await store.resolveRescue(rescue)).status).toBe('noop');
    expect(await store.saveRescueEdit(input, rescue, input.text)).toBeNull();
    expect(writes).toEqual([['Y']]);
    expect(store.getAllDrafts().map((draft) => draft.text)).toEqual(['Y']);

    const [current] = store.getOverLimitRescues();
    if (!current) throw new Error('Missing rescue after normal draft save');
    expect(current.input.text).toBe(input.text);
    expect(current.revision).toBeGreaterThan(rescue.revision);
    expect(store.discardRescue(current).status).toBe('deleted');
    expect(store.getOverLimitRescues()).toEqual([]);
    expect(writes).toEqual([['Y']]);
  });

  it('invalidates old normal-draft actions when a newer rescue arrives during its write', async () => {
    const started = gate();
    const release = gate();
    let attempts = 0;
    let disk: readonly DraftEntry[] = [];
    const store = new DraftStore([], async (snapshot) => {
      attempts += 1;
      if (attempts === 1) {
        started.open();
        await release.wait;
        return false;
      }
      disk = snapshot;
      return true;
    });
    const input = draftInput('A.md', 'ordinary input');
    const oldSave = saveWithinLimits(store, input);
    await started.wait;
    const [draft] = store.getAllDrafts();
    if (!draft) throw new Error('Missing normal draft');
    const oldRevision = store.getDraftRevision(draft.draftId);
    if (oldRevision === undefined) throw new Error('Missing normal draft revision');
    const rescue = await overLimitRescue(store, { ...input, text: 'Z'.repeat(65_537) });
    const newRevision = store.getDraftRevision(draft.draftId);
    if (newRevision === undefined) throw new Error('Missing refreshed row revision');
    const staleRetry = store.retryDraft(draft.draftId, oldRevision);
    const staleDiscard = store.deleteDraft(draft.draftId, oldRevision);
    release.open();

    expect((await oldSave).status).toBe('persist-failed');
    expect(await staleRetry).toBeNull();
    expect((await staleDiscard).status).toBe('noop');
    expect(attempts).toBe(1);
    expect(newRevision).toBeGreaterThan(oldRevision);
    expect(store.getDraftRevision(draft.draftId)).toBe(newRevision);
    expect(store.isLatestDraftRevision(draft.draftId, oldRevision)).toBe(false);
    expect(store.getOverLimitRescues()).toEqual([rescue]);
    expect(store.getAllDrafts().map((entry) => entry.text)).toEqual([input.text]);

    expect((await store.retryDraft(draft.draftId, newRevision))?.status).toBe('saved');
    expect(disk.map((entry) => entry.text)).toEqual([input.text]);
    expect(store.getOverLimitRescues().map((entry) => entry.input.text)).toEqual([rescue.input.text]);
  });

  it.each(['draft', 'rescue'] as const)('retains a late session failure alongside a newer %s on the same target', async (kind) => {
    let writes = 0;
    const store = new DraftStore([], async () => {
      writes += 1;
      return true;
    });
    const startRevision = store.getSnapshotRevision();
    const input = draftInput('A.md', kind === 'rescue' ? 'Z'.repeat(65_537) : 'Z');
    const latest = await store.saveDraft(input);
    expect(latest.status).toBe(kind === 'rescue' ? 'over-limit' : 'saved');
    const originalWrites = writes;

    const late = await store.saveSessionDraft({ ...input, text: 'X' }, startRevision);
    if (late.status !== 'concurrent-edit') throw new Error('Missing late session edit');
    expect(late.rescue.input.text).toBe('X');
    expect(store.getRescues()).toContainEqual(late.rescue);
    expect(writes).toBe(originalWrites);
    if (latest.status === 'saved') {
      expect(store.getDraftRevision(latest.entry.draftId)).toBe(latest.draftRevision);
      expect(store.listDraftsForFile('A.md')).toEqual([latest.entry]);
    } else if (latest.status === 'over-limit') {
      expect(store.getOverLimitRescues()).toEqual([latest.rescue]);
      expect(latest.rescue.input.text).toBe(input.text);
    } else {
      throw new Error('Unexpected newer draft write failure');
    }

    const other = await store.saveSessionDraft(draftInput('B.md', 'other'), startRevision);
    expect(other.status).toBe('saved');
    expect(store.listDraftsForFile('B.md').map((entry) => entry.text)).toEqual(['other']);
    expect(writes).toBe(originalWrites + 1);
  });

  it('keeps the edited rescue recoverable after a persistence failure and retries only its current revision', async () => {
    let allowWrites = false;
    const store = new DraftStore([], async () => allowWrites);
    const input = draftInput('A.md', 'x'.repeat(65_537));
    const rescue = await overLimitRescue(store, input);
    const result = await store.saveRescueEdit({ ...input, text: 'my edited text' }, rescue);
    if (result?.status !== 'persist-failed') throw new Error('Expected a failed draft write');
    expect(store.getAllDrafts().map((d) => d.text)).toEqual(['my edited text']);
    expect(store.getUnpersistedDraftIds().has(result.entry.draftId)).toBe(true);
    allowWrites = true;
    expect(await store.retryDraft(result.entry.draftId, result.draftRevision - 1)).toBeNull();
    expect((await store.retryDraft(result.entry.draftId, result.draftRevision))?.status).toBe('saved');
    expect(store.getUnpersistedDraftIds().size).toBe(0);
  });

  it('never mis-binds B draft to A when blank lines shift A onto B original line (PR #6 P1-1 regression)', async () => {
    const initialMd = [
      '# Root',
      '## A',
      '- メモ',
      '  A body',
      '## B',
      '- メモ',
      '  B body',
      '',
    ].join('\n');
    const parsedInitial = parseMarkdownToMap(initialMd, 'Root');
    if (parsedInitial.status !== 'ok') throw new Error('parse failed');
    const initialDoc = parsedInitial.document;

    const initialMemos = [...initialDoc.nodes.values()].filter((n) => n.titleRaw === 'メモ');
    expect(initialMemos).toHaveLength(2);
    const [memoA0, memoB0] = initialMemos;
    if (!memoA0 || !memoB0) throw new Error('missing memos');
    expect(memoA0.headerLine).toBe(2);
    expect(memoB0.headerLine).toBe(5);

    const store = new DraftStore([], async () => true, 'dev-p1');
    const { entry: draftB } = await saveWithinLimits(store, {
      filePath: 'notes/p1.md',
      field: 'note',
      targetTitleRaw: memoB0.titleRaw,
      targetHeaderLine: memoB0.headerLine,
      targetOwnRangeHash: memoB0.ownRangeHash,
      targetAncestorPath: buildAncestorPath(initialDoc, memoB0),
      targetHadIdenticalSibling: hasIdenticalStructuralSibling(initialDoc, memoB0),
      baseContentHash: initialDoc.contentHash,
      text: 'B draft text',
    });

    // Insert 3 blank lines before ## A so A's メモ moves to line 5 (where B's メモ used to live!)
    const shiftedMd = [
      '# Root',
      '',
      '',
      '',
      '## A',
      '- メモ',
      '  A body',
      '## B',
      '- メモ',
      '  B body',
      '',
    ].join('\n');
    const parsedShifted = parseMarkdownToMap(shiftedMd, 'Root');
    if (parsedShifted.status !== 'ok') throw new Error('shifted parse failed');
    const shiftedDoc = parsedShifted.document;
    const shiftedMemos = [...shiftedDoc.nodes.values()].filter((n) => n.titleRaw === 'メモ');
    const [memoA1, memoB1] = shiftedMemos;
    if (!memoA1 || !memoB1) throw new Error('missing shifted memos');
    expect(memoA1.headerLine).toBe(5);
    expect(memoB1.headerLine).toBe(8);

    // Draft for B must still bind ONLY to B's メモ, never to A's メモ now sitting on line 5
    expect(resolveDraftTarget(shiftedDoc, draftB)).toEqual({
      status: 'matched',
      nodeId: memoB1.id,
    });
    expect(resolveDraftNodeId(shiftedDoc, draftB)).toBe(memoB1.id);

    // Saving A's メモ on line 5 must NOT delete B's draft
    await store.deleteMatchingDraft(
      'notes/p1.md',
      'note',
      'メモ',
      memoA1.headerLine,
      buildAncestorPath(shiftedDoc, memoA1),
    );
    expect(store.listDraftsForFile('notes/p1.md')).toHaveLength(1);
    expect(store.listDraftsForFile('notes/p1.md')[0]?.draftId).toBe(draftB.draftId);
  });

  it('fails closed as ambiguous when identical siblings under the same parent shift lines or legacy drafts lack structural identity', () => {
    // 1. Two identical empty "- メモ" under the same parent ## A, shifted by blank lines
    const beforeMd = '# Root\n## A\n- メモ\n- メモ\n';
    const afterMd = '# Root\n\n\n## A\n- メモ\n- メモ\n';
    const parsedBefore = parseMarkdownToMap(beforeMd, 'Root');
    const parsedAfter = parseMarkdownToMap(afterMd, 'Root');
    if (parsedBefore.status !== 'ok' || parsedAfter.status !== 'ok') {
      throw new Error('parse failed');
    }
    const secondBefore = [...parsedBefore.document.nodes.values()].filter(
      (n) => n.titleRaw === 'メモ',
    )[1];
    if (!secondBefore) throw new Error('missing second memo');

    const identicalSibDraft: DraftEntry = {
      draftId: 'd-same-parent',
      deviceId: 'dev',
      filePath: 'notes/dup.md',
      field: 'note',
      targetTitleRaw: 'メモ',
      targetHeaderLine: secondBefore.headerLine,
      targetOwnRangeHash: secondBefore.ownRangeHash,
      targetAncestorPath: buildAncestorPath(parsedBefore.document, secondBefore),
      baseContentHash: parsedBefore.document.contentHash,
      text: 'needs confirmation',
      savedAt: 1,
    };

    // Unchanged document matches by exact contentHash + headerLine
    expect(resolveDraftTarget(parsedBefore.document, identicalSibDraft)).toEqual({
      status: 'matched',
      nodeId: secondBefore.id,
    });

    // After blank lines shift positions, both siblings share ancestorPath & ownRangeHash -> MUST fail closed as ambiguous!
    const shiftedRes = resolveDraftTarget(parsedAfter.document, identicalSibDraft);
    expect(shiftedRes.status).toBe('ambiguous');
    if (shiftedRes.status === 'ambiguous') {
      expect(shiftedRes.candidateNodeIds).toHaveLength(2);
    }
    expect(resolveDraftNodeId(parsedAfter.document, identicalSibDraft)).toBeNull();

    // 2. Deleted topic with IDENTICAL empty raw text (same ownRangeHash!) under branch A
    //    must NOT auto-attach to surviving empty メモ under branch B (single or multi candidate)
    const onlyEmptyBMd = '# Root\n## B\n- メモ\n';
    const parsedOnlyEmptyB = parseMarkdownToMap(onlyEmptyBMd, 'Root');
    if (parsedOnlyEmptyB.status !== 'ok') throw new Error('parse failed');
    const survivingEmptyB = [...parsedOnlyEmptyB.document.nodes.values()].find(
      (n) => n.titleRaw === 'メモ',
    );
    if (!survivingEmptyB) throw new Error('missing surviving empty B');
    const draftForDeletedEmptyA: DraftEntry = {
      draftId: 'd-deleted-empty-a',
      deviceId: 'dev',
      filePath: 'notes/dup.md',
      field: 'note',
      targetTitleRaw: 'メモ',
      targetHeaderLine: 2,
      targetOwnRangeHash: survivingEmptyB.ownRangeHash, // Identical ownRangeHash!
      targetAncestorPath: ['Root', 'A'],
      baseContentHash: 'old-hash',
      text: 'A draft',
      savedAt: 1,
    };
    expect(resolveDraftTarget(parsedOnlyEmptyB.document, draftForDeletedEmptyA).status).toBe(
      'ambiguous',
    );
    expect(resolveDraftNodeId(parsedOnlyEmptyB.document, draftForDeletedEmptyA)).toBeNull();

    // Multi-candidate variant: A deleted, B (empty, same ownRangeHash) and C (non-empty) survive
    const survivingBCMd = '# Root\n## B\n- メモ\n## C\n- メモ\n  C body\n';
    const parsedBC = parseMarkdownToMap(survivingBCMd, 'Root');
    if (parsedBC.status !== 'ok') throw new Error('parse failed');
    expect(resolveDraftTarget(parsedBC.document, draftForDeletedEmptyA).status).toBe('ambiguous');
    expect(resolveDraftNodeId(parsedBC.document, draftForDeletedEmptyA)).toBeNull();

    // 3. Legacy draft without ancestorPath/ownRangeHash on duplicate titles -> ambiguous
    const legacy: DraftEntry = {
      draftId: 'd-legacy',
      deviceId: 'dev',
      filePath: 'notes/dup.md',
      field: 'title',
      targetTitleRaw: 'メモ',
      targetHeaderLine: 3,
      baseContentHash: 'stale-hash',
      text: 'x',
      savedAt: 1,
    };
    expect(resolveDraftTarget(parsedAfter.document, legacy).status).toBe('ambiguous');
    expect(resolveDraftNodeId(parsedAfter.document, legacy)).toBeNull();
  });

  it('fails closed when a same-parent duplicate sibling is renamed/deleted or target body changes externally', async () => {
    // 1. Codex P1 repro: two "メモ" under the same parent with distinct bodies; 2nd is renamed to "別名"
    const beforeMd = [
      '# Root',
      '## Parent',
      '- メモ',
      '  Body 1',
      '- メモ',
      '  Body 2',
      '',
    ].join('\n');
    const parsedBefore = parseMarkdownToMap(beforeMd, 'Root');
    if (parsedBefore.status !== 'ok') throw new Error('parse failed');
    const beforeMemos = [...parsedBefore.document.nodes.values()].filter(
      (n) => n.titleRaw === 'メモ',
    );
    expect(beforeMemos).toHaveLength(2);
    const [memo1Before, memo2Before] = beforeMemos;
    if (!memo1Before || !memo2Before) throw new Error('missing memos');
    expect(hasIdenticalStructuralSibling(parsedBefore.document, memo2Before)).toBe(false);

    const store = new DraftStore([], async () => true, 'dev-same-parent');
    const { entry: draft2 } = await saveWithinLimits(store, {
      filePath: 'notes/same-parent.md',
      field: 'note',
      targetTitleRaw: memo2Before.titleRaw,
      targetHeaderLine: memo2Before.headerLine,
      targetOwnRangeHash: memo2Before.ownRangeHash,
      targetAncestorPath: buildAncestorPath(parsedBefore.document, memo2Before),
      targetHadIdenticalSibling: hasIdenticalStructuralSibling(parsedBefore.document, memo2Before),
      baseContentHash: parsedBefore.document.contentHash,
      text: 'Draft for 2nd memo',
    });

    // Positive check: inserting blank lines above Parent (without touching either メモ) still uniquely matches 2nd メモ
    const blankShiftedMd = [
      '# Root',
      '',
      '',
      '## Parent',
      '- メモ',
      '  Body 1',
      '- メモ',
      '  Body 2',
      '',
    ].join('\n');
    const parsedBlankShifted = parseMarkdownToMap(blankShiftedMd, 'Root');
    if (parsedBlankShifted.status !== 'ok') throw new Error('parse failed');
    const shiftedMemo2 = [...parsedBlankShifted.document.nodes.values()].filter(
      (n) => n.titleRaw === 'メモ',
    )[1];
    if (!shiftedMemo2) throw new Error('missing shifted memo2');
    expect(resolveDraftTarget(parsedBlankShifted.document, draft2)).toEqual({
      status: 'matched',
      nodeId: shiftedMemo2.id,
    });

    // Rename 2nd メモ -> 別名 AND add blank lines so 1st メモ even shifts onto 2nd メモ's original headerLine (4)
    const renamedMd = [
      '# Root',
      '',
      '',
      '## Parent',
      '- メモ',
      '  Body 1',
      '- 別名',
      '  Body 2',
      '',
    ].join('\n');
    const parsedRenamed = parseMarkdownToMap(renamedMd, 'Root');
    if (parsedRenamed.status !== 'ok') throw new Error('parse failed');
    const survivingMemo1 = [...parsedRenamed.document.nodes.values()].find(
      (n) => n.titleRaw === 'メモ',
    );
    if (!survivingMemo1) throw new Error('missing surviving memo1');
    expect(survivingMemo1.headerLine).toBe(memo2Before.headerLine); // Same line 4!

    // MUST fail closed as ambiguous (never auto-fill into surviving 1st メモ!)
    expect(resolveDraftTarget(parsedRenamed.document, draft2)).toEqual({
      status: 'ambiguous',
      candidateNodeIds: [survivingMemo1.id],
    });
    expect(resolveDraftNodeId(parsedRenamed.document, draft2)).toBeNull();

    // Saving 1st メモ (even on the exact shifted line 4!) MUST NOT delete 2nd メモ's draft
    await store.deleteMatchingDraft(
      'notes/same-parent.md',
      'note',
      survivingMemo1.titleRaw,
      survivingMemo1.headerLine,
      buildAncestorPath(parsedRenamed.document, survivingMemo1),
      survivingMemo1.ownRangeHash,
      parsedRenamed.document.contentHash,
    );
    expect(store.listDraftsForFile('notes/same-parent.md')).toHaveLength(1);
    expect(store.listDraftsForFile('notes/same-parent.md')[0]?.draftId).toBe(draft2.draftId);

    // 2. Multi-branch variant: another branch B also has a メモ, while A's 2nd メモ is renamed
    const multiBranchRenamedMd = [
      '# Root',
      '## Parent',
      '- メモ',
      '  Body 1',
      '- 別名',
      '  Body 2',
      '## Other',
      '- メモ',
      '  Other body',
      '',
    ].join('\n');
    const parsedMultiRenamed = parseMarkdownToMap(multiBranchRenamedMd, 'Root');
    if (parsedMultiRenamed.status !== 'ok') throw new Error('parse failed');
    const parentMemo1 = [...parsedMultiRenamed.document.nodes.values()].find(
      (n) =>
        n.titleRaw === 'メモ' &&
        buildAncestorPath(parsedMultiRenamed.document, n).join('/') === 'Root/Parent',
    );
    if (!parentMemo1) throw new Error('missing parentMemo1');
    expect(resolveDraftTarget(parsedMultiRenamed.document, draft2)).toEqual({
      status: 'ambiguous',
      candidateNodeIds: [parentMemo1.id],
    });

    // 3. Identical EMPTY siblings under same parent (same ownRangeHash!): 2nd renamed -> still ambiguous!
    const emptyTwinBefore = '# Root\n## Parent\n- メモ\n- メモ\n';
    const parsedEmptyBefore = parseMarkdownToMap(emptyTwinBefore, 'Root');
    if (parsedEmptyBefore.status !== 'ok') throw new Error('parse failed');
    const emptySecond = [...parsedEmptyBefore.document.nodes.values()].filter(
      (n) => n.titleRaw === 'メモ',
    )[1];
    if (!emptySecond) throw new Error('missing emptySecond');
    expect(hasIdenticalStructuralSibling(parsedEmptyBefore.document, emptySecond)).toBe(true);

    const { entry: emptyDraft } = await saveWithinLimits(store, {
      filePath: 'notes/empty-twins.md',
      field: 'note',
      targetTitleRaw: emptySecond.titleRaw,
      targetHeaderLine: emptySecond.headerLine,
      targetOwnRangeHash: emptySecond.ownRangeHash,
      targetAncestorPath: buildAncestorPath(parsedEmptyBefore.document, emptySecond),
      targetHadIdenticalSibling: hasIdenticalStructuralSibling(
        parsedEmptyBefore.document,
        emptySecond,
      ),
      baseContentHash: parsedEmptyBefore.document.contentHash,
      text: 'Empty 2nd memo draft',
    });

    const emptyTwinAfter = '# Root\n\n## Parent\n- メモ\n- 別名\n';
    const parsedEmptyAfter = parseMarkdownToMap(emptyTwinAfter, 'Root');
    if (parsedEmptyAfter.status !== 'ok') throw new Error('parse failed');
    const emptySurviving = [...parsedEmptyAfter.document.nodes.values()].find(
      (n) => n.titleRaw === 'メモ',
    );
    if (!emptySurviving) throw new Error('missing emptySurviving');
    expect(emptySurviving.headerLine).toBe(emptySecond.headerLine); // Shifted onto line 3!
    expect(resolveDraftTarget(parsedEmptyAfter.document, emptyDraft)).toEqual({
      status: 'ambiguous',
      candidateNodeIds: [emptySurviving.id],
    });
    // Saving surviving empty メモ on shifted line 3 must NOT delete empty 2nd メモ's draft
    await store.deleteMatchingDraft(
      'notes/empty-twins.md',
      'note',
      emptySurviving.titleRaw,
      emptySurviving.headerLine,
      buildAncestorPath(parsedEmptyAfter.document, emptySurviving),
      emptySurviving.ownRangeHash,
      parsedEmptyAfter.document.contentHash,
    );
    expect(store.listDraftsForFile('notes/empty-twins.md')).toHaveLength(1);

    // 4. Target topic's own body externally modified -> fail closed to ambiguous (don't clobber external edit)
    const editedBefore = '# Root\n## Unique\nOriginal body\n';
    const editedAfter = '# Root\n## Unique\nExternally edited on mobile\n';
    const pEditBefore = parseMarkdownToMap(editedBefore, 'Root');
    const pEditAfter = parseMarkdownToMap(editedAfter, 'Root');
    if (pEditBefore.status !== 'ok' || pEditAfter.status !== 'ok') throw new Error('parse failed');
    const uniqueBefore = [...pEditBefore.document.nodes.values()].find(
      (n) => n.titleRaw === 'Unique',
    );
    const uniqueAfter = [...pEditAfter.document.nodes.values()].find(
      (n) => n.titleRaw === 'Unique',
    );
    if (!uniqueBefore || !uniqueAfter) throw new Error('missing unique');
    const uniqueDraft: DraftEntry = {
      draftId: 'd-unique-external',
      deviceId: 'dev',
      filePath: 'notes/u.md',
      field: 'note',
      targetTitleRaw: 'Unique',
      targetHeaderLine: uniqueBefore.headerLine,
      targetOwnRangeHash: uniqueBefore.ownRangeHash,
      targetAncestorPath: buildAncestorPath(pEditBefore.document, uniqueBefore),
      targetHadIdenticalSibling: false,
      baseContentHash: pEditBefore.document.contentHash,
      text: 'Stale draft',
      savedAt: 1,
    };
    expect(resolveDraftTarget(pEditAfter.document, uniqueDraft)).toEqual({
      status: 'ambiguous',
      candidateNodeIds: [uniqueAfter.id],
    });
  });

  it('fails closed on PR #6 legacy drafts missing targetHadIdenticalSibling after document changes', async () => {
    // Codex PR #7 follow-up P1 repro:
    // 1. PR #6 saved a draft on 2nd of two identical "メモ" siblings (so targetHadIdenticalSibling is undefined!)
    const beforeMd = [
      '# Root',
      '## Parent',
      '- メモ',
      '  Same body',
      '- メモ',
      '  Same body',
      '',
    ].join('\n');
    const parsedBefore = parseMarkdownToMap(beforeMd, 'Root');
    if (parsedBefore.status !== 'ok') throw new Error('parse failed');
    const beforeMemos = [...parsedBefore.document.nodes.values()].filter(
      (n) => n.titleRaw === 'メモ',
    );
    expect(beforeMemos).toHaveLength(2);
    const secondBefore = beforeMemos[1];
    if (!secondBefore) throw new Error('missing 2nd memo');

    const legacyPr6Draft: DraftEntry = {
      draftId: 'd-pr6-legacy',
      deviceId: 'dev-pr6',
      filePath: 'notes/pr6-upgrade.md',
      field: 'note',
      targetTitleRaw: secondBefore.titleRaw,
      targetHeaderLine: secondBefore.headerLine,
      targetOwnRangeHash: secondBefore.ownRangeHash,
      targetAncestorPath: buildAncestorPath(parsedBefore.document, secondBefore),
      // targetHadIdenticalSibling intentionally omitted (PR #6 schema!)
      baseContentHash: parsedBefore.document.contentHash,
      text: 'PR #6 draft for 2nd memo',
      savedAt: 1000,
    };

    // Unchanged document still matches the exact 2nd sibling cleanly by headerLine
    expect(resolveDraftTarget(parsedBefore.document, legacyPr6Draft)).toEqual({
      status: 'matched',
      nodeId: secondBefore.id,
    });

    // 2. Rename 2nd "メモ" -> "改名" (and shift 1st "メモ" onto 2nd's original headerLine 4!)
    const afterMd = [
      '# Root',
      '',
      '',
      '## Parent',
      '- メモ',
      '  Same body',
      '- 改名',
      '  Same body',
      '',
    ].join('\n');
    const parsedAfter = parseMarkdownToMap(afterMd, 'Root');
    if (parsedAfter.status !== 'ok') throw new Error('parse failed');
    const survivingFirst = [...parsedAfter.document.nodes.values()].find(
      (n) => n.titleRaw === 'メモ',
    );
    if (!survivingFirst) throw new Error('missing surviving 1st memo');
    expect(survivingFirst.headerLine).toBe(secondBefore.headerLine); // Same line 4!
    expect(survivingFirst.ownRangeHash).toBe(secondBefore.ownRangeHash); // Same ownRangeHash!

    // MUST fail closed to 'ambiguous' (never auto-fill into surviving 1st "メモ"!)
    expect(resolveDraftTarget(parsedAfter.document, legacyPr6Draft)).toEqual({
      status: 'ambiguous',
      candidateNodeIds: [survivingFirst.id],
    });
    expect(resolveDraftNodeId(parsedAfter.document, legacyPr6Draft)).toBeNull();

    // 3. Verify DraftStore upsert & deleteMatchingDraft also protect the PR #6 draft across changed doc!
    const store = new DraftStore([legacyPr6Draft], async () => true, 'dev-pr7');

    // Saving a new draft on surviving 1st "メモ" (even on shifted line 4!) must NOT overwrite PR #6 draft
    const { entry: firstNewDraft } = await saveWithinLimits(store, {
      filePath: 'notes/pr6-upgrade.md',
      field: 'note',
      targetTitleRaw: survivingFirst.titleRaw,
      targetHeaderLine: survivingFirst.headerLine,
      targetOwnRangeHash: survivingFirst.ownRangeHash,
      targetAncestorPath: buildAncestorPath(parsedAfter.document, survivingFirst),
      targetHadIdenticalSibling: hasIdenticalStructuralSibling(parsedAfter.document, survivingFirst),
      baseContentHash: parsedAfter.document.contentHash,
      text: 'New draft for 1st memo',
    });
    expect(firstNewDraft.draftId).not.toBe(legacyPr6Draft.draftId);
    expect(store.listDraftsForFile('notes/pr6-upgrade.md')).toHaveLength(2);

    // Committing surviving 1st "メモ" deletes ONLY 1st's new draft, leaving PR #6 draft untouched
    await store.deleteMatchingDraft(
      'notes/pr6-upgrade.md',
      'note',
      survivingFirst.titleRaw,
      survivingFirst.headerLine,
      buildAncestorPath(parsedAfter.document, survivingFirst),
      survivingFirst.ownRangeHash,
      parsedAfter.document.contentHash,
      hasIdenticalStructuralSibling(parsedAfter.document, survivingFirst),
    );
    expect(store.listDraftsForFile('notes/pr6-upgrade.md')).toHaveLength(1);
    expect(store.listDraftsForFile('notes/pr6-upgrade.md')[0]?.draftId).toBe(
      legacyPr6Draft.draftId,
    );

    // A second deleteMatchingDraft call on surviving 1st "メモ" still must NOT touch the PR #6 draft
    await store.deleteMatchingDraft(
      'notes/pr6-upgrade.md',
      'note',
      survivingFirst.titleRaw,
      survivingFirst.headerLine,
      buildAncestorPath(parsedAfter.document, survivingFirst),
      survivingFirst.ownRangeHash,
      parsedAfter.document.contentHash,
      hasIdenticalStructuralSibling(parsedAfter.document, survivingFirst),
    );
    expect(store.listDraftsForFile('notes/pr6-upgrade.md')).toHaveLength(1);
    expect(store.listDraftsForFile('notes/pr6-upgrade.md')[0]?.draftId).toBe(
      legacyPr6Draft.draftId,
    );
  });

  it('reports persistence failure and marks drafts unpersisted when storage is unwritable or throws', async () => {
    let allowWrite = false;
    const store = new DraftStore(
      [],
      async () => {
        if (!allowWrite) return false;
        return true;
      },
      'dev-unwritable',
    );

    const res1 = await saveWithinLimits(store, {
      filePath: 'notes/ro-data.md',
      field: 'title',
      targetTitleRaw: 'Item',
      targetHeaderLine: 1,
      targetOwnRangeHash: 'h1',
      targetAncestorPath: ['Root'],
      targetHadIdenticalSibling: false,
      baseContentHash: 'doc1',
      text: '# invalid title',
    });
    expect(res1.status).toBe('persist-failed');
    expect(store.isDraftPersisted(res1.entry.draftId)).toBe(false);
    expect(store.getUnpersistedDraftIds().has(res1.entry.draftId)).toBe(true);

    // A throwing persist handler also returns a persistence failure
    const throwingStore = new DraftStore(
      [],
      async () => {
        throw new Error('disk full');
      },
      'dev-throw',
    );
    const resThrow = await saveWithinLimits(throwingStore, {
      filePath: 'notes/ro-data.md',
      field: 'note',
      targetTitleRaw: 'Item',
      baseContentHash: 'doc1',
      text: 'unsaved note',
    });
    expect(resThrow.status).toBe('persist-failed');
    expect(throwingStore.isDraftPersisted(resThrow.entry.draftId)).toBe(false);

    // Once storage becomes writable again, a subsequent persist clears unpersisted markers
    allowWrite = true;
    const res2 = await saveWithinLimits(store, {
      filePath: 'notes/ro-data.md',
      field: 'note',
      targetTitleRaw: 'Item',
      baseContentHash: 'doc1',
      text: 'now persisted',
    });
    expect(res2.status).toBe('saved');
    expect(store.getUnpersistedDraftIds().size).toBe(0);
  });

  it('serializes concurrent saves and keeps newer failed draft marked unpersisted when an earlier save succeeds (PR #12 P2)', async () => {
    const writtenSnapshots: Array<readonly string[]> = [];
    const firstGate: { release: ((ok: boolean) => void) | null } = { release: null };
    let resolveStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let callCount = 0;

    const store = new DraftStore(
      [],
      async (snapshot) => {
        callCount += 1;
        if (callCount === 1) {
          const ok = await new Promise<boolean>((resolve) => {
            firstGate.release = resolve;
            resolveStarted();
          });
          if (ok) {
            writtenSnapshots.push(snapshot.map((d) => d.text));
          }
          return ok;
        }
        // Second serialized write (containing A + B) fails!
        return false;
      },
      'dev-concurrent',
    );

    const pA = saveWithinLimits(store, {
      filePath: 'notes/c.md',
      field: 'note',
      targetTitleRaw: 'A',
      baseContentHash: 'h1',
      text: 'Draft A',
    });
    const pB = saveWithinLimits(store, {
      filePath: 'notes/c.md',
      field: 'note',
      targetTitleRaw: 'B',
      baseContentHash: 'h1',
      text: 'Draft B',
    });

    await firstStarted;
    // Release first write (snapshot [A]) as successful; second write ([A, B]) runs next and fails
    expect(firstGate.release).not.toBeNull();
    firstGate.release?.(true);
    const [resA, resB] = await Promise.all([pA, pB]);

    expect(resA.status).toBe('saved');
    expect(resB.status).toBe('persist-failed');
    expect(writtenSnapshots).toEqual([['Draft A']]);
    expect(store.isDraftPersisted(resA.entry.draftId)).toBe(true);
    expect(store.isDraftPersisted(resB.entry.draftId)).toBe(false);
    expect(store.getUnpersistedDraftIds().has(resB.entry.draftId)).toBe(true);
    expect(store.getUnpersistedDraftIds().has(resA.entry.draftId)).toBe(false);
  });

  it('keeps the same draft marked unpersisted when v1 succeeds while a newer v2 update fails', async () => {
    const firstGate: { release: ((ok: boolean) => void) | null } = { release: null };
    let resolveStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let callCount = 0;

    const store = new DraftStore(
      [],
      async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<boolean>((resolve) => {
            firstGate.release = resolve;
            resolveStarted();
          });
        }
        return false;
      },
      'dev-same-draft',
    );

    const pV1 = saveWithinLimits(store, {
      filePath: 'notes/d.md',
      field: 'title',
      targetTitleRaw: 'Topic',
      targetHeaderLine: 2,
      baseContentHash: 'h1',
      text: 'v1',
    });
    const pV2 = saveWithinLimits(store, {
      filePath: 'notes/d.md',
      field: 'title',
      targetTitleRaw: 'Topic',
      targetHeaderLine: 2,
      baseContentHash: 'h1',
      text: 'v2',
    });

    await firstStarted;
    firstGate.release?.(true);
    const [resV1, resV2] = await Promise.all([pV1, pV2]);

    expect(resV1.entry.draftId).toBe(resV2.entry.draftId);
    expect(resV1.status).toBe('saved');
    expect(resV2.status).toBe('persist-failed');
    expect(store.isDraftPersisted(resV2.entry.draftId)).toBe(false);
    expect(store.getUnpersistedDraftIds().has(resV2.entry.draftId)).toBe(true);
  });

  it('tracks draft revisions so stale failures are detected and stale commits never delete newer drafts (PR #13 P1-2)', async () => {
    const firstGate: { release: ((ok: boolean) => void) | null } = { release: null };
    let resolveStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let callCount = 0;

    const store = new DraftStore(
      [],
      async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<boolean>((resolve) => {
            firstGate.release = resolve;
            resolveStarted();
          });
        }
        return false;
      },
      'dev-rev-guard',
    );

    const pV1 = saveWithinLimits(store, {
      filePath: 'notes/e.md',
      field: 'title',
      targetTitleRaw: 'Target',
      targetHeaderLine: 1,
      targetAncestorPath: ['Root'],
      targetOwnRangeHash: 'h-target',
      targetHadIdenticalSibling: false,
      baseContentHash: 'doc-h1',
      text: '# v1',
    });
    const pV2 = saveWithinLimits(store, {
      filePath: 'notes/e.md',
      field: 'title',
      targetTitleRaw: 'Target',
      targetHeaderLine: 1,
      targetAncestorPath: ['Root'],
      targetOwnRangeHash: 'h-target',
      targetHadIdenticalSibling: false,
      baseContentHash: 'doc-h1',
      text: '# v2 with additional text',
    });

    await firstStarted;
    firstGate.release?.(false);
    const [resV1, resV2] = await Promise.all([pV1, pV2]);

    expect(resV1.entry.draftId).toBe(resV2.entry.draftId);
    expect(resV2.draftRevision).toBeGreaterThan(resV1.draftRevision);
    // Stale # v1 save MUST NOT be considered the latest revision; # v2 MUST be latest.
    expect(store.isLatestDraftRevision(resV1.entry.draftId, resV1.draftRevision)).toBe(false);
    expect(store.isLatestDraftRevision(resV2.entry.draftId, resV2.draftRevision)).toBe(true);

    // Committing from a stale session (maxRevision/expectedRevision = resV1.draftRevision)
    // MUST NOT delete the newer # v2 draft!
    const deletedMatchingStale = await store.deleteMatchingDraft(
      'notes/e.md',
      'title',
      'Target',
      1,
      ['Root'],
      'h-target',
      'doc-h1',
      false,
      resV1.draftRevision,
    );
    const deletedDirectStale = await store.deleteDraft(resV1.entry.draftId, resV1.draftRevision);
    expect(deletedMatchingStale.status).toBe('noop');
    expect(deletedDirectStale.status).toBe('noop');
    expect(store.listDraftsForFile('notes/e.md').map((d) => d.text)).toEqual([
      '# v2 with additional text',
    ]);

    // The latest revision can be discarded, but storage is still unavailable.
    const deletedLatest = await store.deleteDraft(resV2.entry.draftId, resV2.draftRevision);
    expect(deletedLatest.status).toBe('persist-failed');
    expect(store.getPendingDeleteDrafts().map((d) => d.entry.text)).toEqual(['# v2 with additional text']);
    expect(store.listDraftsForFile('notes/e.md')).toHaveLength(0);
  });
});
