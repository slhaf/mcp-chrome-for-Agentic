(function (rpc, decodeImage) {
  const queries = new WeakMap();
  const sourceOf = Function.prototype.toString;

  function string(value, label) {
    if (typeof value !== 'string') throw new TypeError(label + ' must be a string');
    return value;
  }

  function integer(value, label, min = 0) {
    if (!Number.isSafeInteger(value) || value < min) throw new TypeError('Invalid ' + label);
    return value;
  }

  function matcher(value, exact, attribute = false) {
    if (value instanceof RegExp) {
      const expression = value.toString();
      return value.unicode || value.unicodeSets
        ? expression
        : expression
            .replace(/(^|[^\\])((?:\\\\)*)(["'\x60])/g, '$1$2\\$3')
            .replace(/>>/g, '\\>\\>');
    }
    string(value, 'Text matcher');
    const quoted = attribute
      ? '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
      : JSON.stringify(value);
    return quoted + (exact ? 's' : 'i');
  }

  function append(selector, part) {
    return selector ? selector + ' >> ' + part : part;
  }

  function timeout(options) {
    if (options?.timeout === undefined) return {};
    return { timeout: integer(options.timeout, 'timeout', 1) };
  }

  function evaluation(pageFunction, arg) {
    if (typeof pageFunction !== 'function' && typeof pageFunction !== 'string') {
      throw new TypeError('evaluate requires a function or an expression');
    }
    return {
      callable: typeof pageFunction === 'function',
      source: typeof pageFunction === 'function' ? sourceOf.call(pageFunction) : pageFunction,
      arg,
    };
  }

  function state(value, commit) {
    if (value === undefined) return 'load';
    if (
      ['load', 'domcontentloaded', 'networkidle'].includes(value) ||
      (commit && value === 'commit')
    ) {
      return value;
    }
    throw new TypeError('Invalid load state');
  }

  return function playwrightApi(tabId) {
    const call = (method, fields) => rpc({ op: 'playwright', tabId, method, ...fields });

    function nested(locator, frames) {
      const query = queries.get(locator);
      if (
        !query ||
        query.tabId !== tabId ||
        query.frames.length !== frames.length ||
        !query.frames.every((frame, index) => frame === frames[index])
      ) {
        throw new TypeError('Locators must belong to the same tab and frame');
      }
      return JSON.stringify(query.selector);
    }

    function filtered(selector, options, frames) {
      if (!options) return selector;
      if (options.hasText !== undefined)
        selector = append(selector, 'internal:has-text=' + matcher(options.hasText));
      if (options.hasNotText !== undefined)
        selector = append(selector, 'internal:has-not-text=' + matcher(options.hasNotText));
      if (options.has !== undefined)
        selector = append(selector, 'internal:has=' + nested(options.has, frames));
      if (options.hasNot !== undefined)
        selector = append(selector, 'internal:has-not=' + nested(options.hasNot, frames));
      if (options.visible !== undefined)
        selector = append(selector, 'visible=' + Boolean(options.visible));
      return selector;
    }

    function builders(frames, selector = '') {
      const extend = (part) => locator(frames, append(selector, part));
      return {
        locator: (css, options) =>
          locator(frames, filtered(append(selector, string(css, 'Selector')), options, frames)),
        getByRole: (role, options) =>
          extend(
            'internal:role=' +
              string(role, 'Role') +
              (options?.name === undefined
                ? ''
                : '[name=' + matcher(options.name, options.exact, true) + ']'),
          ),
        getByText: (value, options) => extend('internal:text=' + matcher(value, options?.exact)),
        getByLabel: (value, options) => extend('internal:label=' + matcher(value, options?.exact)),
        getByPlaceholder: (value, options) =>
          extend('internal:attr=[placeholder=' + matcher(value, options?.exact, true) + ']'),
        getByTestId: (id) =>
          extend(
            'internal:testid=[data-testid=' + matcher(string(id, 'Test ID'), true, true) + ']',
          ),
      };
    }

    function frameBuilders(frames) {
      return {
        ...builders(frames),
        frameLocator: (selector) =>
          Object.freeze(frameBuilders([...frames, string(selector, 'Frame selector')])),
      };
    }

    function locator(frames, selector) {
      const query = (method, fields) => call(method, { frames, selector, ...fields });
      const action = async (method, fields) => {
        await query(method, fields);
      };
      const nth = (index) =>
        locator(
          frames,
          append(selector, 'nth=' + integer(index, 'locator index', Number.MIN_SAFE_INTEGER)),
        );
      const api = Object.freeze({
        ...builders(frames, selector),
        all: async () => Array.from({ length: await query('count') }, (_, index) => nth(index)),
        and: (other) => locator(frames, append(selector, 'internal:and=' + nested(other, frames))),
        or: (other) => locator(frames, append(selector, 'internal:or=' + nested(other, frames))),
        filter: (options) => locator(frames, filtered(selector, options, frames)),
        first: () => nth(0),
        last: () => nth(-1),
        nth,
        count: () => query('count'),
        allTextContents: (opts) => query('allTextContents', timeout(opts)),
        textContent: (opts) => query('textContent', timeout(opts)),
        innerText: (opts) => query('innerText', timeout(opts)),
        getAttribute: (name, opts) =>
          query('getAttribute', { value: string(name, 'Attribute'), ...timeout(opts) }),
        isEnabled: () => query('isEnabled'),
        isVisible: () => query('isVisible'),
        evaluate: (fn, arg, opts) =>
          query('evaluateOne', { ...evaluation(fn, arg), ...timeout(opts) }),
        evaluateAll: (fn, arg, opts) =>
          query('evaluateAll', { ...evaluation(fn, arg), ...timeout(opts) }),
        waitFor: (opts) => {
          const state = opts?.state ?? 'visible';
          if (!['attached', 'detached', 'visible', 'hidden'].includes(state))
            throw new TypeError('Invalid locator state');
          return action('waitFor', { state, ...timeout(opts) });
        },
        screenshot: async (opts) => decodeImage(await query('screenshot', timeout(opts))),
        click: (opts = {}) =>
          action('click', {
            button: opts.button,
            modifiers: opts.modifiers,
            force: opts.force,
            ...timeout(opts),
          }),
        dblclick: (opts = {}) =>
          action('dblclick', {
            button: opts.button,
            modifiers: opts.modifiers,
            force: opts.force,
            ...timeout(opts),
          }),
        check: (opts) =>
          action('setChecked', { checked: true, force: opts?.force, ...timeout(opts) }),
        uncheck: (opts) =>
          action('setChecked', { checked: false, force: opts?.force, ...timeout(opts) }),
        setChecked: (checked, opts) => {
          if (typeof checked !== 'boolean') throw new TypeError('Checked state must be boolean');
          return action('setChecked', { checked, force: opts?.force, ...timeout(opts) });
        },
        fill: (value, opts) => action('fill', { value: string(value, 'Value'), ...timeout(opts) }),
        press: (value, opts) => action('press', { value: string(value, 'Key'), ...timeout(opts) }),
        pressSequentially: (value, opts) =>
          action('type', { value: string(value, 'Text'), ...timeout(opts) }),
        type: (value, opts) => action('type', { value: string(value, 'Text'), ...timeout(opts) }),
        selectOption: (value, opts) => {
          const options = (Array.isArray(value) ? value : [value]).map((item) => {
            if (typeof item === 'string') return { valueOrLabel: item };
            if (!item || !['index', 'label', 'value'].some((key) => item[key] !== undefined)) {
              throw new TypeError('Select options require a value, label or index');
            }
            const option = {};
            if (item.index !== undefined) option.index = integer(item.index, 'option index');
            if (item.label !== undefined) option.label = string(item.label, 'Option label');
            if (item.value !== undefined) option.value = string(item.value, 'Option value');
            return option;
          });
          return action('selectOption', { options, ...timeout(opts) });
        },
      });
      queries.set(api, { tabId, frames, selector });
      return api;
    }

    return Object.freeze({
      ...frameBuilders([]),
      domSnapshot: () => call('domSnapshot'),
      evaluate: (fn, arg, opts) => call('evaluate', { ...evaluation(fn, arg), ...timeout(opts) }),
      waitForLoadState: async (opts = {}) => {
        await call('waitForLoadState', { state: state(opts.state), ...timeout(opts) });
      },
      waitForTimeout: async (milliseconds) => {
        await call('waitForTimeout', { timeout: integer(milliseconds, 'delay') });
      },
      waitForURL: async (url, opts = {}) => {
        await call('waitForURL', {
          value: string(url, 'URL'),
          state: state(opts.waitUntil, true),
          ...timeout(opts),
        });
      },
      expectNavigation: async (action, opts = {}) => {
        if (typeof action !== 'function')
          throw new TypeError('expectNavigation requires an action');
        const token = await call('armNavigation', {
          value: opts.url,
          state: state(opts.waitUntil),
          ...timeout(opts),
        });
        try {
          const [, result] = await Promise.all([
            call('awaitNavigation', { value: token }),
            Promise.resolve().then(action),
          ]);
          return result;
        } finally {
          await call('endNavigation', { value: token });
        }
      },
    });
  };
});
