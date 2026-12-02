import { describe, expect, it } from 'vitest';
import type { MindMapDocument, TopicNode } from '../../src/core/model';
import { parseMarkdownToMap } from '../../src/core/parser';
import type { PatchGuard } from '../../src/core/patch/commands';
import { FileCoordinator } from '../../src/sync/FileCoordinator';
import type { ObsidianHostPort } from '../../src/sync/ports';

class InMemoryHost implements ObsidianHostPort {
  readonly files = new Map<string, string>();
  editorState: 'clean' | 'dirty' | 'unknown' | 'throw' = 'clean';
  editorStateInsideProcess: 'clean' | 'dirty' | 'unknown' | 'throw' | null = null;
  externalTextInsideProcess: string | null = null;
  processCalls = 0;
  writes = 0;
  processDelayMs = 0;
  failNextIo = false;

  async readFile(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) {
      throw new Error(`Missing file ${path}`);
    }
    return content;
  }

  async processFile(path: string, transform: (current: string) => string): Promise<void> {
    this.processCalls += 1;
    if (this.processDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.processDelayMs));
    }
    if (this.editorStateInsideProcess !== null) {
      this.editorState = this.editorStateInsideProcess;
      this.editorStateInsideProcess = null;
    }
    if (this.failNextIo) {
      this.failNextIo = false;
      throw new Error('Disk write failed');
    }
    if (this.externalTextInsideProcess !== null) {
      this.files.set(path, this.externalTextInsideProcess);
      this.externalTextInsideProcess = null;
    }
    const current = this.files.get(path);
    if (current === undefined) {
      throw new Error(`Missing file ${path}`);
    }
    const next = transform(current);
    this.files.set(path, next);
    this.writes += 1;
  }

  inspectOpenMarkdownEditors(
    _path: string,
  ): { readonly state: 'clean' } | { readonly state: 'dirty' } | { readonly state: 'unknown' } {
    if (this.editorState === 'throw') {
      throw new Error('Workspace inspection unavailable');
    }
    return { state: this.editorState };
  }

  async revealSourceLine(_path: string, _line: number): Promise<void> {
    // No-op in memory mock
  }

  async openLink(_sourcePath: string, _linkText: string, _newTab: boolean): Promise<void> {
    // No-op in memory mock
  }
}

function parseOk(md: string): MindMapDocument {
  const res = parseMarkdownToMap(md, 'Note');
  if (res.status !== 'ok') throw new Error('Parse failed');
  return res.document;
}

function findNode(doc: MindMapDocument, title: string): TopicNode {
  const node = [...doc.nodes.values()].find((n) => n.titleRaw === title);
  if (!node) throw new Error(`Missing node ${title}`);
  return node;
}

function guardFor(doc: MindMapDocument, node: TopicNode): PatchGuard {
  return {
    expectedContentHash: doc.contentHash,
    targetNodeId: node.id,
    expectedTitleRaw: node.titleRaw,
    expectedOwnRangeHash: node.ownRangeHash,
  };
}

