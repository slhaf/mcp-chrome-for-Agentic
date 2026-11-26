import { captureTab, clickAt, evaluateDocument, scrollAt, type BrowserDevTools } from './devtools';
import { applyPendingViewport, runCapability } from './capabilities';
import { runInput } from './input';
import type { LeaseTabs } from './lease-tabs';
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
  signal: AbortSignal,
  expectedUrl?: string,
  timeoutMs = 15_000,
) {
  signal.throwIfAborted();
  return new Promise<null>((resolve, reject) => {
    let navigating = false;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
      chrome.webNavigation.onErrorOccurred.removeListener(failed);
      chrome.webNavigation.onHistoryStateUpdated.removeListener(sameDocument);
      chrome.webNavigation.onReferenceFragmentUpdated.removeListener(sameDocument);
      if (error) reject(error);
      else resolve(null);
    };
    const aborted = () => finish(signal.reason);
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
    const failed = (event: { tabId: number; frameId: number; error: string }) => {
      if (event.tabId === tabId && event.frameId === 0)
        finish(new BrowserError('browser_page_error', event.error));
    };
    const removed = (id: number) => {
      if (id === tabId)
        finish(new BrowserError('browser_page_error', 'The tab was closed during navigation.'));
    };
    const timer = setTimeout(
      () => finish(new BrowserError('browser_wait_timeout', 'Navigation timed out.')),
      timeoutMs,
    );
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    chrome.webNavigation.onErrorOccurred.addListener(failed);
    chrome.webNavigation.onHistoryStateUpdated.addListener(sameDocument);
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(sameDocument);
    signal.addEventListener('abort', aborted, { once: true });
    void action().then((tab) => {
      if (expectedUrl && tab?.status === 'complete' && tab.url === expectedUrl && !tab.pendingUrl) {
        finish();
      }
    }, finish);
  });
}

