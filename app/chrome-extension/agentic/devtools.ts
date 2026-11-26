import { BrowserError, MAX_WIRE_BYTES, type Image, type ScreenshotOptions } from './protocol';

type DebuggerSession = chrome.debugger.DebuggerSession;

interface ExecutionContext {
  id: number;
  uniqueId?: string;
  auxData?: { frameId?: string; isDefault?: boolean };
}

interface TargetAttached {
  sessionId: string;
  targetInfo?: { type?: string };
}

const queues = new Map<number, Promise<void>>();

function abortError() {
  return new BrowserError('browser_runtime_error', 'The browser operation was cancelled.');
}

function checkAbort(signal: AbortSignal) {
  if (signal.aborted) throw abortError();
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(abortError());
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

async function withDebugger<T>(
  tabId: number,
  signal: AbortSignal,
  operation: (root: DebuggerSession) => Promise<T>,
): Promise<T> {
  const previous = queues.get(tabId) ?? Promise.resolve();
  let unlock!: () => void;
  const gate = new Promise<void>((resolve) => (unlock = resolve));
  const tail = previous.then(() => gate);
  queues.set(tabId, tail);
  await previous;

  const root = { tabId };
  let attached = false;
  try {
    checkAbort(signal);
    await chrome.debugger.attach(root, '1.3');
    attached = true;
    checkAbort(signal);
    return await operation(root);
  } finally {
    if (attached) await chrome.debugger.detach(root).catch(() => {});
    unlock();
    if (queues.get(tabId) === tail) queues.delete(tabId);
  }
}

function send<T>(
  session: DebuggerSession,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<T> {
  checkAbort(signal);
  return waitFor(chrome.debugger.sendCommand(session, method, params) as Promise<T>, signal);
}

async function markDocument(tabId: number, documentId: string, marker: string): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    world: 'ISOLATED',
    injectImmediately: true,
    args: [marker],
    func: (key: string) => {
      Object.defineProperty(globalThis, key, { value: true, configurable: true });
    },
  });
}

async function unmarkDocument(tabId: number, documentId: string, marker: string): Promise<void> {
  await chrome.scripting
    .executeScript({
      target: { tabId, documentIds: [documentId] },
      world: 'ISOLATED',
      injectImmediately: true,
      args: [marker],
      func: (key: string) => {
        Reflect.deleteProperty(globalThis, key);
      },
    })
    .catch(() => {});
}

