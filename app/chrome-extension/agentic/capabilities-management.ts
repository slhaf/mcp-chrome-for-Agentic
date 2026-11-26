import { BrowserError } from './protocol';

export type ManagementRequest = {
  section: 'windows' | 'tabs' | 'tabGroups';
  method: string;
  args: unknown[];
};

export interface CapabilityTabs {
  selected(): Promise<number | undefined>;
  registerCreated(tabId: number): void;
}

type AuditEntry = {
  namespace: string;
  method: string;
  args: unknown[];
  createdAt: number;
  before: Record<string, unknown>;
  result?: number;
};

const auditKey = 'agenticBrowserManagementAudit';
const lifetime = 72 * 60 * 60 * 1000;
let mutations = Promise.resolve();

export async function managementAudit(): Promise<{ changes: AuditEntry[] }> {
  await mutations;
  return { changes: await recentChanges() };
}

async function recentChanges(): Promise<AuditEntry[]> {
  const changes: AuditEntry[] = (await chrome.storage.session.get(auditKey))[auditKey] ?? [];
  const since = Date.now() - lifetime;
  return changes.filter(({ createdAt }) => createdAt >= since);
}

function denied(message: string): never {
  throw new BrowserError('browser_invalid_argument', message);
}

function options(value: unknown, allowed: string[], allowEmpty = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    denied('Expected an options object.');
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (!allowEmpty && !keys.length) denied('Expected at least one browser management option.');
  for (const key of keys)
    if (!allowed.includes(key)) denied('Unsupported browser management option: ' + key);
  return obj;
}

function idOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    denied('Expected a numeric Chrome ID.');
  return value;
}

function ids(value: unknown): number[] {
  const values = Array.isArray(value) ? value : [value];
  if (!values.length) denied('Expected at least one tab ID.');
  return values.map(idOf);
}

function moveProperties(value: unknown): chrome.tabs.MoveProperties {
  const { index, windowId } = options(value, ['index', 'windowId']);
  if (typeof index !== 'number' || !Number.isInteger(index))
    denied('Expected an integer destination index.');
  return { index, ...(windowId === undefined ? {} : { windowId: idOf(windowId) }) };
}

const reads: Record<ManagementRequest['section'], readonly string[]> = {
  tabs: ['get', 'query'],
  windows: ['get', 'getAll', 'getCurrent', 'getLastFocused'],
  tabGroups: ['get', 'query'],
};

export async function manageBrowser(
  request: ManagementRequest,
  tabs: CapabilityTabs,
  signal: AbortSignal,
): Promise<unknown> {
  const { section, method, args } = request;
  if (reads[section]?.includes(method)) {
    signal.throwIfAborted();
    return Reflect.apply(Reflect.get(chrome[section], method), chrome[section], args);
  }
  // Capture the layout, mutate it and append the audit entry as one ordered operation.
  const change = mutations.then(() => applyChange(request, tabs, signal));
  mutations = change.then(
    () => {},
    () => {},
  );
  return change;
}

