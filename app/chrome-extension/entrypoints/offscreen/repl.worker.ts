import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import {
  BrowserError,
  errorDetails,
  type BrowserCall,
  type ReplResult,
  type WorkerMessage,
  type WorkerRequest,
} from '../../agentic/protocol';

// Only these two callbacks cross the boundary from evaluated JavaScript to the extension.
const sdk = String.raw`(send, emit) => {
  const calls = new Map();
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const functionSource = Function.prototype.toString;
  let sequence = 0;

  function rpc(request) {
    return new Promise((resolve, reject) => {
      const id = String(++sequence);
      calls.set(id, { resolve, reject });
      send(id, stringify(request));
    });
  }

  function text(value, label) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError(label + ' must be a nonempty string');
    }
    return value;
  }

  function number(value, label) {
    if (!Number.isFinite(value)) throw new TypeError(label + ' must be a finite number');
    return value;
  }

  function timeout(options) {
    const ms = options?.timeoutMs ?? 10000;
    if (!Number.isSafeInteger(ms) || ms < 0) throw new TypeError('timeoutMs must be a nonnegative integer');
    return ms;
  }

  function screenshot(options) {
    if (options === undefined) return;
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Screenshot options must be an object');
    }
    const { fullPage, clip } = options;
    if (fullPage !== undefined && typeof fullPage !== 'boolean') throw new TypeError('fullPage must be a boolean');
    if (clip === undefined) return { fullPage };
    if (fullPage) throw new TypeError('Choose either a full-page screenshot or a clip');
    if (!clip || typeof clip !== 'object') throw new TypeError('clip must be a rectangle');
    const { x, y, width, height } = clip;
    if (number(x, 'clip.x') < 0 || number(y, 'clip.y') < 0 ||
        number(width, 'clip.width') <= 0 || number(height, 'clip.height') <= 0) {
      throw new TypeError('Clip coordinates must be nonnegative with positive dimensions');
    }
    return { clip: { x, y, width, height } };
  }

  function locator(scope, target) {
    const query = (type, params) => rpc({ op: 'element.query', ...scope, target, query: { type, ...params } });
    return Object.freeze({
      click: () => rpc({ op: 'element.click', ...scope, target }),
      fill: (value) => {
        if (typeof value !== 'string') throw new TypeError('Value must be a string');
        return rpc({ op: 'element.fill', ...scope, target, value });
      },
      press: (key) => rpc({ op: 'element.press', ...scope, target, value: text(key, 'Key') }),
      nth: (index) => {
        if (!Number.isSafeInteger(index) || index < 0) throw new TypeError('Index must be a nonnegative integer');
        return locator(scope, { ...target, index });
      },
      count: () => query('count'),
      textContent: () => query('textContent'),
      innerText: () => query('innerText'),
      getAttribute: (name) => query('getAttribute', { name: text(name, 'Attribute name') }),
      isVisible: () => query('isVisible'),
      isEnabled: () => query('isEnabled'),
      setChecked: (checked) => {
        if (typeof checked !== 'boolean') throw new TypeError('Checked state must be a boolean');
        return query('setChecked', { checked });
      },
      selectOption: (value) => {
        const values = Array.isArray(value) ? value : [value];
        if (!values.every((item) => typeof item === 'string')) throw new TypeError('Option values must be strings');
        return query('selectOption', { values });
      },
      waitFor: (options) => {
        const state = options?.state ?? 'visible';
        if (!['attached', 'detached', 'visible', 'hidden', 'actionable'].includes(state)) {
          throw new TypeError('Unknown locator wait state');
        }
        return rpc({ op: 'element.wait', ...scope, target, state, timeoutMs: timeout(options) });
      },
      screenshot: () => rpc({ op: 'element.screenshot', ...scope, target }),
    });
  }

  function documentApi(tabId, documentId) {
    const scope = { tabId, documentId };
    return {
      domSnapshot: () => rpc({ op: 'tab.snapshot', ...scope }),
      locator: (selector) => locator(scope, { selector: text(selector, 'Selector') }),
      ref: (ref) => locator(scope, { ref: text(ref, 'Reference') }),
      getByRole: (role, options) => locator(scope, {
        role: text(role, 'Role'),
        name: options?.name === undefined ? undefined : text(options.name, 'Accessible name'),
      }),
      getByText: (value) => locator(scope, { text: text(value, 'Text') }),
      getByLabel: (value) => locator(scope, { label: text(value, 'Label') }),
      evaluate: (fn, arg) => {
        if (typeof fn !== 'function') throw new TypeError('evaluate requires a function');
        const argument = stringify(arg) ?? 'undefined';
        const expression = '(' + functionSource.call(fn) + ')(' + argument + ')';
        return rpc({ op: 'page.evaluate', ...scope, expression });
      },
    };
  }

  function dialogHandle(tabId, dialog) {
    if (dialog === null) return undefined;
    const { id, ...details } = dialog;
    return Object.freeze({
      ...details,
      async accept(value) {
        if (value !== undefined && (details.type !== 'prompt' || typeof value !== 'string')) {
          throw new TypeError('Only a prompt accepts a string value');
        }
        await rpc({ op: 'tab.handleJsDialog', tabId, id, accept: true, text: value });
      },
      async dismiss() {
        await rpc({ op: 'tab.handleJsDialog', tabId, id, accept: false });
      },
    });
  }

  function consoleLogOptions(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Console log options must be an object');
    }
    const { filter, levels, limit = 100 } = options;
    if (filter !== undefined && typeof filter !== 'string') throw new TypeError('filter must be a string');
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
    if (levels === undefined) return { filter, limit };
    if (!Array.isArray(levels) || levels.length === 0) throw new TypeError('levels must be a nonempty array');
    const normalized = Array.from(levels, (level) => {
      if (level === 'warning') return 'warn';
      if (!['debug', 'info', 'log', 'warn', 'error'].includes(level)) throw new TypeError('Unknown console log level');
      return level;
    });
    return { filter, levels: normalized, limit };
  }

  function tab(id) {
    return Object.freeze({
      id,
      ...documentApi(id),
      goto: (url) => rpc({ op: 'tab.goto', tabId: id, url: text(url, 'URL') }),
      url: () => rpc({ op: 'tab.url', tabId: id }),
      title: () => rpc({ op: 'tab.title', tabId: id }),
      close: () => rpc({ op: 'tab.close', tabId: id }),
      reload: () => rpc({ op: 'tab.reload', tabId: id }),
      back: () => rpc({ op: 'tab.back', tabId: id }),
      forward: () => rpc({ op: 'tab.forward', tabId: id }),
      waitForURL: (url, options) => rpc({
        op: 'tab.waitForURL', tabId: id, url: text(url, 'URL'), timeoutMs: timeout(options),
      }),
      waitForLoadState: (options) => rpc({
        op: 'tab.waitForLoadState', tabId: id, timeoutMs: timeout(options),
      }),
      getJsDialog: async () => dialogHandle(id, await rpc({ op: 'tab.getJsDialog', tabId: id })),
      waitForJsDialog: async (options) => dialogHandle(id, await rpc({
        op: 'tab.waitForJsDialog', tabId: id, timeoutMs: timeout(options),
      })),
      dev: Object.freeze({
        logs: (options) => rpc({ op: 'tab.dev.logs', tabId: id, options: consoleLogOptions(options) }),
      }),
      frames: Object.freeze({
        list: () => rpc({ op: 'frames.list', tabId: id }),
        get: async (documentId) => {
          await rpc({ op: 'frames.get', tabId: id, documentId: text(documentId, 'Document ID') });
          return Object.freeze({ documentId, ...documentApi(id, documentId) });
        },
      }),
      screenshot: (options) => rpc({ op: 'tab.screenshot', tabId: id, options: screenshot(options) }),
      clickAt: (x, y) => rpc({ op: 'tab.clickAt', tabId: id, x: number(x, 'x'), y: number(y, 'y') }),
      scrollAt: (x, y, deltaX, deltaY) => rpc({
        op: 'tab.scrollAt', tabId: id, x: number(x, 'x'), y: number(y, 'y'),
        deltaX: number(deltaX, 'deltaX'), deltaY: number(deltaY, 'deltaY'),
      }),
    });
  }

  const tabs = Object.freeze({
    list: () => rpc({ op: 'tabs.list' }),
    selected: async () => {
      const id = await rpc({ op: 'tabs.selected' });
      return id === null ? null : tab(id);
    },
    get: async (id) => {
      if (!Number.isSafeInteger(id) || id < 0) throw new TypeError('Tab ID must be a nonnegative integer');
      await rpc({ op: 'tab.get', tabId: id });
      return tab(id);
    },
    new: async (url) => tab(await rpc({ op: 'tabs.new', url: url === undefined ? undefined : text(url, 'URL') })),
  });

  Object.defineProperties(globalThis, {
    browser: { value: Object.freeze({ tabs }) },
    nodeRepl: { value: Object.freeze({
      write(value) {
        const json = stringify(value, null, 2);
        const output = typeof value === 'string' ? value : json ?? String(value);
        const structured = value !== null && typeof value === 'object' && !Array.isArray(value) ? json : '';
        emit('text', output, structured ?? '');
      },
      emitImage(image) {
        if (!image || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mimeType) ||
            typeof image.data !== 'string' || image.data.length === 0) {
          throw new TypeError('Image requires a supported mimeType and base64 data');
        }
        emit('image', image.data, image.mimeType);
      },
    }) },
  });

  return {
    settle(id, raw) {
      const action = calls.get(id);
      if (!action) return;
      calls.delete(id);
      const reply = parse(raw);
      if (reply.error) {
        const error = new Error(reply.error.message);
        error.code = reply.error.code;
        action.reject(error);
      } else {
        action.resolve(reply.value);
      }
    },
    clear() { calls.clear(); },
  };
}`;