export async function evaluateDocument(
  tabId: number,
  documentId: string,
  expression: string,
  signal: AbortSignal,
): Promise<unknown> {
  checkAbort(signal);
  const marker = `__agentic_document_${crypto.randomUUID().replaceAll('-', '')}`;
  await markDocument(tabId, documentId, marker);
  try {
    return await withDebugger(tabId, signal, async (root) => {
      const contexts = new Map<string, Map<string, ExecutionContext>>();
      const pendingChildren = new Set<Promise<void>>();
      let childSessionsUnavailable = false;
      const contextStore = (sessionId?: string) => {
        const id = sessionId ?? '';
        let store = contexts.get(id);
        if (!store) contexts.set(id, (store = new Map()));
        return store;
      };

      const enableTargetAutoAttach = async (session: DebuggerSession) => {
        await send(session, 'Runtime.enable', {}, signal);
        try {
          await send(
            session,
            'Target.setAutoAttach',
            {
              autoAttach: true,
              waitForDebuggerOnStart: false,
              flatten: true,
              filter: [{ type: 'iframe', exclude: false }],
            },
            signal,
          );
        } catch {
          checkAbort(signal);
          childSessionsUnavailable = true;
        }
      };

      const onEvent = (source: DebuggerSession, method: string, params?: object) => {
        if (source.tabId !== tabId) return;
        const event = (params ?? {}) as Record<string, unknown>;
        if (method === 'Runtime.executionContextCreated') {
          const data = event.context as ExecutionContext | undefined;
          if (data?.uniqueId) {
            contextStore(source.sessionId).set(data.uniqueId, data);
          }
        } else if (method === 'Runtime.executionContextDestroyed') {
          const id = event.executionContextUniqueId;
          if (typeof id === 'string') contextStore(source.sessionId).delete(id);
        } else if (method === 'Runtime.executionContextsCleared') {
          contextStore(source.sessionId).clear();
        } else if (method === 'Target.detachedFromTarget') {
          const id = event.sessionId;
          if (typeof id === 'string') contexts.delete(id);
        } else if (method === 'Target.attachedToTarget') {
          const attached = event as unknown as TargetAttached;
          if (attached.targetInfo?.type !== 'iframe' || typeof attached.sessionId !== 'string')
            return;
          const child = { tabId, sessionId: attached.sessionId };
          let task!: Promise<void>;
          task = enableTargetAutoAttach(child)
            .catch(() => {
              childSessionsUnavailable = true;
            })
            .finally(() => pendingChildren.delete(task));
          pendingChildren.add(task);
        }
      };

      chrome.debugger.onEvent.addListener(onEvent);
      try {
        await enableTargetAutoAttach(root);
        const markerExpression = `globalThis[${JSON.stringify(marker)}] === true`;
        const sightings = new Set<string>();
        const deadline = performance.now() + 1500;
        let selected: { session: DebuggerSession; contextId: string } | undefined;
        do {
          while (pendingChildren.size) await waitFor(Promise.all([...pendingChildren]), signal);
          for (const [sessionId, store] of contexts) {
            const session = sessionId ? { tabId, sessionId } : root;
            const values = [...store.values()];
            for (const isolated of values) {
              const frameId = isolated.auxData?.frameId;
              if (
                !isolated.uniqueId ||
                !frameId ||
                isolated.auxData?.isDefault !== false ||
                sightings.has(isolated.uniqueId)
              )
                continue;
              const main = values.find(
                (context) =>
                  context.auxData?.isDefault === true && context.auxData.frameId === frameId,
              );
              if (!main?.uniqueId) continue;
              sightings.add(isolated.uniqueId);
              const result = await send<{ result?: { value?: unknown } }>(
                session,
                'Runtime.evaluate',
                {
                  expression: markerExpression,
                  uniqueContextId: isolated.uniqueId,
                  returnByValue: true,
                },
                signal,
              );
              if (result.result?.value === true) {
                selected = { session, contextId: main.uniqueId };
                break;
              }
            }
            if (selected) break;
          }
          if (!selected && performance.now() < deadline)
            await waitFor(new Promise<void>((resolve) => setTimeout(resolve, 60)), signal);
        } while (!selected && performance.now() < deadline);

        if (!selected) {
          throw new BrowserError(
            'browser_page_error',
            childSessionsUnavailable
              ? 'The frame execution context is unavailable. Cross-site evaluation requires Chrome 125 or later.'
              : 'The selected document changed before evaluation could start.',
          );
        }

        const result = await send<{
          result?: { type: string; value?: unknown; unserializableValue?: string };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>(
          selected.session,
          'Runtime.evaluate',
          {
            expression,
            uniqueContextId: selected.contextId,
            returnByValue: true,
            awaitPromise: true,
            timeout: 30_000,
          },
          signal,
        );
        if (result.exceptionDetails) {
          throw new BrowserError(
            'browser_page_error',
            result.exceptionDetails.exception?.description ??
              result.exceptionDetails.text ??
              'Page evaluation failed.',
          );
        }
        if (result.result?.type === 'undefined') return null;
        if (!result.result || !('value' in result.result)) {
          throw new BrowserError('browser_page_error', 'Page evaluation must return a JSON value.');
        }
        return result.result.value;
      } finally {
        chrome.debugger.onEvent.removeListener(onEvent);
      }
    });
  } finally {
    await unmarkDocument(tabId, documentId, marker);
  }
}

export async function captureTab(
  tabId: number,
  options: ScreenshotOptions | undefined,
  signal: AbortSignal,
): Promise<Image> {
  return withDebugger(tabId, signal, async (root) => {
    let clip = options?.clip;
    if (!clip && options?.fullPage) {
      const metrics = await send<{
        cssContentSize?: { x: number; y: number; width: number; height: number };
      }>(root, 'Page.getLayoutMetrics', {}, signal);
      if (!metrics.cssContentSize) {
        throw new BrowserError('browser_page_error', 'Chrome did not return page dimensions.');
      }
      const { x, y, width, height } = metrics.cssContentSize;
      clip = { x, y, width, height };
    }
    const result = await send<{ data: string }>(
      root,
      'Page.captureScreenshot',
      {
        format: 'png',
        fromSurface: true,
        ...(clip ? { clip: { ...clip, scale: 1 }, captureBeyondViewport: true } : {}),
      },
      signal,
    );
    if (result.data.length >= MAX_WIRE_BYTES) {
      throw new BrowserError(
        'browser_result_too_large',
        'The screenshot exceeds the WebSocket limit. Use a smaller clip.',
      );
    }
    return { mimeType: 'image/png', data: result.data };
  });
}

export async function clickAt(
  tabId: number,
  x: number,
  y: number,
  signal: AbortSignal,
): Promise<null> {
  return withDebugger(tabId, signal, async (root) => {
    await chrome.debugger.sendCommand(root, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(root, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    return null;
  });
}

export async function scrollAt(
  tabId: number,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
  signal: AbortSignal,
): Promise<null> {
  return withDebugger(tabId, signal, async (root) => {
    await send(
      root,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseWheel',
        x,
        y,
        deltaX,
        deltaY,
      },
      signal,
    );
    return null;
  });
}
