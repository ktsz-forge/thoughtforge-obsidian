import { Notice, Plugin, TFile, moment } from 'obsidian';
import {
  DEFAULT_PLUGIN_DATA,
  DEFAULT_PLUGIN_SETTINGS,
  type DraftEntry,
  type PluginDataV1,
  type PluginSettings,
} from './core/model';
import { getMessages, type Messages } from './i18n';
import { isSafeVaultImagePath } from './core/view/imageEmbeds';
import { registerPluginCommands } from './obsidian/commands';
import { MINDMAP_VIEW_TYPE, MindMapView } from './obsidian/MindMapView';
import { ObsidianHostAdapter } from './obsidian/ObsidianHostAdapter';
import { ObsidianMetadataProvider } from './obsidian/ObsidianMetadataProvider';
import { MindMapSettingTab } from './obsidian/settingsTab';
import { DraftStore } from './sync/DraftStore';
import { FileCoordinator } from './sync/FileCoordinator';

function isValidDraftEntry(value: unknown): value is DraftEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry['draftId'] === 'string' &&
    typeof entry['deviceId'] === 'string' &&
    typeof entry['filePath'] === 'string' &&
    (entry['field'] === 'title' || entry['field'] === 'note') &&
    typeof entry['targetTitleRaw'] === 'string' &&
    (entry['targetHeaderLine'] === undefined || typeof entry['targetHeaderLine'] === 'number') &&
    (entry['targetOwnRangeHash'] === undefined ||
      typeof entry['targetOwnRangeHash'] === 'string') &&
    (entry['targetAncestorPath'] === undefined ||
      (Array.isArray(entry['targetAncestorPath']) &&
        entry['targetAncestorPath'].every((seg) => typeof seg === 'string'))) &&
    (entry['targetHadIdenticalSibling'] === undefined ||
      typeof entry['targetHadIdenticalSibling'] === 'boolean') &&
    typeof entry['baseContentHash'] === 'string' &&
    typeof entry['text'] === 'string' &&
    typeof entry['savedAt'] === 'number'
  );
}

function parseStoredPluginData(raw: unknown): {
  readonly data: PluginDataV1;
  readonly writable: boolean;
} {
  if (raw === null || raw === undefined) {
    return { data: DEFAULT_PLUGIN_DATA, writable: true };
  }
  if (typeof raw !== 'object') {
    return { data: DEFAULT_PLUGIN_DATA, writable: false };
  }
  const obj = raw as Record<string, unknown>;
  if (obj['schemaVersion'] !== 1) {
    // Preserve unknown/future schema versions without overwriting data.json.
    return { data: DEFAULT_PLUGIN_DATA, writable: false };
  }
  const rawSettings =
    typeof obj['settings'] === 'object' && obj['settings'] !== null
      ? (obj['settings'] as Partial<PluginSettings>)
      : {};

  const mergedSettings: PluginSettings = {
    themeMode:
      rawSettings.themeMode === 'light' ||
      rawSettings.themeMode === 'dark-solarized' ||
      rawSettings.themeMode === 'auto'
        ? rawSettings.themeMode
        : DEFAULT_PLUGIN_SETTINGS.themeMode,
    rainbowBranches:
      typeof rawSettings.rainbowBranches === 'boolean'
        ? rawSettings.rainbowBranches
        : DEFAULT_PLUGIN_SETTINGS.rainbowBranches,
    imeGuardWindowMs:
      typeof rawSettings.imeGuardWindowMs === 'number' &&
      rawSettings.imeGuardWindowMs >= 50 &&
      rawSettings.imeGuardWindowMs <= 1000
        ? rawSettings.imeGuardWindowMs
        : DEFAULT_PLUGIN_SETTINGS.imeGuardWindowMs,
    defaultOpenMode:
      rawSettings.defaultOpenMode === 'new-tab' || rawSettings.defaultOpenMode === 'split'
        ? rawSettings.defaultOpenMode
        : DEFAULT_PLUGIN_SETTINGS.defaultOpenMode,
    layoutMode:
      rawSettings.layoutMode === 'balanced' ||
      rawSettings.layoutMode === 'right' ||
      rawSettings.layoutMode === 'org-chart'
        ? rawSettings.layoutMode
        : DEFAULT_PLUGIN_SETTINGS.layoutMode,
    colorStyle:
      rawSettings.colorStyle === 'pastel-fill' ||
      rawSettings.colorStyle === 'wireframe' ||
      rawSettings.colorStyle === 'monochrome'
        ? rawSettings.colorStyle
        : DEFAULT_PLUGIN_SETTINGS.colorStyle,
    edgeStyle:
      rawSettings.edgeStyle === 'tapered' ||
      rawSettings.edgeStyle === 'curved' ||
      rawSettings.edgeStyle === 'orthogonal'
        ? rawSettings.edgeStyle
        : DEFAULT_PLUGIN_SETTINGS.edgeStyle,
    canvasPattern:
      rawSettings.canvasPattern === 'none' ||
      rawSettings.canvasPattern === 'dots' ||
      rawSettings.canvasPattern === 'grid'
        ? rawSettings.canvasPattern
        : DEFAULT_PLUGIN_SETTINGS.canvasPattern,
    topicNumbering:
      rawSettings.topicNumbering === 'off' ||
      rawSettings.topicNumbering === 'decimal' ||
      rawSettings.topicNumbering === 'alpha'
        ? rawSettings.topicNumbering
        : DEFAULT_PLUGIN_SETTINGS.topicNumbering,
  };

  const rawDrafts = obj['drafts'];
  if (rawDrafts !== undefined && (!Array.isArray(rawDrafts) || !rawDrafts.every(isValidDraftEntry))) {
    // Fail closed if persisted drafts are corrupted so we do not overwrite user data.
    return { data: { schemaVersion: 1, settings: mergedSettings, drafts: [] }, writable: false };
  }
  const drafts: readonly DraftEntry[] = rawDrafts ?? [];

  return {
    data: {
      schemaVersion: 1,
      settings: mergedSettings,
      drafts,
    },
    writable: true,
  };
}

