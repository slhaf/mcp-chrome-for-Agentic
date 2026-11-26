import { captureTab, clickAt, evaluateDocument, scrollAt } from './devtools';
import {
  BrowserError,
  type BrowserCall,
  type LocatorQuery,
  type PageCall,
  type PageScope,
  type Rect,
  type Reply,
  type Target,
} from './protocol';

type DomCall = Extract<
  PageCall,
  { op: 'tab.snapshot' | 'element.click' | 'element.fill' | 'element.press' | 'element.query' }
>;

interface PageHelpers extends Window {
  __agenticDom: {
    snapshot(documentId: string): string;
    query(target: Target, query: LocatorQuery): unknown;
  };
  __agenticClick(target: Target): void;
  __agenticFill(target: Target, value: string): void;
  __agenticPress(target: Target, value: string): void;
}

interface ElementState {
  attached: boolean;
  visible: boolean;
  enabled: boolean;
}

const DOM_HELPER = 'inject-scripts/accessibility-tree-helper.js';
const ACTION_HELPERS = {
  'element.click': 'inject-scripts/click-helper.js',
  'element.fill': 'inject-scripts/fill-helper.js',
  'element.press': 'inject-scripts/keyboard-helper.js',
};

async function currentDocument(scope: PageScope) {
  const { tabId, documentId } = scope;
  const frame = documentId
    ? (await chrome.webNavigation.getAllFrames({ tabId }))?.find(
        (candidate) => candidate.documentId === documentId,
      )
    : await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (!frame?.documentId || frame.documentLifecycle !== 'active') {
    throw new BrowserError(
      'browser_page_error',
      documentId
        ? 'The frame document changed. List the frames again.'
        : 'The tab has no active page.',
    );
  }
  return frame;
}