function goto(devtools: BrowserDevTools, tabId: number, url: string, signal: AbortSignal) {
  const href = new URL(url).href;
  return devtools.pageAction(tabId, signal, (active) =>
    navigate(tabId, () => chrome.tabs.update(tabId, { url: href }), active, href),
  );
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

async function readBackgroundPages(
  call: Extract<BrowserCall, { op: 'tabs.content' }>,
  signal: AbortSignal,
) {
  const results: { url: string; title: string | null; content: string | null }[] = [];
  for (const url of call.urls) {
    signal.throwIfAborted();
    let tabId: number | undefined;
    let resolvedUrl = url;
    let title: string | null = null;
    try {
      const href = new URL(url);
      if (!['http:', 'https:'].includes(href.protocol))
        throw new BrowserError(
          'browser_page_error',
          'Content extraction requires an HTTP or HTTPS page.',
        );
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
      tabId = tab.id!;
      await navigate(
        tabId,
        () => chrome.tabs.update(tabId!, { url: href.href }),
        signal,
        href.href,
        call.timeoutMs,
      );
      const [page] = await chrome.scripting.executeScript({
        target: { tabId },
        args: [call.contentType],
        func: (kind: string) => ({
          url: location.href,
          title: document.title,
          content:
            kind === 'html'
              ? document.documentElement.outerHTML
              : kind === 'text'
                ? (document.body?.innerText ?? '')
                : '',
        }),
      });
      if (!page?.result)
        throw new BrowserError('browser_page_error', 'The page could not be read.');
      resolvedUrl = page.result.url;
      title = page.result.title;
      const content =
        call.contentType === 'domSnapshot'
          ? String(await operatePage({ op: 'tab.snapshot', tabId }, signal))
          : page.result.content;
      results.push({ url: resolvedUrl, title, content });
    } catch {
      signal.throwIfAborted();
      results.push({ url: resolvedUrl, title, content: null });
    } finally {
      if (tabId !== undefined) await devtools.removeTab(tabId);
    }
  }
  return results;
}

export async function runBrowserCall(
  call: Exclude<BrowserCall, { op: 'session.name' }>,
  devtools: BrowserDevTools,
  signal: AbortSignal,
  tabs: LeaseTabs,
): Promise<unknown> {
  if ('tabId' in call && call.tabId !== undefined) tabs.require(call.tabId);
  switch (call.op) {
    case 'capability':
      return runCapability(call, devtools, signal, tabs);
    case 'input':
      if (['click', 'press', 'secondary'].includes(call.action))
        return tabs.trackTargets(call.tabId, () => runInput(call, devtools, signal));
      return runInput(call, devtools, signal);
    case 'tabs.list':
      return tabs.list();
    case 'tabs.selected':
      return (await tabs.selected()) ?? null;
    case 'user.openTabs':
      return tabs.openTabs();
    case 'user.claimTab': {
      const id = await tabs.claim(call.tab);
      await applyPendingViewport(devtools, id, signal);
      return id;
    }
    case 'tab.mark':
      tabs.mark(call.tabId, call.mark);
      return null;
    case 'tabs.content':
      return readBackgroundPages(call, signal);
    case 'tabs.new': {
      const tab = await chrome.tabs.create({ url: 'about:blank' });
      if (tab.id === undefined)
        throw new BrowserError('browser_runtime_error', 'Chrome did not return the new tab ID.');
      tabs.registerCreated(tab.id);
      await applyPendingViewport(devtools, tab.id, signal);
      if (call.url !== undefined) await goto(devtools, tab.id, call.url, signal);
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
      await devtools.pageAction(call.tabId, signal, () => chrome.tabs.remove(call.tabId));
      return null;
    case 'tab.goto':
      return goto(devtools, call.tabId, call.url, signal);
    case 'tab.reload':
      return devtools.pageAction(call.tabId, signal, (active) =>
        navigate(call.tabId, () => chrome.tabs.reload(call.tabId), active),
      );
    case 'tab.back':
      return devtools.pageAction(call.tabId, signal, (active) =>
        navigate(call.tabId, () => chrome.tabs.goBack(call.tabId), active),
      );
    case 'tab.forward':
      return devtools.pageAction(call.tabId, signal, (active) =>
        navigate(call.tabId, () => chrome.tabs.goForward(call.tabId), active),
      );
    case 'tab.getJsDialog':
      return (await devtools.open(call.tabId, signal)).dialog ?? null;
    case 'tab.waitForJsDialog':
      return (await devtools.open(call.tabId, signal)).waitForDialog(call.timeoutMs, signal);
    case 'tab.handleJsDialog':
      return (await devtools.open(call.tabId, signal)).handleDialog(
        call.id,
        call.accept,
        call.text,
        signal,
      );
    case 'tab.dev.logs':
      return (await devtools.open(call.tabId, signal)).consoleLogs(call.options, signal);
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
      return devtools.debuggerAction(call.tabId, signal, (session, active) =>
        evaluateDocument(session, frame.documentId, call.expression, active),
      );
    }
    case 'tab.screenshot':
      return devtools.debuggerAction(call.tabId, signal, (session, active) =>
        captureTab(session.target, call.options, active),
      );
    case 'tab.clickAt':
      return devtools.debuggerAction(call.tabId, signal, (session) =>
        clickAt(session.target, call.x, call.y),
      );
    case 'tab.scrollAt':
      return devtools.debuggerAction(call.tabId, signal, (session, active) =>
        scrollAt(session.target, call.x, call.y, call.deltaX, call.deltaY, active),
      );
    case 'element.screenshot': {
      const frame = await currentDocument(call);
      if (frame.parentFrameId !== -1) {
        throw new BrowserError(
          'browser_page_error',
          'Element screenshots require the main document.',
        );
      }
      return devtools.debuggerAction(call.tabId, signal, async (session, active) => {
        const bounds = (await operatePage(
          {
            ...call,
            documentId: frame.documentId,
            op: 'element.query',
            query: { type: 'bounds' },
          },
          active,
        )) as Rect;
        return captureTab(session.target, { clip: bounds }, active);
      });
    }
    case 'element.wait':
      return devtools.pageAction(call.tabId, signal, (active) =>
        waitFor(
          call.timeoutMs,
          active,
          async () => {
            const state = (await operatePage(
              {
                ...call,
                op: 'element.query',
                query: { type: 'inspect' },
              },
              active,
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
        ),
      );
    case 'tab.snapshot':
    case 'element.query':
    case 'element.click':
      return tabs.trackTargets(call.tabId, () =>
        devtools.pageAction(call.tabId, signal, (active) => operatePage(call, active)),
      );
    case 'element.fill':
    case 'element.press':
      return devtools.pageAction(call.tabId, signal, (active) => operatePage(call, active));
  }
}
