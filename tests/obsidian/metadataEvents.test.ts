import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type * as Obsidian from 'obsidian';
import { type App, type PluginManifest, TFile } from 'obsidian';
import ThoughtForgePlugin from '../../src/main';
import { MindMapView } from '../../src/obsidian/MindMapView';

vi.mock('obsidian', async importOriginal => ({
  ...await importOriginal<typeof Obsidian>(),
  Plugin: class {
    constructor(readonly app: App) {}
    loadData() { return Promise.resolve(null); }
    registerEvent() {}
    registerView() {}
    addSettingTab() {}
  },
  moment: { locale: () => 'en' },
}));
vi.mock('../../src/obsidian/MindMapView', () => ({
  MindMapView: class {}, MINDMAP_VIEW_TYPE: 'map',
}));
vi.mock('../../src/obsidian/commands', () => ({ registerPluginCommands: vi.fn() }));
vi.mock('../../src/obsidian/settingsTab', () => ({ MindMapSettingTab: class {} }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('refreshes once on cold start, then batches only affected views and clears hidden stale paths', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  const vault = new EventEmitter();
  const metadataCache = Object.assign(new EventEmitter(), { resolvedLinks: {} });
  const file = (path: string): TFile => Object.assign(Object.create(TFile.prototype), { path, extension: 'md' });
  const views = ['A.md', 'B.md'].map(path => Object.assign(Object.create(MindMapView.prototype), {
    file: file(path), refreshAppearance: vi.fn(), reloadFromFile: vi.fn(),
  }));
  const workspace = Object.assign(new EventEmitter(), {
    layoutReady: false, getLeavesOfType: () => views.map(view => ({ view })),
  });
  const plugin = new ThoughtForgePlugin({ vault, metadataCache, workspace } as unknown as App, {} as PluginManifest);
  await plugin.onload();
  for (const view of views) plugin.trackHistoryView(view, view.file);
  const provider = plugin.getMetadataProvider();
  metadataCache.emit('resolved');
  vi.advanceTimersByTime(120);
  for (const view of views) expect(view.refreshAppearance).toHaveBeenCalledTimes(1);

  const hidden = file('Z.md');
  vault.emit('modify', hidden);
  expect(provider.isUpdating(hidden.path)).toBe(true);
  const version = provider.getVersion();
  metadataCache.emit('resolved');
  vi.advanceTimersByTime(120);
  expect(provider.isUpdating(hidden.path)).toBe(false);
  expect(provider.getVersion()).toBe(version);

  for (const event of ['changed', 'resolve', 'resolved']) metadataCache.emit(event, hidden);
  vi.advanceTimersByTime(120);
  for (const view of views) expect(view.refreshAppearance).toHaveBeenCalledTimes(1);

  for (const view of views) {
    metadataCache.emit('changed', view.file);
    metadataCache.emit('resolve', view.file);
  }
  metadataCache.emit('resolved');
  vi.advanceTimersByTime(119);
  for (const view of views) expect(view.refreshAppearance).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  for (const view of views) expect(view.refreshAppearance).toHaveBeenCalledTimes(2);
});