async function operatePage(call: DomCall, signal: AbortSignal) {
  const frame = await currentDocument(call);
  const target = { tabId: call.tabId, documentIds: [frame.documentId] };
  const files = [DOM_HELPER];
  if (call.op !== 'tab.snapshot' && call.op !== 'element.query') {
    files.push(ACTION_HELPERS[call.op]);
  }
  signal.throwIfAborted();
  await chrome.scripting.executeScript({
    target,
    files,
    world: 'ISOLATED',
    injectImmediately: true,
  });
  signal.throwIfAborted();
  const [execution] = await chrome.scripting.executeScript({
    target,
    world: 'ISOLATED',
    injectImmediately: true,
    args: [call, frame.documentId],
    func: (operation: DomCall, documentId: string): Reply<unknown> => {
      const page = window as unknown as PageHelpers;
      try {
        switch (operation.op) {
          case 'tab.snapshot':
            return { value: page.__agenticDom.snapshot(documentId) };
          case 'element.query':
            return { value: page.__agenticDom.query(operation.target, operation.query) };
          case 'element.click':
            page.__agenticClick(operation.target);
            break;
          case 'element.fill':
            page.__agenticFill(operation.target, operation.value);
            break;
          case 'element.press':
            page.__agenticPress(operation.target, operation.value);
            break;
        }
        return { value: null };
      } catch (error) {
        return {
          error: {
            code: 'browser_page_error',
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  });
  if (!execution?.result)
    throw new BrowserError('browser_page_error', 'The page changed before the operation ran.');
  if ('error' in execution.result) {
    throw new BrowserError(execution.result.error.code, execution.result.error.message);
  }
  return execution.result.value;
}

function navigate(
  tabId: number,
  action: () => Promise<chrome.tabs.Tab | void>,
  expectedUrl?: string,
) {
  return new Promise<null>((resolve, reject) => {
    let navigating = false;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
      chrome.webNavigation.onHistoryStateUpdated.removeListener(sameDocument);
      chrome.webNavigation.onReferenceFragmentUpdated.removeListener(sameDocument);
      if (error) reject(error);
      else resolve(null);
    };
    const updated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (id, change, tab) => {
      if (id !== tabId) return;
      if (change.status === 'loading' || change.url) navigating = true;
      if (
        navigating &&
        (change.status === 'complete' ||
          (change.url && tab.status === 'complete' && !tab.pendingUrl))
      ) {
        finish();
      }
    };
    const sameDocument = (details: { tabId: number; frameId: number }) => {
      if (details.tabId === tabId && details.frameId === 0) finish();
    };
    const removed = (id: number) => {
      if (id === tabId)
        finish(new BrowserError('browser_page_error', 'The tab was closed during navigation.'));
    };
    const timer = setTimeout(
      () => finish(new BrowserError('browser_wait_timeout', 'Navigation timed out.')),
      15_000,
    );
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    chrome.webNavigation.onHistoryStateUpdated.addListener(sameDocument);
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(sameDocument);
    void action().then((tab) => {
      if (expectedUrl && tab?.status === 'complete' && tab.url === expectedUrl && !tab.pendingUrl) {
        finish();
      }
    }, finish);
  });
}

function goto(tabId: number, url: string) {
  const href = new URL(url).href;
  return navigate(tabId, () => chrome.tabs.update(tabId, { url: href }), href);
}

async function waitFor(
  timeoutMs: number,
  signal: AbortSignal,
  ready: () => Promise<boolean>,
  message: string,
) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    if (await ready()) return null;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new BrowserError('browser_wait_timeout', message);
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
  }
}

export async function runBrowserCall(call: BrowserCall, signal: AbortSignal): Promise<unknown> {
  switch (call.op) {
    case 'tabs.list': {
      const tabs = await chrome.tabs.query({});
      return tabs.map(({ id, windowId, title, url, active }) => ({
        id,
        windowId,
        title,
        url,
        active,
      }));
    }
    case 'tabs.selected': {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab?.id ?? null;
    }
    case 'tabs.new': {
      const tab = await chrome.tabs.create({ url: 'about:blank' });
      if (tab.id === undefined)
        throw new BrowserError('browser_runtime_error', 'Chrome did not return the new tab ID.');
      if (call.url !== undefined) await goto(tab.id, call.url);
      return tab.id;
    }
    case 'tab.get':
      await chrome.tabs.get(call.tabId);
      return null;
    case 'tab.url':
      return (await chrome.tabs.get(call.tabId)).url ?? '';
    case 'tab.title':
      return (await chrome.tabs.get(call.tabId)).title ?? '';
    case 'tab.close':
      await chrome.tabs.remove(call.tabId);
      return null;
    case 'tab.goto':
      return goto(call.tabId, call.url);
    case 'tab.reload':
      return navigate(call.tabId, () => chrome.tabs.reload(call.tabId));
    case 'tab.back':
      return navigate(call.tabId, () => chrome.tabs.goBack(call.tabId));
    case 'tab.forward':
      return navigate(call.tabId, () => chrome.tabs.goForward(call.tabId));
    case 'tab.waitForURL': {
      const url = new URL(call.url).href;
      return waitFor(
        call.timeoutMs,
        signal,
        async () => {
          const tab = await chrome.tabs.get(call.tabId);
          return tab.url === url && !tab.pendingUrl;
        },
        'The tab did not reach the requested URL.',
      );
    }
    case 'tab.waitForLoadState':
      return waitFor(
        call.timeoutMs,
        signal,
        async () => {
          const tab = await chrome.tabs.get(call.tabId);
          return tab.status === 'complete' && !tab.pendingUrl;
        },
        'The tab did not finish loading.',
      );
    case 'frames.list': {
      const frames = await chrome.webNavigation.getAllFrames({ tabId: call.tabId });
      return (frames ?? [])
        .filter((frame) => frame.documentLifecycle === 'active' && frame.documentId)
        .map(({ frameId, parentFrameId, documentId, url }) => ({
          frameId,
          parentFrameId,
          documentId,
          url,
        }));
    }
    case 'frames.get':
      await currentDocument(call);
      return null;
    case 'page.evaluate': {
      const frame = await currentDocument(call);
      if (!frame.url.startsWith('https://') && !frame.url.startsWith('http://')) {
        throw new BrowserError(
          'browser_page_error',
          'The selected document is not an HTTP or HTTPS page.',
        );
      }
      return evaluateDocument(call.tabId, frame.documentId, call.expression, signal);
    }
    case 'tab.screenshot':
      return captureTab(call.tabId, call.options, signal);
    case 'tab.clickAt':
      return clickAt(call.tabId, call.x, call.y, signal);
    case 'tab.scrollAt':
      return scrollAt(call.tabId, call.x, call.y, call.deltaX, call.deltaY, signal);
    case 'element.screenshot': {
      const frame = await currentDocument(call);
      if (frame.parentFrameId !== -1) {
        throw new BrowserError(
          'browser_page_error',
          'Element screenshots require the main document.',
        );
      }
      const bounds = (await operatePage(
        {
          ...call,
          documentId: frame.documentId,
          op: 'element.query',
          query: { type: 'bounds' },
        },
        signal,
      )) as Rect;
      return captureTab(call.tabId, { clip: bounds }, signal);
    }
    case 'element.wait':
      return waitFor(
        call.timeoutMs,
        signal,
        async () => {
          const state = (await operatePage(
            {
              ...call,
              op: 'element.query',
              query: { type: 'inspect' },
            },
            signal,
          )) as ElementState;
          switch (call.state) {
            case 'attached':
              return state.attached;
            case 'detached':
              return !state.attached;
            case 'visible':
              return state.visible;
            case 'hidden':
              return !state.visible;
            case 'actionable':
              return state.visible && state.enabled;
          }
        },
        'The element did not reach the requested state.',
      );
    case 'tab.snapshot':
    case 'element.query':
    case 'element.click':
    case 'element.fill':
    case 'element.press':
      return operatePage(call, signal);
  }
}