export default class ThoughtForgePlugin extends Plugin {
  private pluginData: PluginDataV1 = DEFAULT_PLUGIN_DATA;
  private saveQueue: Promise<void> = Promise.resolve();
  private settingsRevision = 0;
  private pendingSettings: { settings: PluginSettings; revision: number } | null = null;
  private settingsTab: MindMapSettingTab | null = null;
  private dataWritable = true;
  private fileCoordinator: FileCoordinator | null = null;
  private draftStore: DraftStore | null = null;
  private metadataProvider: ObsidianMetadataProvider | null = null;
  private metadataRefreshTimer: number | null = null;
  private branchClipboardMarkdown: string | null = null;
  private branchClipboardSyncedToOs = true;
  messages: Messages = getMessages('en');

  get mindMapSettings(): PluginSettings {
    return this.pendingSettings?.settings ?? this.pluginData.settings;
  }

  getMetadataProvider(): ObsidianMetadataProvider {
    if (this.metadataProvider === null) {
      this.metadataProvider = new ObsidianMetadataProvider(this.app);
    }
    return this.metadataProvider;
  }

  private readonly pendingRefreshPaths = new Set<string>();
  private refreshEveryPath = false;

  private openMapPaths(): string[] {
    return Array.from(this.historyViews.values(), file => file.path);
  }

  private scheduleMetadataRefresh(paths?: readonly string[]): void {
    if (paths?.length === 0) return;
    if (paths) {
      for (const path of paths) this.pendingRefreshPaths.add(path);
    } else {
      this.refreshEveryPath = true;
    }
    if (this.metadataRefreshTimer !== null) {
      window.clearTimeout(this.metadataRefreshTimer);
    }
    this.metadataRefreshTimer = window.setTimeout(() => {
      this.metadataRefreshTimer = null;
      this.getMetadataProvider().bumpVersion();
      this.refreshAllViews(this.refreshEveryPath ? undefined : this.pendingRefreshPaths);
      this.refreshEveryPath = false;
      this.pendingRefreshPaths.clear();
    }, 120);
  }

  private readonly historyViews = new Map<MindMapView, TFile>();

  trackHistoryView(view: MindMapView, file: TFile | null): void {
    const previous = this.historyViews.get(view);
    const coordinator = file ? this.getFileCoordinator() : this.fileCoordinator;
    if (!coordinator) return;
    if (previous) coordinator.touchFile(previous.path);
    if (file) {
      this.historyViews.set(view, file);
      coordinator.touchFile(file.path);
    } else {
      this.historyViews.delete(view);
    }
    const opened = new Set(this.openMapPaths());
    coordinator.setPinnedFiles(opened);
    if (previous && !opened.has(previous.path)) this.metadataProvider?.forgetBacklinks(previous.path);
  }

  getFileCoordinator(): FileCoordinator {
    if (this.fileCoordinator === null) {
      this.fileCoordinator = new FileCoordinator(new ObsidianHostAdapter(this.app));
    }
    return this.fileCoordinator;
  }

