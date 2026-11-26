import { type BrowserDevTools, send, waitForSignal } from './devtools';
import { BrowserError } from './protocol';

export type LoadState = 'commit' | 'domcontentloaded' | 'load' | 'networkidle';

export function pause(ms: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout>;
  return waitForSignal(
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
    signal,
  ).finally(() => clearTimeout(timer));
}

function urlMatches(url: string, pattern?: string) {
  if (!pattern) return true;
  const regex = pattern
    .split(/(\*\*|\*)/)
    .map((part) =>
      part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('');
  return new RegExp('^' + regex + '$').test(url);
}

async function waitForState(
  tabId: number,
  state: LoadState,
  devtools: BrowserDevTools,
  signal: AbortSignal,
  url?: string,
) {
  for (;;) {
    signal.throwIfAborted();
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (frame?.documentLifecycle === 'active' && urlMatches(frame.url, url)) {
      if (state === 'commit') return;
      if (state === 'networkidle') {
        const { target } = await devtools.open(tabId, signal);
        const tree = await send<{ frameTree: { frame: { id: string; loaderId: string } } }>(
          target,
          'Page.getFrameTree',
          {},
          signal,
        );
        const current = tree.frameTree.frame;
        let announce!: (idle: boolean) => void;
        const idle = new Promise<boolean>((resolve) => {
          announce = resolve;
        });
        const event = (
          source: chrome.debugger.DebuggerSession,
          method: string,
          params?: object,
        ) => {
          if (source.tabId !== tabId || source.sessionId) return;
          const info = params as {
            frameId: string;
            loaderId: string;
            name: string;
            frame?: { id: string; loaderId: string };
          };
          if (
            method === 'Page.lifecycleEvent' &&
            info.frameId === current.id &&
            info.loaderId === current.loaderId &&
            info.name === 'networkIdle'
          )
            announce(true);
          if (
            method === 'Page.frameNavigated' &&
            info.frame?.id === current.id &&
            info.frame.loaderId !== current.loaderId
          )
            announce(false);
        };
        chrome.debugger.onEvent.addListener(event);
        try {
          // Chrome replays the current loader's lifecycle milestones on enable.
          await send(target, 'Page.setLifecycleEventsEnabled', { enabled: true }, signal);
          // Detect a commit between the frame-tree read and listener registration.
          const latest = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
          if (latest?.documentId === frame.documentId && (await waitForSignal(idle, signal)))
            return;
        } finally {
          chrome.debugger.onEvent.removeListener(event);
        }
      } else {
        const [result] = await chrome.scripting
          .executeScript({
            target: { tabId, documentIds: [frame.documentId] },
            injectImmediately: true,
            world: 'ISOLATED',
            func: () => document.readyState,
          })
          .catch((error) => {
            if (!/frame|document|navigation/i.test(String(error))) throw error;
            return [];
          });
        if (
          result?.result === 'complete' ||
          (state === 'domcontentloaded' && result?.result === 'interactive')
        )
          return;
      }
    }
    await pause(50, signal);
  }
}

interface ArmedNavigation {
  tabId: number;
  promise: Promise<void>;
  stop(): void;
}
const waiters = new WeakMap<BrowserDevTools, Map<string, ArmedNavigation>>();

export async function navigation(
  method: string,
  tabId: number,
  value: string | undefined,
  state: LoadState,
  timeout: number,
  devtools: BrowserDevTools,
  signal: AbortSignal,
) {
  if (method === 'waitForLoadState' || method === 'waitForURL') {
    await waitForState(tabId, state, devtools, signal, value);
    return null;
  }
  let pending = waiters.get(devtools);
  if (!pending) waiters.set(devtools, (pending = new Map()));
  if (method !== 'armNavigation') {
    const waiter = value && pending.get(value);
    if (!waiter || waiter.tabId !== tabId)
      throw new BrowserError('browser_page_error', 'The navigation wait has ended.');
    if (method === 'endNavigation') {
      waiter.stop();
      pending.delete(value!);
    } else await waitForSignal(waiter.promise, signal);
    return null;
  }

  const token = crypto.randomUUID();
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  let resolve!: () => void, reject!: (error: Error) => void;
  const committed = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  const listener = (event: { tabId: number; frameId: number; url: string }) => {
    if (event.tabId === tabId && event.frameId === 0 && urlMatches(event.url, value)) resolve();
  };
  const failed = (event: { tabId: number; frameId: number; error: string }) => {
    if (event.tabId === tabId && event.frameId === 0)
      reject(new BrowserError('browser_page_error', event.error));
  };
  const removed = (id: number) => {
    if (id === tabId)
      reject(new BrowserError('browser_page_error', 'The tab closed during navigation.'));
  };
  chrome.webNavigation.onCommitted.addListener(listener);
  chrome.webNavigation.onHistoryStateUpdated.addListener(listener);
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(listener);
  chrome.webNavigation.onErrorOccurred.addListener(failed);
  chrome.tabs.onRemoved.addListener(removed);
  const timer = timeout
    ? setTimeout(
        () =>
          stop.abort(new BrowserError('browser_wait_timeout', 'Timed out waiting for navigation.')),
        timeout,
      )
    : undefined;
  const promise = waitForSignal(committed, active)
    .then(() => waitForState(tabId, state, devtools, active, value))
    .finally(() => {
      clearTimeout(timer);
      chrome.webNavigation.onCommitted.removeListener(listener);
      chrome.webNavigation.onHistoryStateUpdated.removeListener(listener);
      chrome.webNavigation.onReferenceFragmentUpdated.removeListener(listener);
      chrome.webNavigation.onErrorOccurred.removeListener(failed);
      chrome.tabs.onRemoved.removeListener(removed);
    });
  // The page can navigate before the REPL receives the token and calls await.
  void promise.catch(() => {});
  pending.set(token, { tabId, promise, stop: () => stop.abort() });
  return token;
}
