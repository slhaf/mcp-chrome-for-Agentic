(send, emit, fromBase64, outputBytes, browserId, makeInput, makeCapabilities, makePlaywright) => {
  const calls = new Map();
  const stringify = JSON.stringify;
  const parse = JSON.parse;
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
    if (!Number.isSafeInteger(ms) || ms < 0)
      throw new TypeError('timeoutMs must be a nonnegative integer');
    return ms;
  }

  function screenshot(options) {
    if (options === undefined) return;
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Screenshot options must be an object');
    }
    const { fullPage, clip } = options;
    if (fullPage !== undefined && typeof fullPage !== 'boolean')
      throw new TypeError('fullPage must be a boolean');
    if (clip === undefined) return { fullPage };
    if (fullPage) throw new TypeError('Choose either a full-page screenshot or a clip');
    if (!clip || typeof clip !== 'object') throw new TypeError('clip must be a rectangle');
    const { x, y, width, height } = clip;
    if (
      number(x, 'clip.x') < 0 ||
      number(y, 'clip.y') < 0 ||
      number(width, 'clip.width') <= 0 ||
      number(height, 'clip.height') <= 0
    ) {
      throw new TypeError('Clip coordinates must be nonnegative with positive dimensions');
    }
    return { clip: { x, y, width, height } };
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
    if (filter !== undefined && typeof filter !== 'string')
      throw new TypeError('filter must be a string');
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError('limit must be a positive integer');
    if (levels === undefined) return { filter, limit };
    if (!Array.isArray(levels) || levels.length === 0)
      throw new TypeError('levels must be a nonempty array');
    const normalized = Array.from(levels, (level) => {
      if (level === 'warning') return 'warn';
      if (!['debug', 'info', 'log', 'warn', 'error'].includes(level))
        throw new TypeError('Unknown console log level');
      return level;
    });
    return { filter, levels: normalized, limit };
  }

  function decodeImage(image) {
    return new Uint8Array(fromBase64(image.data));
  }

  function emitImage(image) {
    if (image instanceof Uint8Array) {
      outputBytes(image.buffer, image.byteOffset, image.byteLength);
      return;
    }
    if (
      !image ||
      !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mimeType) ||
      typeof image.data !== 'string' ||
      image.data.length === 0
    ) {
      throw new TypeError('Expected image bytes or an image with base64 data and a MIME type');
    }
    emit('image', image.data, image.mimeType);
  }

  function write(value) {
    const json = stringify(value, null, 2);
    const output = typeof value === 'string' ? value : (json ?? String(value));
    const structured =
      value !== null && typeof value === 'object' && !Array.isArray(value) ? json : '';
    emit('text', output, structured ?? '');
  }

  const capabilities = makeCapabilities(rpc);
  const playwrightApi = makePlaywright(rpc, decodeImage);
  const inputApi = makeInput(rpc, emitImage, write, decodeImage);

  function tab(id) {
    return Object.freeze({
      id: String(id),
      ...inputApi(id),
      capabilities: capabilities.tab(id),
      playwright: playwrightApi(id),
      async goto(url) {
        await rpc({ op: 'tab.goto', tabId: id, url: text(url, 'URL') });
      },
      async markHandoff() {
        await rpc({ op: 'tab.mark', tabId: id, mark: 'handoff' });
      },
      async markDeliverable() {
        await rpc({ op: 'tab.mark', tabId: id, mark: 'deliverable' });
      },
      url: async () => (await rpc({ op: 'tab.url', tabId: id })) ?? undefined,
      title: async () => (await rpc({ op: 'tab.title', tabId: id })) ?? undefined,
      async close() {
        await rpc({ op: 'tab.close', tabId: id });
      },
      async reload() {
        await rpc({ op: 'tab.reload', tabId: id });
      },
      async back() {
        await rpc({ op: 'tab.back', tabId: id });
      },
      async forward() {
        await rpc({ op: 'tab.forward', tabId: id });
      },
      getJsDialog: async () => dialogHandle(id, await rpc({ op: 'tab.getJsDialog', tabId: id })),
      waitForJsDialog: async (options) =>
        dialogHandle(
          id,
          await rpc({
            op: 'tab.waitForJsDialog',
            tabId: id,
            timeoutMs: timeout(options),
          }),
        ),
      dev: Object.freeze({
        logs: (options) =>
          rpc({ op: 'tab.dev.logs', tabId: id, options: consoleLogOptions(options) }),
      }),
      screenshot: async (options) =>
        decodeImage(await rpc({ op: 'tab.screenshot', tabId: id, options: screenshot(options) })),
    });
  }

  const tabs = Object.freeze({
    list: () => rpc({ op: 'tabs.list' }),
    content: (options) => {
      const { urls, contentType } = options;
      if (
        !Array.isArray(urls) ||
        !urls.every((url) => typeof url === 'string') ||
        !['text', 'html', 'domSnapshot'].includes(contentType)
      )
        throw new TypeError('Expected URLs and a text, html or domSnapshot content type');
      return rpc({ op: 'tabs.content', urls, contentType, timeoutMs: timeout(options) });
    },
    selected: async () => {
      const id = await rpc({ op: 'tabs.selected' });
      return id == null ? undefined : tab(id);
    },
    get: async (id) => {
      if (typeof id !== 'string' || !/^[0-9]+$/.test(id))
        throw new TypeError('Expected a tab ID from browser.tabs.list()');
      const tabId = Number(id);
      await rpc({ op: 'tab.get', tabId });
      return tab(tabId);
    },
    new: async () => tab(await rpc({ op: 'tabs.new' })),
  });

  Object.defineProperties(globalThis, {
    browser: {
      value: Object.freeze({
        browserId,
        capabilities: capabilities.browser,
        tabs,
        async nameSession(name) {
          await rpc({ op: 'session.name', name: text(name, 'Session name') });
        },
        user: Object.freeze({
          openTabs: () => rpc({ op: 'user.openTabs' }),
          claimTab: async (selection) => tab(await rpc({ op: 'user.claimTab', tab: selection })),
        }),
      }),
    },
    nodeRepl: {
      value: Object.freeze({
        write,
        emitImage,
      }),
    },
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
    clear() {
      calls.clear();
    },
  };
};
