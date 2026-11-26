import { BrowserError } from './protocol';

export interface UserTab {
  id: string;
  providerTabId?: string;
  title?: string;
  url?: string;
}

interface OwnedTab {
  created: boolean;
  mark?: 'deliverable' | 'handoff';
}

const HANDOFF_PREFIX = 'agenticBrowserHandoff:';

export class LeaseTabs {
  private readonly owned = new Map<number, OwnedTab>();
  private readonly reserved = new Set<number>();
  private readonly actionSources = new Map<number, number>();
  private listed = new Map<string, UserTab>();
  private readonly storageKey: string;

  constructor(endpointId: string, agentId: string, name: string) {
    this.storageKey = HANDOFF_PREFIX + JSON.stringify([endpointId, agentId, name]);
    chrome.tabs.onRemoved.addListener(this.removed);
    chrome.webNavigation.onCreatedNavigationTarget.addListener(this.createdTarget);
  }

  private removed = (id: number) => {
    this.owned.delete(id);
    this.reserved.delete(id);
    this.listed.delete(String(id));
  };

  private createdTarget = (details: chrome.webNavigation.WebNavigationSourceCallbackDetails) => {
    if (this.actionSources.has(details.sourceTabId)) this.registerCreated(details.tabId);
  };

  async restore() {
    const [saved, open] = await Promise.all([
      chrome.storage.session.get(null),
      chrome.tabs.query({}),
    ]);
    const live = new Set(open.map((tab) => tab.id));
    for (const [key, entries] of Object.entries(saved)) {
      if (!key.startsWith(HANDOFF_PREFIX)) continue;
      for (const [id, created] of entries as [number, boolean][]) {
        if (!live.has(id)) continue;
        if (key === this.storageKey) this.owned.set(id, { created });
        else this.reserved.add(id);
      }
    }
  }

  async trackTargets<T>(id: number, action: () => Promise<T>): Promise<T> {
    this.actionSources.set(id, (this.actionSources.get(id) ?? 0) + 1);
    try {
      return await action();
    } finally {
      const remaining = this.actionSources.get(id)! - 1;
      if (remaining) this.actionSources.set(id, remaining);
      else this.actionSources.delete(id);
    }
  }

  registerCreated(id: number) {
    this.owned.set(id, { created: true });
  }

  has(id: number) {
    return this.owned.has(id);
  }

  require(id: number) {
    const tab = this.owned.get(id);
    if (!tab)
      throw new BrowserError(
        'browser_tab_unavailable',
        'This tab is outside the current session. Select a tab from browser.user.openTabs() and claim it first.',
      );
    return tab;
  }

  async list() {
    return (await chrome.tabs.query({}))
      .filter((tab) => tab.id !== undefined && this.has(tab.id))
      .map(({ id, title, url }) => ({ id: String(id), providerTabId: String(id), title, url }));
  }

  async selected() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab?.id !== undefined && this.has(tab.id) ? tab.id : undefined;
  }

  async openTabs() {
    const [tabs, groups] = await Promise.all([
      chrome.tabs.query({ windowType: 'normal' }),
      chrome.tabGroups?.query({}) ?? [],
    ]);
    const groupNames = new Map(groups.map((group) => [group.id, group.title]));
    const users = tabs
      .filter((tab) => tab.id !== undefined && !this.has(tab.id) && !this.reserved.has(tab.id))
      .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
      .map(({ id, title, url, lastAccessed, groupId }) => ({
        id: String(id),
        providerTabId: String(id),
        title,
        url,
        lastOpened: lastAccessed ? new Date(lastAccessed).toISOString() : undefined,
        tabGroup: groupNames.get(groupId),
      }));
    this.listed = new Map(users.map((tab) => [tab.id, tab]));
    return users;
  }

  async claim(ref: string | UserTab) {
    const listed = this.listed.get(typeof ref === 'string' ? ref : ref.id);
    if (
      !listed ||
      (typeof ref !== 'string' &&
        (ref.providerTabId !== listed.providerTabId ||
          ref.title !== listed.title ||
          ref.url !== listed.url))
    )
      throw new BrowserError(
        'browser_tab_unavailable',
        'Select the user tab from a fresh browser.user.openTabs() listing.',
      );
    const id = Number(listed.id);
    const tab = await chrome.tabs.get(id);
    if (tab.title !== listed.title || tab.url !== listed.url)
      throw new BrowserError(
        'browser_tab_unavailable',
        'The user tab has changed since it was listed.',
      );
    this.owned.set(id, { created: false });
    this.listed.delete(listed.id);
    return id;
  }

  mark(id: number, mark: NonNullable<OwnedTab['mark']>) {
    this.require(id).mark = mark;
  }

  async finish(explicitRelease: boolean) {
    chrome.tabs.onRemoved.removeListener(this.removed);
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(this.createdTarget);
    const handoffs: [number, boolean][] = [];
    const close: number[] = [];
    for (const [id, tab] of this.owned) {
      if (tab.mark === 'handoff') handoffs.push([id, tab.created]);
      else if (explicitRelease && tab.created && !tab.mark) close.push(id);
    }
    if (handoffs.length) await chrome.storage.session.set({ [this.storageKey]: handoffs });
    else await chrome.storage.session.remove(this.storageKey);
    await Promise.all(
      close.map(async (id) => {
        try {
          await chrome.tabs.remove(id);
        } catch (error) {
          if (await chrome.tabs.get(id).catch(() => undefined)) throw error;
        }
      }),
    );
  }
}
