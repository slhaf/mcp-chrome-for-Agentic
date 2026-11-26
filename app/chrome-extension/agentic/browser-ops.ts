import { captureTab, type BrowserDevTools } from './devtools';
import { applyPendingViewport, runCapability } from './capabilities';
import { runPlaywright } from './playwright';
import { runInput } from './input';
import type { LeaseTabs } from './lease-tabs';
import { BrowserError, type BrowserCall } from './protocol';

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

async function readBackgroundPages(
  call: Extract<BrowserCall, { op: 'tabs.content' }>,
  devtools: BrowserDevTools,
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
          ? String(
              await runPlaywright(
                { op: 'playwright', tabId, method: 'domSnapshot' },
                devtools,
                signal,
              ),
            )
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
    case 'playwright':
      if (['click', 'dblclick', 'press', 'setChecked'].includes(call.method))
        return tabs.trackTargets(call.tabId, () => runPlaywright(call, devtools, signal));
      return runPlaywright(call, devtools, signal);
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
      return readBackgroundPages(call, devtools, signal);
    case 'tabs.new': {
      const tab = await chrome.tabs.create({ url: 'about:blank' });
      if (tab.id === undefined)
        throw new BrowserError('browser_runtime_error', 'Chrome did not return the new tab ID.');
      tabs.registerCreated(tab.id);
      await applyPendingViewport(devtools, tab.id, signal);
      return tab.id;
    }
    case 'tab.get':
      await chrome.tabs.get(call.tabId);
      return null;
    case 'tab.url':
      return (await chrome.tabs.get(call.tabId)).url ?? null;
    case 'tab.title':
      return (await chrome.tabs.get(call.tabId)).title ?? null;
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
    case 'tab.screenshot':
      return devtools.debuggerAction(call.tabId, signal, (session, active) =>
        captureTab(session.target, call.options, active),
      );
  }
}
