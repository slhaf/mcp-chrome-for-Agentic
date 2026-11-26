import { ConsoleLogBuffer, type ConsoleLogOptions } from './console-logs';
import { PageClipboard, SessionClipboard } from './input-clipboard';
import {
  BrowserError,
  MAX_WIRE_BYTES,
  type Image,
  type JsDialog,
  type ScreenshotOptions,
} from './protocol';

type Target = chrome.debugger.DebuggerSession;

interface ExecutionContext {
  id: number;
  uniqueId: string;
  origin: string;
  auxData?: { frameId?: string; isDefault?: boolean };
}

export function waitForSignal<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
    void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

export function send<T>(
  target: Target,
  method: string,
  params: object,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  return waitForSignal(chrome.debugger.sendCommand(target, method, params) as Promise<T>, signal);
}

export class DebuggerTab {
  readonly target: { tabId: number };
  readonly ready: Promise<void>;
  private readonly frameTargets = new Map<string, Target>();
  private readonly attachment: Promise<void>;
  private readonly lifetime = new AbortController();
  private readonly dialogListeners = new Set<(dialog: JsDialog) => void>();
  private readonly contexts = new Map<string, Map<string, ExecutionContext>>();
  private readonly pendingChildren = new Set<Promise<void>>();
  private childSessionsUnavailable = false;
  private readonly runtime: Promise<void>;
  private readonly logs = new ConsoleLogBuffer();
  private readonly axTargets = new Set<string>();
  private axRoot?: { id: string; loaderId: string };
  private axNavigation = false;
  private axActionPending = false;
  private lastAXUpdate = 0;
  private readonly clipboard: PageClipboard;
  private attached = false;
  private queue = Promise.resolve();
  private handlingDialog?: string;
  dialog?: JsDialog;

  constructor(
    tabId: number,
    private readonly forget: () => void,
    clipboard: SessionClipboard,
  ) {
    this.target = { tabId };
    this.clipboard = new PageClipboard(clipboard);
    this.attachment = chrome.debugger.attach(this.target, '1.3').then(() => {
      this.attached = true;
      chrome.debugger.onEvent.addListener(this.onEvent);
      chrome.debugger.onDetach.addListener(this.onDetach);
    });
    this.ready = this.attachment.then(() =>
      send(this.target, 'Page.enable', {}, this.lifetime.signal),
    );
    this.runtime = this.ready.then(() => this.enableRuntime(this.target));
    void this.runtime.catch(() => {});
  }

  private readonly onDetach = (source: Target) => {
    if (source.tabId !== this.target.tabId) return;
    void this.clipboard.restore(this.target.tabId);
    this.forget();
    this.stopListening();
  };

  private stopListening() {
    this.attached = false;
    this.dialog = undefined;
    chrome.debugger.onEvent.removeListener(this.onEvent);
    chrome.debugger.onDetach.removeListener(this.onDetach);
    this.lifetime.abort(
      new BrowserError('browser_page_error', 'Chrome detached the tab debugger.'),
    );
  }

  async close() {
    await this.attachment.catch(() => {});
    if (!this.attached) return;
    const restoring = this.clipboard.restore(this.target.tabId);
    if (!this.dialog) await restoring;
    this.stopListening();
    await chrome.debugger.detach(this.target).catch(() => {});
  }

  async removeTab() {
    // Closing a page may itself open a beforeunload dialog. Keep the debugger attached until Chrome closes it.
    let failed!: (error: unknown) => void;
    const failure = new Promise<never>((_, reject) => {
      failed = reject;
    });
    const handle = (dialog: JsDialog) =>
      this.handleDialog(dialog.id, dialog.type === 'beforeunload', undefined, this.lifetime.signal);
    const opened = (dialog: JsDialog) => {
      void handle(dialog).catch(failed);
    };
    this.dialogListeners.add(opened);
    try {
      if (this.dialog) await handle(this.dialog);
      await Promise.race([chrome.tabs.remove(this.target.tabId), failure]);
    } finally {
      this.dialogListeners.delete(opened);
    }
  }

