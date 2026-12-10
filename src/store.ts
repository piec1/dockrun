// Everything Dockrun keeps lives in this phone's localStorage. No history, just preferences.

import { DEFAULT_SETTINGS, type PlanSpec, type Settings } from './plan';

export interface SavedRoute {
  key: string;
  name: string;
  km: number;
  daytimeOnly: boolean;
  spec: PlanSpec;
}

const K = {
  settings: 'dockrun.settings',
  saved: 'dockrun.saved',
  hidden: 'dockrun.hidden',
};

function read<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

export const store = {
  settings(): Settings {
    return { ...DEFAULT_SETTINGS, ...read<Partial<Settings>>(K.settings, {}) };
  },
  saveSettings(s: Settings): void {
    write(K.settings, s);
  },
  saved(): SavedRoute[] {
    return read<SavedRoute[]>(K.saved, []);
  },
  setSaved(list: SavedRoute[]): void {
    write(K.saved, list);
  },
  hidden(): Set<string> {
    return new Set(read<string[]>(K.hidden, []));
  },
  hide(key: string): void {
    const h = store.hidden();
    h.add(key);
    write(K.hidden, [...h]);
  },
  exportAll(): string {
    return JSON.stringify(
      { app: 'dockrun', version: 1, settings: store.settings(), saved: store.saved(), hidden: [...store.hidden()] },
      null,
      2,
    );
  },
  importAll(text: string): void {
    const d = JSON.parse(text);
    if (d.app !== 'dockrun') throw new Error('Not a Dockrun file');
    if (d.settings) write(K.settings, { ...DEFAULT_SETTINGS, ...d.settings });
    if (Array.isArray(d.saved)) write(K.saved, d.saved);
    if (Array.isArray(d.hidden)) write(K.hidden, d.hidden);
  },
};
