import { listPageAssets } from './capabilities-assets';
import {
  manageBrowser,
  managementAudit,
  type CapabilityTabs,
  type ManagementRequest,
} from './capabilities-management';
import { callWebMcp, discoverWebMcp } from './capabilities-webmcp';
import { send, type BrowserDevTools } from './devtools';
import { BrowserError } from './protocol';

export type CapabilityCall = { op: 'capability'; tabId?: number } & (
  | { action: 'list' | 'audit' | 'assets.list' | 'webmcp.fetch' | 'viewport.reset' }
  | { action: 'viewport.set'; width: number; height: number }
  | ({ action: 'manage' } & ManagementRequest)
  | {
      action: 'webmcp.call';
      documentId: string;
      handle: string;
      input: unknown;
      timeoutMs?: number;
    }
);

type Viewport = { width: number; height: number };
interface CapabilityState {
  lease: string;
  pending?: Viewport;
  resized: Set<number>;
}
const sessions = new WeakMap<BrowserDevTools, CapabilityState>();

function session(devtools: BrowserDevTools): CapabilityState {
  let state = sessions.get(devtools);
  if (!state) {
    state = { lease: crypto.randomUUID(), resized: new Set() };
    sessions.set(devtools, state);
  }
  return state;
}

function resize(
  devtools: BrowserDevTools,
  tabId: number,
  size: Viewport | undefined,
  signal: AbortSignal,
) {
  return devtools.debuggerAction(tabId, signal, async ({ target }, active) => {
    const { resized } = session(devtools);
    if (size) {
      await send(
        target,
        'Emulation.setDeviceMetricsOverride',
        { ...size, deviceScaleFactor: 1, mobile: false },
        active,
      );
      resized.add(tabId);
    } else {
      await send(target, 'Emulation.clearDeviceMetricsOverride', {}, active);
      resized.delete(tabId);
    }
  });
}

export async function applyPendingViewport(
  devtools: BrowserDevTools,
  tabId: number,
  signal: AbortSignal,
) {
  const state = sessions.get(devtools);
  const pending = state?.pending;
  if (pending) {
    await resize(devtools, tabId, pending, signal);
    if (state.pending === pending) delete state.pending;
  }
}

export async function closeCapabilities(devtools: BrowserDevTools) {
  const state = sessions.get(devtools);
  sessions.delete(devtools);
  if (!state) return;
  // Already-closed tabs have also discarded their emulation. Avoid attaching a debugger again.
  await Promise.allSettled(
    [...state.resized].map((tabId) =>
      chrome.debugger.sendCommand({ tabId }, 'Emulation.clearDeviceMetricsOverride'),
    ),
  );
}

export async function runCapability(
  call: CapabilityCall,
  devtools: BrowserDevTools,
  signal: AbortSignal,
  tabs: CapabilityTabs,
): Promise<unknown> {
  signal.throwIfAborted();
  const { tabId } = call;
  if (tabId === undefined) {
    switch (call.action) {
      case 'list':
        return ['management', 'viewport'];
      case 'manage':
        return manageBrowser(call, tabs, signal);
      case 'audit':
        return managementAudit();
      case 'viewport.set':
      case 'viewport.reset': {
        let size: Viewport | undefined;
        if (call.action === 'viewport.set') {
          const { width, height } = call;
          if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 10_000_000))
            throw new BrowserError(
              'browser_invalid_argument',
              'Viewport dimensions must be integers between 1 and 10000000.',
            );
          size = { width, height };
        }
        const tab = await tabs.selected();
        signal.throwIfAborted();
        const state = session(devtools);
        if (tab !== undefined) await resize(devtools, tab, size, signal);
        state.pending = tab === undefined ? size : undefined;
        return;
      }
    }
  } else {
    switch (call.action) {
      case 'list': {
        const tab = await chrome.tabs.get(tabId);
        if (!tab.url || !/^https?:/.test(tab.url)) return [];
        const registrations = await discoverWebMcp(tabId, session(devtools).lease, signal);
        return registrations.length ? ['pageAssets', 'webmcp'] : ['pageAssets'];
      }
      case 'assets.list':
        return listPageAssets(tabId, devtools, signal);
      case 'webmcp.fetch':
        return discoverWebMcp(tabId, session(devtools).lease, signal);
      case 'webmcp.call':
        return callWebMcp(tabId, session(devtools).lease, call, signal);
    }
  }
  throw new BrowserError(
    'browser_invalid_argument',
    'Unavailable capability operation for this scope.',
  );
}