async function applyChange(
  { section, method, args }: ManagementRequest,
  session: CapabilityTabs,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { 0: first, 1: second } = args;
  const [windows, allTabs, groups, oldChanges] = await Promise.all([
    chrome.windows.getAll({ windowTypes: ['normal'] }),
    chrome.tabs.query({}),
    chrome.tabGroups.query({}),
    recentChanges(),
  ]);
  const normal = windows.filter((window) => !window.incognito && window.id !== undefined);
  const normalIds = new Set(normal.map((window) => window.id!));
  const tabs = allTabs.filter((tab) => !tab.incognito && tab.id !== undefined);
  const groupIds = new Set(tabs.map((tab) => tab.groupId));
  const visibleGroups = groups.filter((group) => groupIds.has(group.id));
  const shared = visibleGroups.filter((group) => 'shared' in group && group.shared === true);
  const assertWindow = (id: unknown) => {
    if (typeof id !== 'number' || !normalIds.has(id))
      denied('Expected a normal, non-incognito window.');
    return id;
  };
  const getTab = (id: number) => {
    const tab = tabs.find((item) => item.id === id);
    if (!tab) denied('Tab is unavailable: ' + id);
    return tab;
  };
  const getGroup = (id: number) => {
    const group = visibleGroups.find((item) => item.id === id);
    if (!group) denied('Tab group is unavailable: ' + id);
    if (shared.includes(group)) denied('Cannot change a shared tab group.');
    return group;
  };
  const movableWindows = (windowIds: number[]) => {
    if (shared.some((group) => windowIds.includes(group.windowId)))
      denied('Cannot move tabs in a window that contains shared tab groups.');
  };
  const mutableTabs = (affected: chrome.tabs.Tab[]) => {
    if (affected.some((tab) => shared.some((group) => group.id === tab.groupId)))
      denied('Cannot change a shared tab group.');
  };

  let removedIds: number[] = [];
  let movedWindowTab = false;
  let createBlankWindow = false;
  let perform: () => Promise<unknown>;
  switch (section + '.' + method) {
    case 'windows.create': {
      if (args.length > 1) denied('windows.create accepts at most one options object.');
      const obj = options(
        args.length ? first : {},
        ['focused', 'height', 'left', 'state', 'tabId', 'top', 'type', 'width'],
        true,
      );
      if (obj.type !== undefined && obj.type !== 'normal')
        denied('Only normal, non-incognito windows can be created.');
      if (obj.state === 'locked-fullscreen') denied('Locked fullscreen is unavailable.');
      const create: chrome.windows.CreateData = { ...obj, incognito: false };
      if (create.tabId !== undefined) {
        const tab = getTab(create.tabId);
        assertWindow(tab.windowId);
        if (tab.pinned) denied('Cannot move a pinned tab into a new window.');
        movableWindows([tab.windowId]);
        movedWindowTab = true;
      } else {
        create.url = 'about:blank';
        createBlankWindow = true;
      }
      perform = () => chrome.windows.create(create);
      break;
    }
    case 'windows.update': {
      const id = assertWindow(first);
      const obj = options(second, ['focused', 'height', 'left', 'state', 'top', 'width']);
      if (obj.state === 'locked-fullscreen') denied('Locked fullscreen is unavailable.');
      perform = () => chrome.windows.update(id, obj as chrome.windows.UpdateInfo);
      break;
    }
    case 'tabs.group': {
      const obj = options(first, ['tabIds', 'groupId', 'createProperties']);
      const tabIds = ids(obj.tabIds);
      const affected = tabIds.map(getTab);
      mutableTabs(affected);
      const windowId = affected[0].windowId;
      if (affected.some((tab) => tab.windowId !== windowId))
        denied('All tabs must already be in the same window to group them.');
      if (obj.groupId !== undefined) {
        if (obj.createProperties !== undefined) denied('Choose a groupId or createProperties.');
        const group = getGroup(idOf(obj.groupId));
        if (group.windowId !== windowId) denied('The group and tabs must share a window.');
        perform = () => chrome.tabs.group({ tabIds, groupId: group.id });
      } else {
        const create = options(obj.createProperties ?? {}, ['windowId'], true);
        if (create.windowId !== undefined && create.windowId !== windowId)
          denied('The new group must use the current window of the selected tabs.');
        perform = () => chrome.tabs.group({ tabIds, createProperties: { windowId } });
      }
      break;
    }
    case 'tabs.ungroup':
    case 'tabs.remove': {
      const selectedIds = ids(first);
      mutableTabs(selectedIds.map(getTab));
      if (method === 'remove') removedIds = selectedIds;
      perform = () =>
        method === 'remove' ? chrome.tabs.remove(selectedIds) : chrome.tabs.ungroup(selectedIds);
      break;
    }
    case 'tabs.move': {
      const selectedIds = ids(first);
      const winIds = selectedIds.map((id) => getTab(id).windowId);
      const move = moveProperties(second);
      if (move.windowId !== undefined) winIds.push(assertWindow(move.windowId));
      movableWindows(winIds);
      perform = () =>
        Array.isArray(first)
          ? chrome.tabs.move(selectedIds, move)
          : chrome.tabs.move(selectedIds[0], move);
      break;
    }
    case 'tabs.update': {
      const tab = getTab(idOf(first));
      const update = options(second, ['pinned', 'autoDiscardable']);
      if (update.pinned === true) mutableTabs([tab]);
      perform = () => chrome.tabs.update(tab.id!, update as chrome.tabs.UpdateProperties);
      break;
    }
    case 'tabGroups.move': {
      const group = getGroup(idOf(first));
      const move = moveProperties(second);
      perform = () => chrome.tabGroups.move(group.id, move);
      break;
    }
    case 'tabGroups.update': {
      const group = getGroup(idOf(first));
      const update = options(second, ['collapsed', 'color', 'title']);
      perform = () =>
        chrome.tabGroups.update(group.id, update as chrome.tabGroups.UpdateProperties);
      break;
    }
    default:
      denied('Unavailable browser management method: ' + section + '.' + method);
  }

  const before: Record<string, unknown> = {};
  if (section === 'windows')
    before.windows = normal.map(({ id, focused, height, left, state, top, width }) => ({
      id,
      focused,
      height,
      left,
      state,
      top,
      width,
    }));
  if (section !== 'windows' || movedWindowTab) {
    before.tabLayout = {
      tabs: tabs.map(({ id, index, windowId, groupId, pinned, autoDiscardable, url }) => ({
        id,
        index,
        windowId,
        groupId,
        pinned,
        autoDiscardable,
        ...(removedIds.includes(id!) && { url }),
      })),
      groups: visibleGroups.map(({ id, title, color, collapsed, windowId }) => ({
        id,
        title,
        color,
        collapsed,
        windowId,
      })),
    };
  }
  signal.throwIfAborted();
  const result = await perform();
  const entry: AuditEntry = { namespace: section, method, args, before, createdAt: Date.now() };
  if (section === 'windows') {
    const window = result as chrome.windows.Window;
    entry.result = window.id;
    if (createBlankWindow) {
      const created = window.tabs ?? (await chrome.tabs.query({ windowId: window.id }));
      for (const tab of created) if (tab.id !== undefined) session.registerCreated(tab.id);
    }
  } else if (typeof result === 'number') entry.result = result;
  // Chrome has already applied the change; a session storage quota error must not suggest a retry.
  await chrome.storage.session
    .set({ [auditKey]: [entry, ...oldChanges].slice(0, 50) })
    .catch(() => {});
  return result;
}