  private persist(update: (current: PluginDataV1) => PluginDataV1): Promise<void> {
    const run = this.saveQueue.then(async () => {
      if (!this.dataWritable) throw new Error('storage-unavailable');
      const next = update(this.pluginData);
      await this.saveData(next);
      this.pluginData = next;
    });
    this.saveQueue = run.catch(() => undefined);
    return run;
  }

  getDraftStore(): DraftStore {
    if (this.draftStore === null) {
      this.draftStore = new DraftStore(this.pluginData.drafts, async (nextDrafts) => {
        try {
          await this.persist((current) => ({ ...current, drafts: nextDrafts }));
          return true;
        } catch {
          return false;
        }
      });
      this.draftStore.subscribe(() => {
        this.refreshAllViews();
      });
    }
    return this.draftStore;
  }

  setBranchClipboard(markdown: string, syncedToOs: boolean): void {
    this.branchClipboardMarkdown = markdown;
    this.branchClipboardSyncedToOs = syncedToOs;
  }

  getBranchClipboard(): { readonly markdown: string | null; readonly syncedToOs: boolean } {
    return {
      markdown: this.branchClipboardMarkdown,
      syncedToOs: this.branchClipboardSyncedToOs,
    };
  }

  async onload(): Promise<void> {
    this.messages = getMessages(moment.locale());

    const loaded = parseStoredPluginData(await this.loadData());
    this.pluginData = loaded.data;
    this.pendingSettings = null;
    this.dataWritable = loaded.writable;
    this.draftStore = null;
    this.getDraftStore();

    this.registerView(MINDMAP_VIEW_TYPE, (leaf) => new MindMapView(leaf, this));
    registerPluginCommands(this);
    this.settingsTab = new MindMapSettingTab(this.app, this);
    this.addSettingTab(this.settingsTab);

    this.registerEvent(
      this.app.vault.on('create', (abstractFile) => {
        if (abstractFile instanceof TFile && isSafeVaultImagePath(abstractFile.path)) {
          this.scheduleMetadataRefresh();
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on('modify', (abstractFile) => {
        if (!(abstractFile instanceof TFile)) {
          return;
        }
        if (abstractFile.extension.toLowerCase() !== 'md') {
          if (isSafeVaultImagePath(abstractFile.path)) {
            this.scheduleMetadataRefresh();
          }
          return;
        }
        this.getMetadataProvider().markFileUpdating(abstractFile.path);
        for (const leaf of this.app.workspace.getLeavesOfType(MINDMAP_VIEW_TYPE)) {
          if (leaf.view instanceof MindMapView && leaf.view.file?.path === abstractFile.path) {
            void leaf.view.reloadFromFile(abstractFile);
          }
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on('rename', (abstractFile, oldPath) => {
        if (!(abstractFile instanceof TFile)) {
          return;
        }
        const provider = this.getMetadataProvider();
        const opened = this.openMapPaths();
        const affected = [...provider.affectedPaths(oldPath, opened), ...provider.affectedPaths(abstractFile.path, opened)];
        provider.renamePath(oldPath, abstractFile.path);
        const imageChanged = isSafeVaultImagePath(oldPath) || isSafeVaultImagePath(abstractFile.path);
        this.scheduleMetadataRefresh(imageChanged ? undefined : affected);
        if (abstractFile.extension.toLowerCase() !== 'md') {
          return;
        }
        this.fileCoordinator?.renameHistoryPath(oldPath, abstractFile.path);
        void this.draftStore?.renameFilePath(oldPath, abstractFile.path);
        for (const leaf of this.app.workspace.getLeavesOfType(MINDMAP_VIEW_TYPE)) {
          if (leaf.view instanceof MindMapView) {
            leaf.view.renameHistoryPath(oldPath, abstractFile.path);
            if (leaf.view.file?.path === abstractFile.path) {
              void leaf.view.reloadFromFile(abstractFile);
            }
          }
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on('delete', (abstractFile) => {
        if (abstractFile instanceof TFile) {
          const provider = this.getMetadataProvider();
          const affected = provider.affectedPaths(abstractFile.path, this.openMapPaths());
          provider.removePath(abstractFile.path);
          this.scheduleMetadataRefresh(isSafeVaultImagePath(abstractFile.path) ? undefined : affected);
          if (abstractFile.extension.toLowerCase() === 'md') {
            this.fileCoordinator?.clearHistory(abstractFile.path);
            for (const leaf of this.app.workspace.getLeavesOfType(MINDMAP_VIEW_TYPE)) {
              if (leaf.view instanceof MindMapView) {
                leaf.view.removeHistoryPath(abstractFile.path);
              }
            }
          }
        }
      }),
    );

    const provider = this.getMetadataProvider();
    let awaitingColdStart = !this.app.workspace.layoutReady;
    const refreshSource = (file: TFile): void => {
      provider.markFileFresh(file.path);
      this.scheduleMetadataRefresh(provider.affectedPaths(file.path, this.openMapPaths()));
    };
    this.registerEvent(this.app.metadataCache.on('changed', refreshSource));
    this.registerEvent(this.app.metadataCache.on('resolve', file => {
      refreshSource(file);
      provider.pruneResolvedSource(file.path);
    }));
    this.registerEvent(this.app.metadataCache.on('resolved', () => {
      if (awaitingColdStart) {
        awaitingColdStart = false;
        provider.markAllFresh();
        this.scheduleMetadataRefresh();
      } else {
        const pending = this.openMapPaths().filter(path => provider.isUpdating(path));
        provider.markAllFresh();
        this.scheduleMetadataRefresh(pending);
      }
    }));

    this.registerEvent(
      this.app.workspace.on('css-change', () => {
        this.refreshAllViews();
      }),
    );
  }

  onunload(): void {
    if (this.metadataRefreshTimer !== null) {
      window.clearTimeout(this.metadataRefreshTimer);
      this.metadataRefreshTimer = null;
    }
    this.historyViews.clear();
    this.pendingRefreshPaths.clear();
    this.refreshEveryPath = false;
    this.fileCoordinator = null;
    this.draftStore = null;
    this.metadataProvider = null;
    this.branchClipboardMarkdown = null;
    // Workspace view cleanup is handled via MindMapView.onClose().
  }

  async updateSettings(patch: Partial<PluginSettings>, sourceTab?: MindMapSettingTab): Promise<void> {
    const settings = { ...this.mindMapSettings, ...patch };
    const revision = ++this.settingsRevision;
    this.pendingSettings = { settings, revision };
    this.refreshAllViews();
    if (
      this.settingsTab && this.settingsTab !== sourceTab &&
      this.settingsTab.containerEl?.getClientRects().length
    ) {
      this.settingsTab.display();
    }
    if (!this.dataWritable) return;
    try {
      await this.persist((current) => ({ ...current, settings }));
      if (this.pendingSettings?.revision === revision) this.pendingSettings = null;
    } catch {
      new Notice(this.messages.notices.settingsPersistFailed);
    }
  }

  async openFileAsMindMap(
    file: TFile,
    options?: {
      readonly openMode?: 'split' | 'new-tab';
      readonly reveal?: { readonly line?: number; readonly subpath?: string };
    },
  ): Promise<void> {
    if (file.extension.toLowerCase() !== 'md') {
      new Notice(this.messages.notices.selectMarkdownNote);
      return;
    }
    try {
      const mode = options?.openMode ?? this.mindMapSettings.defaultOpenMode;
      const leaf =
        mode === 'new-tab' ? this.app.workspace.getLeaf('tab') : this.app.workspace.getLeaf('split');
      await leaf.setViewState({
        type: MINDMAP_VIEW_TYPE,
        state: { file: file.path },
        active: true,
      });
      this.app.workspace.revealLeaf(leaf);
      if (options?.reveal && leaf.view instanceof MindMapView) {
        leaf.view.revealTarget(options.reveal);
      }
    } catch {
      new Notice(this.messages.notices.openMapFailed);
    }
  }

  async revealLineInMindMap(file: TFile, line: number): Promise<void> {
    if (file.extension.toLowerCase() !== 'md') {
      new Notice(this.messages.notices.selectMarkdownNote);
      return;
    }
    const existingLeaf = this.app.workspace
      .getLeavesOfType(MINDMAP_VIEW_TYPE)
      .find((leaf) => leaf.view instanceof MindMapView && leaf.view.file?.path === file.path);
    if (existingLeaf && existingLeaf.view instanceof MindMapView) {
      this.app.workspace.setActiveLeaf(existingLeaf, { focus: true });
      this.app.workspace.revealLeaf(existingLeaf);
      existingLeaf.view.revealTarget({ line });
      return;
    }
    await this.openFileAsMindMap(file, { reveal: { line } });
  }

  private refreshAllViews(paths?: ReadonlySet<string>): void {
    for (const leaf of this.app.workspace.getLeavesOfType(MINDMAP_VIEW_TYPE)) {
      if (leaf.view instanceof MindMapView && (!paths || (leaf.view.file && paths.has(leaf.view.file.path)))) {
        leaf.view.refreshAppearance();
      }
    }
  }
}