  private async enableRuntime(target: Target) {
    const signal = this.lifetime.signal;
    await send(target, 'Runtime.enable', {}, signal);
    try {
      await send(
        target,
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
      signal.throwIfAborted();
      this.childSessionsUnavailable = true;
    }
  }

  private contextStore(sessionId = '') {
    let contexts = this.contexts.get(sessionId);
    if (!contexts) this.contexts.set(sessionId, (contexts = new Map()));
    return contexts;
  }

  private readonly onEvent = (source: Target, method: string, params?: object) => {
    if (source.tabId !== this.target.tabId) return;
    if (method === 'Accessibility.nodesUpdated' || method === 'Accessibility.loadComplete') {
      this.lastAXUpdate = performance.now();
    } else if (!source.sessionId && method === 'Page.frameStartedLoading') {
      if ((params as { frameId: string }).frameId === this.axRoot?.id) {
        this.axActionPending = true;
        this.axNavigation = true;
      }
    } else if (!source.sessionId && method === 'Page.frameNavigated') {
      const { frame } = params as { frame: { id: string; loaderId: string; parentId?: string } };
      if (!frame.parentId) this.axRoot = frame;
    } else if (!source.sessionId && method === 'Page.lifecycleEvent') {
      const e = params as { frameId: string; loaderId: string; name: string };
      if (
        e.frameId === this.axRoot?.id &&
        e.loaderId === this.axRoot.loaderId &&
        (e.name === 'firstContentfulPaint' || e.name === 'firstPaint' || e.name === 'load')
      )
        this.axNavigation = false;
    } else if (!source.sessionId && method === 'Page.frameStoppedLoading') {
      if ((params as { frameId: string }).frameId === this.axRoot?.id) this.axNavigation = false;
    } else if (method === 'Page.javascriptDialogOpening' && !source.sessionId) {
      const opening = params as { type: JsDialog['type']; message: string; defaultPrompt?: string };
      const dialog: JsDialog = {
        id: crypto.randomUUID(),
        type: opening.type,
        message: opening.message,
      };
      if (dialog.type === 'prompt') dialog.defaultValue = opening.defaultPrompt ?? '';
      this.dialog = dialog;
      for (const listener of this.dialogListeners) listener(dialog);
    } else if (method === 'Page.javascriptDialogClosed' && !source.sessionId) {
      this.dialog = undefined;
    } else if (method === 'Runtime.executionContextCreated') {
      const { context } = params as { context: ExecutionContext };
      if (context.uniqueId) this.contextStore(source.sessionId).set(context.uniqueId, context);
      this.clipboard.add(source, context);
    } else if (method === 'Runtime.executionContextDestroyed') {
      const { executionContextUniqueId } = params as { executionContextUniqueId?: string };
      if (executionContextUniqueId) {
        this.contextStore(source.sessionId).delete(executionContextUniqueId);
        this.clipboard.forget(source, executionContextUniqueId);
      }
    } else if (method === 'Runtime.executionContextsCleared') {
      this.contextStore(source.sessionId).clear();
      this.clipboard.forget(source);
    } else if (method === 'Runtime.bindingCalled') {
      this.clipboard.receive(
        source,
        params as { name: string; executionContextId: number; payload: string },
      );
    } else if (method === 'Target.detachedFromTarget') {
      const { sessionId } = params as { sessionId: string };
      this.contexts.delete(sessionId);
      this.frameTargets.delete(sessionId);
      this.axTargets.delete(sessionId);
      this.clipboard.forget({ tabId: this.target.tabId, sessionId });
    } else if (method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = params as {
        sessionId: string;
        targetInfo: { type: string };
      };
      if (targetInfo.type !== 'iframe') return;
      const childTarget = { tabId: this.target.tabId, sessionId };
      this.frameTargets.set(sessionId, childTarget);
      const task = this.enableRuntime(childTarget)
        .catch(() => { this.childSessionsUnavailable = true; })
        .finally(() => this.pendingChildren.delete(task));
      this.pendingChildren.add(task);
    } else {
      this.logs.receive(method, params);
    }
  };

  async whilePageAvailable<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>) {
    const blocked = (dialog: JsDialog) =>
      new BrowserError(
        'browser_js_dialog_open',
        `A ${dialog.type} JavaScript dialog is open. Handle it with tab.getJsDialog().`,
      );
    if (this.dialog) throw blocked(this.dialog);

    const interrupted = new AbortController();
    const opened = (dialog: JsDialog) => interrupted.abort(blocked(dialog));
    this.dialogListeners.add(opened);
    const active = AbortSignal.any([signal, interrupted.signal]);
    try {
      active.throwIfAborted();
      return await waitForSignal(operation(active), active);
    } finally {
      this.dialogListeners.delete(opened);
    }
  }

