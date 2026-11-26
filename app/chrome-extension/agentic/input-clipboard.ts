import type { ClipboardItemData } from './input-edit';

export class SessionClipboard {
  items: ClipboardItemData[] = [];

  write(items: ClipboardItemData[]) {
    if (!Array.isArray(items) || !items.length)
      throw new TypeError('Clipboard write requires at least one item.');
    this.items = items.map((item) => {
      if (!item || !Array.isArray(item.entries) || !item.entries.length)
        throw new TypeError('Clipboard items must contain MIME entries.');
      if (
        item.presentationStyle !== undefined &&
        !['unspecified', 'inline', 'attachment'].includes(item.presentationStyle)
      )
        throw new TypeError('Invalid clipboard presentation style.');
      const entries = item.entries.map((entry) => {
        if (
          !entry ||
          typeof entry.mimeType !== 'string' ||
          !entry.mimeType ||
          (typeof entry.text === 'string') === (typeof entry.base64 === 'string')
        )
          throw new TypeError('A clipboard entry needs a MIME type and either text or base64.');
        if (typeof entry.base64 === 'string') {
          atob(entry.base64);
          return { mimeType: entry.mimeType, base64: entry.base64 };
        }
        return { mimeType: entry.mimeType, text: entry.text };
      });
      return item.presentationStyle
        ? { entries, presentationStyle: item.presentationStyle }
        : { entries };
    });
  }
}

// Runs in the web document. The CDP binding carries only virtual clipboard requests.
function installClipboard(key: string) {
  const scope = window as unknown as Record<string, (message: string) => void>;
  const binding = scope[key];
  const cleanupKey = Symbol.for(key);
  const hooks = window as unknown as Record<symbol, (() => void) | undefined>;
  hooks[cleanupKey]?.();
  Reflect.deleteProperty(scope, key);
  const native = navigator.clipboard;
  if (!native || !window.isSecureContext) return;
  let serial = 0;
  const pending = new Map<
    number,
    { resolve: (items: ClipboardItemData[]) => void; reject: (error: Error) => void }
  >();
  async function request(
    operation: 'read' | 'write',
    items?: ClipboardItemData[],
  ): Promise<ClipboardItemData[]> {
    const activated = navigator.userActivation.isActive;
    const permission = await navigator.permissions.query({
      name: ('clipboard-' + operation) as PermissionName,
    });
    if (
      !document.hasFocus() ||
      permission.state === 'denied' ||
      (permission.state === 'prompt' && !activated)
    )
      throw new DOMException(
        'Clipboard access is not allowed in this document.',
        'NotAllowedError',
      );
    return new Promise((resolve, reject) => {
      const id = ++serial;
      pending.set(id, { resolve, reject });
      binding(JSON.stringify({ id, operation, items }));
    });
  }
  function asBlob(entry: ClipboardItemData['entries'][number]) {
    const data = entry.text ?? Uint8Array.from(atob(entry.base64!), (char) => char.charCodeAt(0));
    return new Blob([data], { type: entry.mimeType });
  }
  const virtual = {
    async readText() {
      const entry = (await request('read'))
        .flatMap((item) => item.entries)
        .find((entry) => entry.mimeType === 'text/plain');
      return entry ? asBlob(entry).text() : '';
    },
    async read() {
      return (await request('read')).map((item) => {
        const blobs = Object.fromEntries(
          item.entries.map((entry) => [entry.mimeType, asBlob(entry)]),
        );
        if (typeof ClipboardItem === 'function')
          return new ClipboardItem(blobs, { presentationStyle: item.presentationStyle });
        return {
          types: Object.keys(blobs),
          presentationStyle: item.presentationStyle ?? 'unspecified',
          async getType(type: string) {
            if (!(type in blobs))
              throw new DOMException('Missing clipboard type: ' + type, 'NotFoundError');
            return blobs[type];
          },
        };
      });
    },
    async writeText(value: string) {
      if (!arguments.length) throw new TypeError('writeText requires text.');
      await request('write', [
        {
          entries: [{ mimeType: 'text/plain', text: String(value) }],
          presentationStyle: 'unspecified',
        },
      ]);
    },
    async write(items: ClipboardItem[]) {
      if (!items.length) return;
      const data = await Promise.all(
        Array.from(items, async (item) => ({
          entries: await Promise.all(
            item.types.map(async (mimeType) => {
              const blob = await item.getType(mimeType);
              if (mimeType.startsWith('text/')) return { mimeType, text: await blob.text() };
              const bytes = new Uint8Array(await blob.arrayBuffer());
              let raw = '';
              for (let i = 0; i < bytes.length; i += 0x4000)
                raw += String.fromCharCode(...bytes.subarray(i, i + 0x4000));
              return { mimeType, base64: btoa(raw) };
            }),
          ),
          presentationStyle: item.presentationStyle,
        })),
      );
      await request('write', data);
    },
  };
  const restores: Array<() => void> = [];
  function replace(object: object, property: string, value: unknown) {
    const original = Object.getOwnPropertyDescriptor(object, property);
    Object.defineProperty(object, property, { value, writable: true, configurable: true });
    restores.push(() => {
      if (Object.getOwnPropertyDescriptor(object, property)?.value !== value) return;
      if (original) Object.defineProperty(object, property, original);
      else Reflect.deleteProperty(object, property);
    });
  }
  for (const [name, method] of Object.entries(virtual))
    if (name in native) replace(native, name, method);
  hooks[cleanupKey] = () => {
    for (const restore of restores) restore();
    for (const { reject } of pending.values()) reject(new Error('The browser lease ended.'));
    pending.clear();
    if (scope[key] === binding) Reflect.deleteProperty(scope, key);
    delete hooks[cleanupKey];
  };
  return (
    id: number,
    error: { name: string; message: string } | undefined,
    items?: ClipboardItemData[],
  ) => {
    const response = pending.get(id);
    if (!response) return;
    pending.delete(id);
    if (error) response.reject(new DOMException(error.message, error.name));
    else response.resolve(items ?? []);
  };
}