interface Run {
  id: string;
  result: ReplResult;
}

let current: Run | undefined;

function send(message: WorkerMessage) {
  self.postMessage(message);
}

function errorText(context: QuickJSContext, handle: QuickJSHandle): string {
  const error: unknown = context.dump(handle);
  if (typeof error === 'object' && error !== null && 'message' in error)
    return String(error.message);
  return String(error);
}

function drainJobs(context: QuickJSContext) {
  const result = context.runtime.executePendingJobs();
  if (result.error) {
    const error = errorText(context, result.error);
    result.error.dispose();
    throw new Error(error);
  }
}

async function initialize() {
  const module = await newQuickJSWASMModuleFromVariant(variant);
  const context = module.newContext();
  context.runtime.setMemoryLimit(64 * 1024 * 1024);
  context.runtime.setMaxStackSize(1024 * 1024);

  const callBrowser = context.newFunction('send', (id, raw) => {
    if (!current) return;
    send({
      type: 'browser',
      runId: current.id,
      callId: context.getString(id),
      call: JSON.parse(context.getString(raw)) as BrowserCall,
    });
  });
  const emit = context.newFunction('emit', (kind, value, metadata) => {
    if (!current) return;
    if (context.getString(kind) === 'image') {
      current.result.content.push({
        type: 'image',
        data: context.getString(value),
        mimeType: context.getString(metadata),
      });
      return;
    }
    current.result.content.push({ type: 'text', text: context.getString(value) });
    const structured = context.getString(metadata);
    if (structured) {
      const value: unknown = JSON.parse(structured);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        current.result.structuredContent = value as Record<string, unknown>;
      }
    }
  });
  const factory = context.unwrapResult(context.evalCode(sdk));
  const controller = context.unwrapResult(
    context.callFunction(factory, context.undefined, callBrowser, emit),
  );
  const settle = context.getProp(controller, 'settle');
  const clear = context.getProp(controller, 'clear');
  controller.dispose();
  factory.dispose();
  callBrowser.dispose();
  emit.dispose();
  return { context, settle, clear };
}

