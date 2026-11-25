import { BrowserError, type BrowserCall, type Image, type Reply, type Target } from './protocol';

type PageCall = { op: 'tab.snapshot' } | Extract<BrowserCall, { target: Target }>;

interface PageHelpers extends Window {
  __agenticDom: { snapshot(documentId: string): string };
  __agenticClick(target: Target): void;
  __agenticFill(target: Target, value: string): void;
  __agenticPress(target: Target, value: string): void;
}

const DOM_HELPER = 'inject-scripts/accessibility-tree-helper.js';
const ACTION_HELPERS = {
  'element.click': 'inject-scripts/click-helper.js',
  'element.fill': 'inject-scripts/fill-helper.js',
  'element.press': 'inject-scripts/keyboard-helper.js',
};

async function operatePage(tabId: number, call: PageCall) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (!frame?.documentId)
    throw new BrowserError('browser_page_error', 'The tab has no active page.');
  const target = { tabId, documentIds: [frame.documentId] };
  const files = call.op === 'tab.snapshot' ? [DOM_HELPER] : [DOM_HELPER, ACTION_HELPERS[call.op]];
  await chrome.scripting.executeScript({
    target,
    files,
    world: 'ISOLATED',
    injectImmediately: true,
  });
  const [execution] = await chrome.scripting.executeScript({
    target,
    world: 'ISOLATED',
    injectImmediately: true,
    args: [call, frame.documentId],
    func: (operation: PageCall, documentId: string): Reply<string | null> => {
      const page = window as unknown as PageHelpers;
      try {
        switch (operation.op) {
          case 'tab.snapshot':
            return { value: page.__agenticDom.snapshot(documentId) };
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

function navigate(tabId: number, url: string) {
  const href = new URL(url).href;
  return new Promise<null>((resolve, reject) => {
    let navigated = false;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
      if (error) reject(error);
      else resolve(null);
    };
    const updated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (id, change) => {
      if (id !== tabId) return;
      if (change.status === 'loading' || change.url) navigated = true;
      if (change.status === 'complete' && navigated) finish();
    };
    const removed = (id: number) => {
      if (id === tabId)
        finish(new BrowserError('browser_page_error', 'The tab was closed during navigation.'));
    };
    const timer = setTimeout(
      () => finish(new BrowserError('browser_page_error', 'Navigation timed out.')),
      15_000,
    );
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    void chrome.tabs.update(tabId, { url: href }).then((tab) => {
      if (tab?.status === 'complete' && tab.url === href && !tab.pendingUrl) finish();
    }, finish);
  });
}

async function screenshot(tabId: number): Promise<Image> {
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  try {
    const { data } = (await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
    })) as { data: string };
    return { mimeType: 'image/png', data };
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

export async function runBrowserCall(call: BrowserCall): Promise<unknown> {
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
    case 'tabs.new': {
      const tab = await chrome.tabs.create({ url: 'about:blank' });
      if (tab.id === undefined)
        throw new BrowserError('browser_runtime_error', 'Chrome did not return the new tab ID.');
      if (call.url !== undefined) await navigate(tab.id, call.url);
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
      return navigate(call.tabId, call.url);
    case 'tab.screenshot':
      return screenshot(call.tabId);
    case 'tab.snapshot':
      return operatePage(call.tabId, { op: call.op });
    case 'element.click':
    case 'element.fill':
    case 'element.press':
      return operatePage(call.tabId, call);
    default:
      throw new BrowserError('browser_runtime_error', 'Unsupported browser operation.');
  }
}
