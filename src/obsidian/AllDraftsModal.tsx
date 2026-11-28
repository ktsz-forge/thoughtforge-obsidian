import { Modal, Notice, type App } from 'obsidian';
import { useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DraftEntry } from '../core/model';
import type { Messages } from '../i18n';
import type { DeleteDraftResult, DraftStore, SaveDraftInput, SaveDraftResult } from '../sync/DraftStore';

type DraftStatus = 'saved' | 'unpersisted' | 'pending' | 'rescue' | 'concurrentRescue';

interface DraftRowProps {
  readonly input: DraftEntry | SaveDraftInput;
  readonly status: DraftStatus;
  readonly messages: Messages;
  readonly onRetainEdit?: (text: string) => void;
  readonly onRetry?: (text: string) => Promise<void>;
  readonly onDiscard?: () => Promise<void>;
}

function DraftRow({ input, status, messages, onRetainEdit, onRetry, onDiscard }: DraftRowProps) {
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const retainUnsubmittedEdit = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    // Revisions replace rows. Retain the edit after React's commit so the store can notify listeners.
    if (retainUnsubmittedEdit.current) queueMicrotask(retainUnsubmittedEdit.current);
  }, []);
  const field = input.field === 'title' ? messages.popover.draftFieldTitle : messages.popover.draftFieldNote;
  const target = [...(input.targetAncestorPath ?? []), input.targetTitleRaw].join(' › ');
  const editable = status === 'rescue' || status === 'concurrentRescue';

  const run = async (action: () => Promise<void>, errorMessage: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    retainUnsubmittedEdit.current = null;
    setBusy(true);
    try {
      await action();
    } catch {
      new Notice(errorMessage);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const copy = async () => {
    const area = textRef.current;
    if (!area) return;
    try {
      const clipboard = area.ownerDocument.defaultView?.navigator.clipboard;
      if (!clipboard) throw new Error('clipboard-unavailable');
      await clipboard.writeText(area.value);
      new Notice(messages.edit.draftCopiedNotice);
    } catch {
      area.focus();
      area.select();
      new Notice(messages.allDrafts.copyFailed);
    }
  };

  return (
    <section className="ito-all-drafts-row" data-status={status} aria-label={input.filePath}>
      <strong className="ito-all-drafts-path">{input.filePath}</strong>
      <div className="ito-all-drafts-meta">
        {field} · {target}
        {input.targetHeaderLine !== undefined && ` · ${messages.popover.draftSavedContextLine} ${input.targetHeaderLine + 1}`}
        {' · '}{messages.allDrafts[status]}
      </div>
      <textarea
        ref={textRef}
        aria-label={`${input.filePath} · ${target} · ${field}`}
        defaultValue={input.text}
        onChange={onRetainEdit && ((event) => {
          const edited = event.currentTarget.value;
          retainUnsubmittedEdit.current = edited === input.text ? null : () => onRetainEdit(edited);
        })}
        rows={2}
        readOnly={!editable || busy}
      />
      <div className="ito-all-drafts-actions">
        <button type="button" className="ito-all-drafts-copy" onClick={() => void copy()}>
          {messages.popover.draftCopyButton}
        </button>
        {onRetry && (
          <button
            type="button"
            className="ito-all-drafts-retry"
            disabled={busy}
            onClick={() => void run(
              () => onRetry(textRef.current?.value ?? input.text),
              status === 'pending' ? messages.allDrafts.deleteFailed : messages.edit.draftPersistFailedNotice,
            )}
          >
            {status === 'pending' ? messages.allDrafts.retryDiscard : messages.allDrafts.retrySave}
          </button>
        )}
        {onDiscard && (
          <button
            type="button"
            className="ito-all-drafts-discard"
            disabled={busy}
            onClick={() => void run(onDiscard, messages.allDrafts.deleteFailed)}
          >
            {messages.popover.draftDiscardButton}
          </button>
        )}
      </div>
    </section>
  );
}

export class AllDraftsModal extends Modal {
  private root: Root | null = null;
  private unsubscribe?: () => void;

  constructor(app: App, private readonly store: DraftStore, private readonly messages: Messages) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(this.messages.allDrafts.title);
    this.contentEl.addClass('ito-all-drafts');
    this.root = createRoot(this.contentEl);
    this.unsubscribe = this.store.subscribe(() => this.renderRows());
    this.renderRows();
  }

  onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.root?.unmount();
    this.root = null;
    this.contentEl.empty();
  }

  private showDeleteResult(result: DeleteDraftResult): void {
    if (result.status === 'persist-failed') new Notice(this.messages.allDrafts.deleteFailed);
    if (result.status === 'noop') new Notice(this.messages.allDrafts.superseded);
  }

  private showSaveResult(result: SaveDraftResult | null): void {
    if (!result) {
      new Notice(this.messages.allDrafts.superseded);
    } else if (result.status === 'over-limit') {
      if (!this.store.isCurrentRescue(result.rescue)) return;
      new Notice(result.reason === 'text-too-long' ? this.messages.allDrafts.textTooLong : this.messages.allDrafts.tooManyDrafts);
    } else if (this.store.isLatestDraftRevision(result.entry.draftId, result.draftRevision)) {
      new Notice(result.status === 'saved' ? this.messages.allDrafts.saveSuccess : this.messages.edit.draftPersistFailedNotice);
    }
  }

  private renderRows(): void {
    const { store, messages } = this;
    const drafts = store.getAllDrafts();
    const unpersisted = store.getUnpersistedDraftIds();
    const pending = store.getPendingDeleteDrafts();
    const rescues = store.getRescues();

    this.root?.render(
      <>
        {drafts.length + pending.length + rescues.length === 0 && <p>{messages.allDrafts.empty}</p>}
        {(unpersisted.size > 0 || rescues.length > 0) && <p>{messages.allDrafts.sessionOnly}</p>}
        {rescues.map((rescue) => (
          <DraftRow
            key={`${rescue.rescueId}:${rescue.revision}`}
            input={rescue.input}
            status={rescue.reason === 'concurrent-edit' ? 'concurrentRescue' : 'rescue'}
            messages={messages}
            onRetainEdit={(text) => { store.retainRescueEdit(rescue, rescue.input, text); }}
            onRetry={async (text) => {
              if (!store.isCurrentRescue(rescue)) store.retainRescueEdit(rescue, rescue.input, text);
              this.showSaveResult(await store.retryRescue(rescue, text));
            }}
            onDiscard={async () => this.showDeleteResult(store.discardRescue(rescue))}
          />
        ))}
        {pending.map(({ entry, deletedAtRev }) => (
          <DraftRow
            key={`pending:${entry.draftId}:${deletedAtRev}`}
            input={entry}
            status="pending"
            messages={messages}
            onRetry={async () => this.showDeleteResult(await store.retryDiscardDraft(entry.draftId, deletedAtRev))}
          />
        ))}
        {drafts.map((entry) => {
          const revision = store.getDraftRevision(entry.draftId);
          if (revision === undefined) return null;
          const isUnpersisted = unpersisted.has(entry.draftId);
          return (
            <DraftRow
              key={`${entry.draftId}:${revision}`}
              input={entry}
              status={isUnpersisted ? 'unpersisted' : 'saved'}
              messages={messages}
              onRetry={isUnpersisted
                ? async () => this.showSaveResult(await store.retryDraft(entry.draftId, revision))
                : undefined}
              onDiscard={async () => this.showDeleteResult(await store.deleteDraft(entry.draftId, revision))}
            />
          );
        })}
      </>,
    );
  }
}
