import type { App, PluginManifest } from 'obsidian';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PLUGIN_DATA, type DraftEntry, type PluginDataV1 } from '../../src/core/model';
import ThoughtForgePlugin from '../../src/main';
import type { MindMapSettingTab } from '../../src/obsidian/settingsTab';
import { MindMapView } from '../../src/obsidian/MindMapView';

const notice = vi.hoisted(() => vi.fn());
vi.mock('obsidian', () => ({
  moment: { locale: () => 'en' },
  Notice: class { constructor(message: string) { notice(message); } },
  Plugin: class {
    constructor(readonly app: App) {}
    addCommand = vi.fn();
    addSettingTab = vi.fn();
    registerView = vi.fn();
    registerEvent = vi.fn();
  },
  PluginSettingTab: class { containerEl = { getClientRects: () => [{}] }; },
}));
vi.mock('../../src/obsidian/MindMapView', () => ({
  MINDMAP_VIEW_TYPE: 'thoughtforge-mindmap-view',
  MindMapView: class {},
}));

async function loadPlugin(storage: { data: unknown }) {
  const view: MindMapView = Object.create(MindMapView.prototype);
  view.refreshAppearance = vi.fn();
  const app = {
    workspace: { on: vi.fn(), getLeavesOfType: () => [{ view }] },
    vault: { on: vi.fn() },
    metadataCache: { on: vi.fn() },
  } as unknown as App;
  const plugin = new ThoughtForgePlugin(app, {} as PluginManifest);
  plugin.loadData = async () => storage.data;
  const write = vi.fn(async (data: PluginDataV1) => { storage.data = structuredClone(data); });
  plugin.saveData = write;
  await plugin.onload();
  const tab = vi.mocked(plugin.addSettingTab).mock.calls[0]![0] as MindMapSettingTab;
  const display = vi.spyOn(tab, 'display').mockImplementation(() => {});
  return { plugin, write, tab, display, view };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

const draft: DraftEntry = {
  draftId: 'existing', deviceId: 'test', field: 'note', filePath: 'one.md',
  targetTitleRaw: 'one', baseContentHash: 'initial', text: 'draft', savedAt: 1,
};

describe('settings and shared data.json writes', () => {
  beforeEach(() => { notice.mockClear(); });

  it('applies settings to the tab and map without writing a protected file', async () => {
    const storage = { data: { schemaVersion: 2, keep: 'old format' } };
    const { plugin, write, display, view, tab } = await loadPlugin(storage);
    await plugin.updateSettings({ themeMode: 'light' });
    expect(plugin.mindMapSettings.themeMode).toBe('light');
    expect(display).toHaveBeenCalledTimes(1);
    expect(view.refreshAppearance).toHaveBeenCalledTimes(1);
    await plugin.updateSettings({ layoutMode: 'right' }, tab);
    expect(display).toHaveBeenCalledTimes(1); // Preserve the control that initiated the edit.
    expect(view.refreshAppearance).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
    expect(storage.data).toEqual({ schemaVersion: 2, keep: 'old format' });
  });

  it('saves a quick style when the settings tab has never been opened', async () => {
    const storage = { data: DEFAULT_PLUGIN_DATA };
    const { plugin, display, tab } = await loadPlugin(storage);
    Object.defineProperty(tab, 'containerEl', { value: undefined });
    await plugin.updateSettings({ themeMode: 'light' });
    expect(display).not.toHaveBeenCalled();
    expect(storage.data.settings.themeMode).toBe('light');
  });

  it.each(['success', 'failure'])('keeps later edits visible after an older %s', async (firstResult) => {
    const storage = { data: DEFAULT_PLUGIN_DATA };
    const { plugin, write } = await loadPlugin(storage);
    const first = deferred();
    const second = deferred();
    write.mockImplementationOnce(() => first.promise);
    write.mockImplementationOnce(async data => {
      await second.promise;
      storage.data = structuredClone(data);
    });
    const theme = plugin.updateSettings({ themeMode: 'light' });
    const layout = plugin.updateSettings({ layoutMode: 'right' });
    expect(plugin.mindMapSettings).toMatchObject({ themeMode: 'light', layoutMode: 'right' });
    if (firstResult === 'failure') first.reject(new Error('disk full'));
    else first.resolve();
    await expect(theme).resolves.toBeUndefined();
    if (firstResult === 'failure') {
      expect(notice).toHaveBeenCalledWith(plugin.messages.notices.settingsPersistFailed);
    } else {
      expect(notice).not.toHaveBeenCalled();
    }
    expect(plugin.mindMapSettings).toMatchObject({ themeMode: 'light', layoutMode: 'right' });
    second.resolve();
    await layout;
    const reopened = await loadPlugin(storage);
    expect(reopened.plugin.mindMapSettings).toMatchObject({ themeMode: 'light', layoutMode: 'right' });
  });

  it('serializes a settings change behind a pending discard and reads its committed drafts', async () => {
    const storage = { data: { ...DEFAULT_PLUGIN_DATA, drafts: [draft] } as PluginDataV1 };
    const { plugin, write } = await loadPlugin(storage);
    const started = deferred();
    const finish = deferred();
    write.mockImplementationOnce(async data => {
      started.resolve();
      await finish.promise;
      storage.data = structuredClone(data);
    });
    const discard = plugin.getDraftStore().deleteDraft(draft.draftId);
    await started.promise;
    const settings = plugin.updateSettings({ themeMode: 'light' });
    expect(write).toHaveBeenCalledTimes(1);
    finish.resolve();
    await Promise.all([discard, settings]);
    expect(write).toHaveBeenCalledTimes(2);
    const reopened = await loadPlugin(storage);
    expect(reopened.plugin.getDraftStore().getAllDrafts()).toEqual([]);
    expect(reopened.plugin.mindMapSettings.themeMode).toBe('light');
  });

  it('does not acknowledge a failed draft discard through an unrelated settings save', async () => {
    const storage = { data: { ...DEFAULT_PLUGIN_DATA, drafts: [draft] } as PluginDataV1 };
    const { plugin, write } = await loadPlugin(storage);
    write.mockRejectedValueOnce(new Error('disk full'));
    await plugin.getDraftStore().deleteDraft(draft.draftId);
    await plugin.updateSettings({ themeMode: 'light' });
    const reopened = await loadPlugin(storage);
    expect(reopened.plugin.getDraftStore().getAllDrafts()).toEqual([draft]);
  });
});