  async ordered<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let unlock!: () => void;
    const done = new Promise<void>((resolve) => (unlock = resolve));
    this.queue = previous.then(() => done);
    try {
      await waitForSignal(previous, signal);
      signal.throwIfAborted();
      return await operation();
    } finally {
      unlock();
    }
  }

  async waitForDialog(timeoutMs: number, signal: AbortSignal): Promise<JsDialog> {
    if (this.dialog) return this.dialog;
    const deadline = new AbortController();
    const timer = setTimeout(
      () =>
        deadline.abort(
          new BrowserError('browser_wait_timeout', 'No JavaScript dialog opened in the tab.'),
        ),
      Math.min(timeoutMs, 0x7fffffff),
    );
    let opened!: (dialog: JsDialog) => void;
    const next = new Promise<JsDialog>((resolve) => (opened = resolve));
    this.dialogListeners.add(opened);
    try {
      return await waitForSignal(
        next,
        AbortSignal.any([signal, this.lifetime.signal, deadline.signal]),
      );
    } finally {
      clearTimeout(timer);
      this.dialogListeners.delete(opened);
    }
  }

  async handleDialog(
    id: string,
    accept: boolean,
    text: string | undefined,
    signal: AbortSignal,
  ): Promise<null> {
    const dialog = this.dialog;
    if (dialog?.id !== id || this.handlingDialog === id) {
      throw new BrowserError('browser_page_error', 'This JavaScript dialog is no longer active.');
    }
    this.handlingDialog = id;
    try {
      const promptText =
        accept && dialog.type === 'prompt' ? (text ?? dialog.defaultValue) : undefined;
      await send(this.target, 'Page.handleJavaScriptDialog', { accept, promptText }, signal);
      if (this.dialog?.id === id) this.dialog = undefined;
      return null;
    } finally {
      if (this.handlingDialog === id) this.handlingDialog = undefined;
    }
  }

  async documentContext(marker: string, signal: AbortSignal) {
    await waitForSignal(this.runtime, signal);
    const expression = `globalThis[${JSON.stringify(marker)}] === true`;
    const sightings = new Set<string>();
    const deadline = performance.now() + 1500;
    do {
      while (this.pendingChildren.size)
        await waitForSignal(Promise.all([...this.pendingChildren]), signal);
      for (const [sessionId, store] of this.contexts) {
        const target = sessionId ? { ...this.target, sessionId } : this.target;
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
            (context) => context.auxData?.isDefault === true && context.auxData.frameId === frameId,
          );
          if (!main?.uniqueId) continue;
          sightings.add(isolated.uniqueId);
          const result = await send<{ result?: { value?: unknown } }>(
            target,
            'Runtime.evaluate',
            {
              expression,
              uniqueContextId: isolated.uniqueId,
              returnByValue: true,
            },
            signal,
          );
          if (result.result?.value === true) return { target, contextId: main.uniqueId };
        }
      }
      if (performance.now() < deadline)
        await waitForSignal(new Promise<void>((resolve) => setTimeout(resolve, 60)), signal);
    } while (performance.now() < deadline);
    throw new BrowserError(
      'browser_page_error',
      this.childSessionsUnavailable
        ? 'The frame execution context is unavailable. Cross-site evaluation requires Chrome 125 or later.'
        : 'The selected document changed before evaluation could start.',
    );
  }

  mainContext(target: Target, frameId: string): string | undefined {
    const contexts = this.contexts.get(target.sessionId ?? '');
    return (
      contexts &&
      [...contexts.values()].find(
        (context) => context.auxData?.isDefault && context.auxData.frameId === frameId,
      )?.uniqueId
    );
  }

  noteInput() {
    this.axActionPending = true;
  }

  async prepareAX(signal: AbortSignal) {
    const targets = await this.attachedTargets(signal);
    await Promise.all(
      targets.map(async (target) => {
        const id = target.sessionId ?? '';
        if (this.axTargets.has(id)) return;
        if (!id) {
          const { frameTree } = await send<{
            frameTree: { frame: { id: string; loaderId: string } };
          }>(target, 'Page.getFrameTree', {}, signal);
          this.axRoot = frameTree.frame;
          await send(target, 'Page.setLifecycleEventsEnabled', { enabled: true }, signal);
        }
        await send(target, 'Accessibility.enable', {}, signal);
        this.axTargets.add(id);
      }),
    );
    if (!this.axActionPending) return;
    this.axActionPending = false;
    const started = performance.now();
    let readySince = started;
    do {
      const now = performance.now();
      if (this.axNavigation) readySince = now;
      else if (now - Math.max(readySince, this.lastAXUpdate) >= 100 || now - readySince >= 750)
        break;
      await waitForSignal(new Promise<void>((resolve) => setTimeout(resolve, 25)), signal);
    } while (performance.now() - started < 5000);
  }

  async enableClipboard(signal: AbortSignal) {
    const targets = await this.attachedTargets(signal);
    this.clipboard.active = true;
    for (const target of targets) {
      for (const context of this.contextStore(target.sessionId).values())
        this.clipboard.add(target, context);
    }
    await waitForSignal(this.clipboard.ready(), signal);
  }

  async attachedTargets(signal: AbortSignal): Promise<Target[]> {
    await waitForSignal(this.runtime, signal);
    while (this.pendingChildren.size)
      await waitForSignal(Promise.all([...this.pendingChildren]), signal);
    return [this.target, ...this.frameTargets.values()];
  }

  async consoleLogs(options: ConsoleLogOptions, signal: AbortSignal) {
    await this.attachedTargets(signal);
    return this.logs.read(options);
  }
}