describe('FileCoordinator', () => {
  it.each([
    { maxInactiveHistoryFiles: 1 },
    { maxTotalInactiveHistoryChars: 8 },
  ])('evicts whole inactive histories including redo and preserves pinned renames: %o', async options => {
    const host = new InMemoryHost();
    const coordinator = new FileCoordinator(host, options);
    const paths = ['open.md', 'older.md', 'recent.md'];
    coordinator.setPinnedFiles(new Set(paths));
    const doc = parseOk('# A\n');
    for (const path of paths) {
      host.files.set(path, '# A\n');
      const edit = await coordinator.dispatchForFile(path, 'Note', {
        type: 'rename', guard: guardFor(doc, findNode(doc, 'A')), newTitle: 'B',
      });
      expect(edit.accepted).toBe(true);
    }
    expect((await coordinator.undoForFile('older.md', 'Note')).accepted).toBe(true);
    coordinator.touchFile('recent.md');
    coordinator.setPinnedFiles(new Set(['open.md']));
    expect(coordinator.getHistoryStatus('older.md').canRedo).toBe(false);
    expect(host.files.get('older.md')).toBe('# A\n');
    expect(coordinator.getHistoryStatus('recent.md').canUndo).toBe(true);

    host.files.set('renamed.md', host.files.get('open.md')!);
    host.files.delete('open.md');
    coordinator.renameHistoryPath('open.md', 'renamed.md');
    expect((await coordinator.undoForFile('renamed.md', 'Note')).accepted).toBe(true);
    expect(coordinator.getHistoryStatus('recent.md').canUndo).toBe(true);
  });

  it('applies sequential rename, insertChild, and insertSibling edits through processFile', async () => {
    const host = new InMemoryHost();
    const path = 'notes/demo.md';
    host.files.set(path, '# Root\n## Branch A\n');
    const coordinator = new FileCoordinator(host);

    const doc1 = parseOk(host.files.get(path) ?? '');
    const branchA = findNode(doc1, 'Branch A');

    const step1 = await coordinator.dispatchForFile(path, 'demo', {
      type: 'rename',
      guard: guardFor(doc1, branchA),
      newTitle: 'Branch Alpha',
    });
    expect(step1.accepted).toBe(true);
    expect(host.files.get(path)).toBe('# Root\n## Branch Alpha\n');
    if (!step1.nextDocument || !step1.focusNodeId) return;

    const alpha = step1.nextDocument.nodes.get(step1.focusNodeId);
    if (!alpha) return;
    const step2 = await coordinator.dispatchForFile(path, 'demo', {
      type: 'insertChild',
      guard: guardFor(step1.nextDocument, alpha),
      title: 'Child 1',
    });
    expect(step2.accepted).toBe(true);
    expect(host.files.get(path)).toBe('# Root\n## Branch Alpha\n- Child 1\n');
    if (!step2.nextDocument || !step2.focusNodeId) return;

    const child1 = step2.nextDocument.nodes.get(step2.focusNodeId);
    if (!child1) return;
    const step3 = await coordinator.dispatchForFile(path, 'demo', {
      type: 'insertSibling',
      guard: guardFor(step2.nextDocument, child1),
      title: 'Child 2',
      placement: 'after',
    });
    expect(step3.accepted).toBe(true);
    expect(host.files.get(path)).toBe('# Root\n## Branch Alpha\n- Child 1\n- Child 2\n');
  });

  it('blocks writes fail-closed when an open Markdown editor is dirty, unknown, or throws', async () => {
    const host = new InMemoryHost();
    const path = 'notes/dirty.md';
    host.files.set(path, '# Root\n- A\n');
    const coordinator = new FileCoordinator(host);
    const doc = parseOk(host.files.get(path) ?? '');
    const nodeA = findNode(doc, 'A');

    host.editorState = 'dirty';
    const dirtyRes = await coordinator.dispatchForFile(path, 'dirty', {
      type: 'rename',
      guard: guardFor(doc, nodeA),
      newTitle: 'B',
    });
    expect(dirtyRes.accepted).toBe(false);
    expect(dirtyRes.rejectCode).toBe('editor-dirty');
    expect(host.processCalls).toBe(0);

    host.editorState = 'unknown';
    const unknownRes = await coordinator.dispatchForFile(path, 'dirty', {
      type: 'rename',
      guard: guardFor(doc, nodeA),
      newTitle: 'B',
    });
    expect(unknownRes.accepted).toBe(false);
    expect(unknownRes.rejectCode).toBe('editor-state-unknown');
    expect(host.processCalls).toBe(0);

    host.editorState = 'throw';
    const throwRes = await coordinator.dispatchForFile(path, 'dirty', {
      type: 'rename',
      guard: guardFor(doc, nodeA),
      newTitle: 'B',
    });
    expect(throwRes.accepted).toBe(false);
    expect(throwRes.rejectCode).toBe('editor-state-unknown');
    expect(host.processCalls).toBe(0);
  });

  it('rejects stale CAS edits without overwriting external disk changes', async () => {
    const host = new InMemoryHost();
    const path = 'notes/cas.md';
    host.files.set(path, '# Root\n- Original\n');
    const coordinator = new FileCoordinator(host);
    const staleDoc = parseOk(host.files.get(path) ?? '');
    const originalNode = findNode(staleDoc, 'Original');

    // Simulate external edit before write runs
    host.files.set(path, '# Root\n- Externally Edited\n');

    const outcome = await coordinator.dispatchForFile(path, 'cas', {
      type: 'rename',
      guard: guardFor(staleDoc, originalNode),
      newTitle: 'My Edit',
    });

    expect(outcome.accepted).toBe(false);
    expect(outcome.rejectCode).toBe('stale-target');
    expect(host.files.get(path)).toBe('# Root\n- Externally Edited\n');
  });

  it.each([
    { from: 'LF', to: 'CRLF', original: '\n', changed: '\r\n' },
    { from: 'CRLF', to: 'LF', original: '\r\n', changed: '\n' },
  ])('aborts the drag when the process callback sees $to instead of $from', async ({ original, changed }) => {
    const host = new InMemoryHost();
    const path = 'drag.md';
    const lines = ['# Root', '## A', '## B', ''];
    const raw = lines.join(original);
    const external = lines.join(changed);
    host.files.set(path, raw);
    host.externalTextInsideProcess = external;
    const doc = parseOk(raw);
    const coordinator = new FileCoordinator(host);

    const result = await coordinator.dispatchForFile(path, 'drag', {
      type: 'reparent',
      guard: guardFor(doc, findNode(doc, 'B')),
      expectedRawText: raw,
      targetParentId: doc.rootId,
      index: 0,
    });

    expect(result).toMatchObject({ accepted: false, rejectCode: 'stale-target' });
    expect(host.processCalls).toBe(1);
    expect(host.writes).toBe(0);
    expect(host.files.get(path)).toBe(external);
    expect(coordinator.getHistoryStatus(path).undoCount).toBe(0);
  });

  it.each([
    { action: 'reorder', parent: 'Root', expected: ['# Root', '## B', '## A', ''] },
    { action: 'change parent', parent: 'A', expected: ['# Root', '## A', '### B', ''] },
  ])('writes once for a drag ($action) and restores the exact Markdown on Undo', async ({ parent, expected }) => {
    const host = new InMemoryHost();
    const path = 'drag.md';
    const raw = '# Root\r\n## A\r\n## B\r\n';
    host.files.set(path, raw);
    const doc = parseOk(raw);
    const coordinator = new FileCoordinator(host);

    const result = await coordinator.dispatchForFile(path, 'drag', {
      type: 'reparent',
      guard: guardFor(doc, findNode(doc, 'B')),
      expectedRawText: raw,
      targetParentId: findNode(doc, parent).id,
      index: 0,
    });

    expect(result.accepted).toBe(true);
    expect(host.writes).toBe(1);
    expect(host.files.get(path)).toBe(expected.join('\r\n'));
    const undo = await coordinator.undoForFile(path, 'drag');
    expect(undo.accepted).toBe(true);
    expect(host.writes).toBe(2);
    expect(host.files.get(path)).toBe(raw);
    expect(coordinator.getHistoryStatus(path).undoCount).toBe(0);
  });

  it('serializes concurrent writes to the same file and rejects the second stale command safely', async () => {
    const host = new InMemoryHost();
    const path = 'notes/concurrent.md';
    host.files.set(path, '# Root\n- Item\n');
    host.processDelayMs = 15;
    const coordinator = new FileCoordinator(host);
    const doc = parseOk(host.files.get(path) ?? '');
    const item = findNode(doc, 'Item');
    const sharedGuard = guardFor(doc, item);

    const [first, second] = await Promise.all([
      coordinator.dispatchForFile(path, 'concurrent', {
        type: 'rename',
        guard: sharedGuard,
        newTitle: 'Winner',
      }),
      coordinator.dispatchForFile(path, 'concurrent', {
        type: 'rename',
        guard: sharedGuard,
        newTitle: 'Loser',
      }),
    ]);

    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(false);
    expect(second.rejectCode).toBe('stale-target');
    expect(host.files.get(path)).toBe('# Root\n- Winner\n');
  });

  it('recovers the queue cleanly after a transient I/O error', async () => {
    const host = new InMemoryHost();
    const path = 'notes/io.md';
    host.files.set(path, '# Root\n- Item\n');
    const coordinator = new FileCoordinator(host);
    const doc = parseOk(host.files.get(path) ?? '');
    const item = findNode(doc, 'Item');

    host.failNextIo = true;
    const failed = await coordinator.dispatchForFile(path, 'io', {
      type: 'rename',
      guard: guardFor(doc, item),
      newTitle: 'Retry Me',
    });
    expect(failed.accepted).toBe(false);
    expect(failed.rejectCode).toBe('io-error');

    const recovered = await coordinator.dispatchForFile(path, 'io', {
      type: 'rename',
      guard: guardFor(doc, item),
      newTitle: 'Succeeded',
    });
    expect(recovered.accepted).toBe(true);
    expect(host.files.get(path)).toBe('# Root\n- Succeeded\n');
  });

  it('aborts inside processFile when a Markdown editor becomes dirty after pre-check (P1-2 regression)', async () => {
    const host = new InMemoryHost();
    const path = 'notes/race-dirty.md';
    host.files.set(path, '# Root\n- Original\n');
    host.processDelayMs = 10;
    host.editorState = 'clean';
    host.editorStateInsideProcess = 'dirty';

    const coordinator = new FileCoordinator(host);
    const doc = parseOk(host.files.get(path) ?? '');
    const original = findNode(doc, 'Original');

    const outcome = await coordinator.dispatchForFile(path, 'race-dirty', {
      type: 'rename',
      guard: guardFor(doc, original),
      newTitle: 'Should Not Write',
    });

    expect(outcome.accepted).toBe(false);
    expect(outcome.rejectCode).toBe('editor-dirty');
    expect(host.files.get(path)).toBe('# Root\n- Original\n');
  });

  it('supports multi-step Undo and Redo including restoring deleted branches with unmapped blocks', async () => {
    const host = new InMemoryHost();
    const path = 'notes/undo.md';
    const initial = ['# Root', '## Branch A', '```ts', 'const x = 1;', '```', '## Branch B', ''].join('\n');
    host.files.set(path, initial);
    const coordinator = new FileCoordinator(host);

    expect(coordinator.getHistoryStatus(path)).toEqual({
      canUndo: false,
      canRedo: false,
      undoCount: 0,
      redoCount: 0,
    });
    const emptyUndo = await coordinator.undoForFile(path, 'undo');
    expect(emptyUndo.accepted).toBe(false);
    expect(emptyUndo.rejectCode).toBe('nothing-to-undo');

    const doc1 = parseOk(initial);
    const branchA = findNode(doc1, 'Branch A');
    const step1 = await coordinator.dispatchForFile(path, 'undo', {
      type: 'deleteBranch',
      guard: guardFor(doc1, branchA),
      confirmedUnmapped: true,
    });
    expect(step1.accepted).toBe(true);
    expect(host.files.get(path)).toBe('# Root\n## Branch B\n');
    expect(coordinator.getHistoryStatus(path).undoCount).toBe(1);

    // Step 2: rename Branch B
    if (!step1.nextDocument) return;
    const branchB = findNode(step1.nextDocument, 'Branch B');
    const step2 = await coordinator.dispatchForFile(path, 'undo', {
      type: 'rename',
      guard: guardFor(step1.nextDocument, branchB),
      newTitle: 'Branch Beta',
    });
    expect(step2.accepted).toBe(true);
    expect(host.files.get(path)).toBe('# Root\n## Branch Beta\n');
    expect(coordinator.getHistoryStatus(path).undoCount).toBe(2);

    // Undo step 2 -> Branch B
    const undo2 = await coordinator.undoForFile(path, 'undo');
    expect(undo2.accepted).toBe(true);
    expect(host.files.get(path)).toBe('# Root\n## Branch B\n');
    expect(coordinator.getHistoryStatus(path)).toEqual({
      canUndo: true,
      canRedo: true,
      undoCount: 1,
      redoCount: 1,
    });

    // Undo step 1 -> full Branch A + fenced code restored byte-for-byte
    const undo1 = await coordinator.undoForFile(path, 'undo');
    expect(undo1.accepted).toBe(true);
    expect(host.files.get(path)).toBe(initial);
    expect(undo1.nextDocument?.nodes.get(undo1.focusNodeId ?? '')?.titleRaw).toBe('Branch A');

    // Redo step 1 -> deletes Branch A again
    const redo1 = await coordinator.redoForFile(path, 'undo');
    expect(redo1.accepted).toBe(true);
    expect(host.files.get(path)).toBe('# Root\n## Branch B\n');

    // New edit clears redo stack
    if (!redo1.nextDocument) return;
    const bAgain = findNode(redo1.nextDocument, 'Branch B');
    const step3 = await coordinator.dispatchForFile(path, 'undo', {
      type: 'rename',
      guard: guardFor(redo1.nextDocument, bAgain),
      newTitle: 'Branch Fresh',
    });
    expect(step3.accepted).toBe(true);
    expect(coordinator.getHistoryStatus(path).canRedo).toBe(false);
    const emptyRedo = await coordinator.redoForFile(path, 'undo');
    expect(emptyRedo.accepted).toBe(false);
    expect(emptyRedo.rejectCode).toBe('nothing-to-redo');
  });

  it('aborts Undo/Redo fail-closed on external modification (CAS) and on dirty Markdown editor', async () => {
    const host = new InMemoryHost();
    const path = 'notes/undo-cas.md';
    host.files.set(path, '# Root\n- A\n');
    const coordinator = new FileCoordinator(host);
    const doc = parseOk(host.files.get(path) ?? '');
    const nodeA = findNode(doc, 'A');

    const edited = await coordinator.dispatchForFile(path, 'undo-cas', {
      type: 'rename',
      guard: guardFor(doc, nodeA),
      newTitle: 'B',
    });
    expect(edited.accepted).toBe(true);

    // Dirty editor blocks undo without dropping history
    host.editorState = 'dirty';
    const dirtyUndo = await coordinator.undoForFile(path, 'undo-cas');
    expect(dirtyUndo.accepted).toBe(false);
    expect(dirtyUndo.rejectCode).toBe('editor-dirty');
    expect(coordinator.getHistoryStatus(path).canUndo).toBe(true);
    host.editorState = 'clean';

    // External modification causes CAS stale rejection and clears diverged history
    host.files.set(path, '# Root\n- External\n');
    const staleUndo = await coordinator.undoForFile(path, 'undo-cas');
    expect(staleUndo.accepted).toBe(false);
    expect(staleUndo.rejectCode).toBe('stale-target');
    expect(host.files.get(path)).toBe('# Root\n- External\n');
    expect(coordinator.getHistoryStatus(path).canUndo).toBe(false);
  });

  it('caps history length and migrates/clears history on file rename and delete', async () => {
    const host = new InMemoryHost();
    const oldPath = 'notes/old.md';
    const newPath = 'notes/new.md';
    host.files.set(oldPath, '# Root\n- V0\n');
    const coordinator = new FileCoordinator(host, { maxHistoryEntries: 2 });

    let currentDoc = parseOk(host.files.get(oldPath) ?? '');
    for (const nextTitle of ['V1', 'V2', 'V3']) {
      const node = [...currentDoc.nodes.values()].find((n) => n.kind === 'list-item');
      if (!node) throw new Error('missing node');
      const res = await coordinator.dispatchForFile(oldPath, 'old', {
        type: 'rename',
        guard: guardFor(currentDoc, node),
        newTitle: nextTitle,
      });
      expect(res.accepted).toBe(true);
      if (!res.nextDocument) return;
      currentDoc = res.nextDocument;
    }

    expect(coordinator.getHistoryStatus(oldPath).undoCount).toBe(2);

    // Rename path migrates history
    host.files.set(newPath, host.files.get(oldPath) ?? '');
    host.files.delete(oldPath);
    coordinator.renameHistoryPath(oldPath, newPath);
    expect(coordinator.getHistoryStatus(oldPath).canUndo).toBe(false);
    expect(coordinator.getHistoryStatus(newPath).undoCount).toBe(2);

    const undoRenamed = await coordinator.undoForFile(newPath, 'new');
    expect(undoRenamed.accepted).toBe(true);
    expect(host.files.get(newPath)).toBe('# Root\n- V2\n');

    coordinator.clearHistory(newPath);
    expect(coordinator.getHistoryStatus(newPath).canUndo).toBe(false);
  });
});