type Target = chrome.debugger.DebuggerSession;
interface ClipboardContext {
  id: number;
  uniqueId: string;
  origin: string;
  auxData?: { isDefault?: boolean; frameId?: string };
}
interface Installation {
  target: Target;
  frameId: string;
  uniqueId: string;
  ready: Promise<string | undefined>;
}

export class PageClipboard {
  private readonly binding = '__agenticClipboard_' + crypto.randomUUID().replaceAll('-', '');
  private readonly contexts = new Map<string, Installation>();
  private needsRestore = false;
  active = false;

  constructor(private readonly data: SessionClipboard) {}

  add(target: Target, context: ClipboardContext) {
    if (
      !this.active ||
      !context.auxData?.isDefault ||
      !context.auxData.frameId ||
      !/^https?:\/\//.test(context.origin)
    )
      return;
    const id = (target.sessionId ?? '') + '/' + context.id;
    if (this.contexts.get(id)?.uniqueId === context.uniqueId) return;
    const ready = this.install(target, context);
    this.contexts.set(id, {
      target,
      frameId: context.auxData.frameId,
      uniqueId: context.uniqueId,
      ready,
    });
    this.needsRestore = true;
    void ready.catch(() => {});
  }

  private async install(target: Target, context: ClipboardContext) {
    await chrome.debugger.sendCommand(target, 'Runtime.addBinding', {
      name: this.binding,
      executionContextId: context.id,
    });
    const response = (await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      uniqueContextId: context.uniqueId,
      expression: '(' + installClipboard.toString() + ')(' + JSON.stringify(this.binding) + ')',
    })) as { result: { objectId?: string }; exceptionDetails?: { text: string } };
    if (response.exceptionDetails)
      throw new Error(response.exceptionDetails?.text ?? 'Could not connect the page clipboard.');
    return response.result.objectId;
  }

  async ready() {
    await Promise.all(
      [...this.contexts.entries()].map(async ([id, context]) => {
        try {
          await context.ready;
        } catch (error) {
          if (this.contexts.get(id) === context) throw error;
        }
      }),
    );
  }

  forget(target: Target, uniqueId?: string) {
    for (const [key, context] of this.contexts) {
      if (
        target.sessionId === context.target.sessionId &&
        (!uniqueId || context.uniqueId === uniqueId)
      )
        this.contexts.delete(key);
    }
  }

  async receive(
    source: Target,
    event: { name: string; executionContextId: number; payload: string },
  ) {
    if (event.name !== this.binding) return;
    const key = (source.sessionId ?? '') + '/' + event.executionContextId;
    const context = this.contexts.get(key);
    if (!context) return;
    let message;
    try {
      message = JSON.parse(event.payload);
    } catch {
      return;
    }
    if (!Number.isSafeInteger(message?.id)) return;
    const objectId = await context.ready.catch(() => undefined);
    if (!objectId) return;
    let items, error;
    try {
      // Read Chromium's effective policy for the requesting frame, including the embedding parent's rules.
      const { states } = (await chrome.debugger.sendCommand(
        source,
        'Page.getPermissionsPolicyState',
        {
          frameId: context.frameId,
        },
      )) as { states: Array<{ feature: string; allowed: boolean }> };
      if (this.contexts.get(key) !== context) return;
      if (
        !states.some((state) => state.feature === 'clipboard-' + message.operation && state.allowed)
      )
        throw new DOMException(
          'Clipboard access is blocked by this frame’s Permissions Policy.',
          'NotAllowedError',
        );
      if (message.operation === 'read') items = this.data.items;
      else if (message.operation === 'write') this.data.write(message.items);
      else throw new TypeError('Unknown clipboard operation.');
    } catch (err) {
      error =
        err instanceof Error
          ? { name: err.name, message: err.message }
          : { name: 'Error', message: String(err) };
    }
    const args = [message.id, error, items].map((value) => ({ value }));
    await chrome.debugger
      .sendCommand(source, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function(id,error,items){ this(id,error,items); }',
        arguments: args,
      })
      .catch(() => {}); // A navigation can destroy the requesting context before its promise settles.
  }

  async restore(tabId: number) {
    this.active = false;
    const installing = [...this.contexts.values()].map((context) => context.ready);
    this.contexts.clear();
    if (!this.needsRestore) return;
    this.needsRestore = false;
    await Promise.allSettled(installing);
    // Scripting also restores handed-off documents after Chrome detaches or a modal dialog closes.
    await chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        injectImmediately: true,
        args: [this.binding],
        func: (key: string) => {
          (window as unknown as Record<symbol, (() => void) | undefined>)[Symbol.for(key)]?.();
        },
      })
      .catch(() => {}); // Closed or navigated tabs have already discarded their documents.
  }
}