export class BrowserDevTools {
  private readonly tabs = new Map<number, DebuggerTab>();
  readonly clipboard = new SessionClipboard();

  async open(tabId: number, signal: AbortSignal): Promise<DebuggerTab> {
    signal.throwIfAborted();
    let tab = this.tabs.get(tabId);
    if (!tab) {
      const session = new DebuggerTab(tabId, () => this.tabs.delete(tabId), this.clipboard);
      this.tabs.set(tabId, session);
      void session.ready.catch(async () => {
        await session.close();
        if (this.tabs.get(tabId) === session) this.tabs.delete(tabId);
      });
      tab = session;
    }
    await waitForSignal(tab.ready, signal);
    return tab;
  }

  async pageAction<T>(
    tabId: number,
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ) {
    let tab: DebuggerTab;
    try {
      tab = await this.open(tabId, signal);
    } catch {
      // Chrome can deny debugger access while its tab or scripting APIs remain available.
      signal.throwIfAborted();
      return waitForSignal(operation(signal), signal);
    }
    return tab.whilePageAvailable(signal, operation);
  }

  async debuggerAction<T>(
    tabId: number,
    signal: AbortSignal,
    operation: (session: DebuggerTab, signal: AbortSignal) => Promise<T>,
  ) {
    const tab = await this.open(tabId, signal);
    return tab.whilePageAvailable(signal, (active) =>
      tab.ordered(active, async () => {
        await tab.enableClipboard(active);
        tab.noteInput();
        return operation(tab, active);
      }),
    );
  }

  async removeTab(tabId: number) {
    try {
      const tab = await this.open(tabId, new AbortController().signal).catch(() => undefined);
      if (tab) await tab.removeTab();
      else await chrome.tabs.remove(tabId);
    } catch (error) {
      if (await chrome.tabs.get(tabId).catch(() => undefined)) throw error;
    }
  }

  async close() {
    await Promise.all([...this.tabs.values()].map((tab) => tab.close()));
    this.tabs.clear();
    this.clipboard.items = [];
  }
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
  tab: DebuggerTab,
  documentId: string,
  expression: string,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted();
  const { tabId } = tab.target;
  const marker = `__agentic_document_${crypto.randomUUID().replaceAll('-', '')}`;
  try {
    await waitForSignal(markDocument(tabId, documentId, marker), signal);
    const { target, contextId } = await tab.documentContext(marker, signal);
    const result = await send<{
      result?: { type: string; value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      target,
      'Runtime.evaluate',
      {
        expression,
        uniqueContextId: contextId,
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
    await waitForSignal(unmarkDocument(tabId, documentId, marker), signal).catch(() => {});
  }
}

export async function captureTab(
  root: Target,
  options: ScreenshotOptions | undefined,
  signal: AbortSignal,
  format: 'png' | 'jpeg' = 'jpeg',
): Promise<Image> {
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
      format,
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
  return { mimeType: `image/${format}`, data: result.data };
}

export async function clickAt(root: Target, x: number, y: number): Promise<null> {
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
}

export async function scrollAt(
  root: Target,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
  signal: AbortSignal,
): Promise<null> {
  await send(
    root,
    'Input.dispatchMouseEvent',
    { type: 'mouseWheel', x, y, deltaX, deltaY },
    signal,
  );
  return null;
}