async function evaluate(
  kernel: Awaited<ReturnType<typeof initialize>>,
  message: Extract<WorkerRequest, { type: 'eval' }>,
) {
  const { context, clear } = kernel;
  const run: Run = { id: message.runId, result: { content: [] } };
  current = run;
  let evaluation: QuickJSHandle | undefined;
  try {
    evaluation = context.unwrapResult(
      context.evalCode(`(async () => {\n${message.code}\n})()`, 'browser.repl.js'),
    );
    const settled = context.resolvePromise(evaluation);
    drainJobs(context);
    const result = await settled;
    if (result.error) {
      const message = errorText(context, result.error);
      result.error.dispose();
      throw new Error(message);
    }
    result.value.dispose();
  } catch (error) {
    run.result.isError = true;
    run.result.content.push({ type: 'text', text: errorDetails(error).message });
  } finally {
    evaluation?.dispose();
    current = undefined;
    context.unwrapResult(context.callFunction(clear, context.undefined)).dispose();
  }
  send({ type: 'result', runId: run.id, reply: { value: run.result } });
}

void initialize().then(
  (kernel) => {
    self.onmessage = (event: MessageEvent<WorkerRequest>) => {
      const message = event.data;
      if (message.type === 'eval') {
        void evaluate(kernel, message).catch((error: unknown) => {
          send({ type: 'result', runId: message.runId, reply: { error: errorDetails(error) } });
        });
        return;
      }
      if (current?.id !== message.runId) return;
      const { context, settle } = kernel;
      const id = context.newString(message.callId);
      const reply = context.newString(JSON.stringify(message.reply));
      try {
        context.unwrapResult(context.callFunction(settle, context.undefined, id, reply)).dispose();
        drainJobs(context);
      } catch (error) {
        throw new BrowserError('browser_runtime_error', errorDetails(error).message);
      } finally {
        id.dispose();
        reply.dispose();
      }
    };
    send({ type: 'ready' });
  },
  (error: unknown) => {
    send({ type: 'startup-error', error: errorDetails(error) });
  },
);
