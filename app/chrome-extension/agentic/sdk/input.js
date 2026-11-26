(function (rpc, emitImage, write, decodeImage) {
  function text(value, label) {
    if (typeof value !== 'string') throw new TypeError(label + ' must be a string');
    return value;
  }
  function number(value, label) {
    if (!Number.isFinite(value)) throw new TypeError(label + ' must be a finite number');
    return value;
  }
  function index(value) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new TypeError('Expected an AX element index');
    return value;
  }
  function point(value) {
    return { x: number(value?.x, 'x'), y: number(value?.y, 'y') };
  }
  function axPoint(value) {
    if (!Array.isArray(value) || value.length !== 2) throw new TypeError('Expected [x, y]');
    return point({ x: value[0], y: value[1] });
  }
  function target(value) {
    return typeof value === 'number' ? index(value) : axPoint(value);
  }
  function keys(value) {
    if (!Array.isArray(value) || !value.length)
      throw new TypeError('Expected a nonempty array of keys');
    return value.map((key) => text(key, 'Key'));
  }
  function optionalKeys(value) {
    return value === undefined || (Array.isArray(value) && !value.length) ? [] : keys(value);
  }
  function duration(value = 0) {
    if (!Number.isFinite(value) || value < 0 || value > 30)
      throw new TypeError('Key or mouse hold duration must be between 0 and 30 seconds');
    return value;
  }
  function oneOf(value, choices, label) {
    if (!choices.includes(value)) throw new TypeError('Unknown ' + label + ': ' + String(value));
    return value;
  }
  function node(value) {
    if (typeof value !== 'string' || !value)
      throw new TypeError('Expected a node_id from get_visible_dom()');
    return value;
  }
  function clipboardItems(items) {
    if (!Array.isArray(items)) throw new TypeError('Expected an array of clipboard items');
    return items.map((item) => {
      if (!Array.isArray(item?.entries)) throw new TypeError('Expected clipboard entries');
      const entries = item.entries.map((entry) => {
        const mimeType = text(entry.mimeType, 'mimeType');
        if (!mimeType || (entry.text === undefined) === (entry.base64 === undefined))
          throw new TypeError(
            'A clipboard entry needs a MIME type and exactly one of text or base64',
          );
        return entry.text === undefined
          ? { mimeType, base64: text(entry.base64, 'base64') }
          : { mimeType, text: text(entry.text, 'text') };
      });
      if (item.presentationStyle === undefined) return { entries };
      return {
        entries,
        presentationStyle: oneOf(
          item.presentationStyle,
          ['unspecified', 'inline', 'attachment'],
          'clipboard presentation style',
        ),
      };
    });
  }

  return function inputApi(tabId) {
    const call = (action, params) => rpc({ op: 'input', tabId, action, ...params });
    const act = async (action, params) => {
      await call(action, params);
    };
    const capture = async (mode = 'state', options) => {
      oneOf(mode, ['state', 'screenshot', 'both'], 'AX capture mode');
      if (options?.disableDiffing !== undefined && typeof options.disableDiffing !== 'boolean')
        throw new TypeError('disableDiffing must be a boolean');
      const result = await call('ax.capture', { mode, full: options?.disableDiffing ?? false });
      if (mode === 'state') return result.state;
      if (mode === 'screenshot') return decodeImage(result.screenshot);
      return result.screenshot
        ? { state: result.state, screenshot: decodeImage(result.screenshot) }
        : { state: result.state };
    };
    const click = (position, count, button, held, delay) =>
      act('click', { position, count, button, keys: held, duration: delay });
    const drag = (path, held) => act('drag', { path, keys: held });
    const press = (idx, held, delay) => act('press', { index: idx, keys: held, duration: delay });
    const type = (idx, value) => act('type', { index: idx, text: text(value, 'Text') });
    const nodeClick = (options, count) => click(node(options.node_id), count, 'left', [], 0);
    const buttons = ['left', 'middle', 'right', 'back', 'forward'];
    return {
      ax: Object.freeze({
        get: capture,
        async write(mode = 'state', options) {
          const result = await capture(mode, options);
          if (mode === 'state') await write(result);
          else if (mode === 'screenshot') await emitImage(result);
          else {
            await write(result.state);
            if (result.screenshot) await emitImage(result.screenshot);
          }
        },
        click(value, options) {
          const count = options?.clickCount ?? 1;
          if (!Number.isSafeInteger(count) || count <= 0)
            throw new TypeError('clickCount must be a positive integer');
          const name = oneOf(
            options?.mouseButton ?? 'left',
            ['left', 'right', 'middle', 'l', 'r', 'm'],
            'mouse button',
          );
          const button = { l: 'left', r: 'right', m: 'middle' }[name] ?? name;
          return click(
            target(value),
            count,
            button,
            options?.key === undefined ? [] : [text(options.key, 'Key')],
            duration(options?.duration),
          );
        },
        drag(from, to) {
          const start = axPoint(from),
            end = axPoint(to);
          const path = Array.from({ length: 9 }, (_, i) => ({
            x: start.x + ((end.x - start.x) * i) / 8,
            y: start.y + ((end.y - start.y) * i) / 8,
          }));
          return drag(path, []);
        },
        paste: (idx, value, options) =>
          act('paste', {
            index: idx === null ? null : index(idx),
            text: text(value, 'Text'),
            format: oneOf(options?.format ?? 'text', ['text', 'md', 'html'], 'paste format'),
          }),
        performSecondaryAction: (idx, name) =>
          act('secondary', { index: index(idx), name: text(name, 'Action') }),
        pressKey: (idx, key, options) =>
          press(idx === null ? null : index(idx), [text(key, 'Key')], duration(options?.duration)),
        scroll: (value, direction, pages = 1) =>
          act('ax.scroll', {
            position: target(value),
            direction: oneOf(
              direction,
              ['up', 'down', 'left', 'right', 'u', 'd', 'l', 'r'],
              'scroll direction',
            ),
            pages: number(pages, 'Pages'),
          }),
        selectText: (idx, value, options) =>
          act('select', {
            index: index(idx),
            text: text(value, 'Text'),
            prefix: text(options?.prefix ?? '', 'Prefix'),
            suffix: text(options?.suffix ?? '', 'Suffix'),
            selectionType: oneOf(
              options?.selectionType ?? 'text',
              ['text', 'cursor_before', 'cursor_after'],
              'selection type',
            ),
          }),
        setValue: (idx, value) => act('value', { index: index(idx), text: text(value, 'Value') }),
        typeText: (idx, value) => type(idx === null ? null : index(idx), value),
      }),
      cua: Object.freeze({
        click(options) {
          const button = oneOf(options?.button ?? 1, [1, 2, 3, 4, 5], 'mouse button');
          return click(point(options), 1, buttons[button - 1], optionalKeys(options.keypress), 0);
        },
        double_click: (options) =>
          click(point(options), 2, 'left', optionalKeys(options.keypress), 0),
        drag(options) {
          if (!Array.isArray(options?.path) || options.path.length < 2)
            throw new TypeError('Drag requires a path with at least two points');
          return drag(options.path.map(point), optionalKeys(options.keys));
        },
        keypress: (options) => press(null, keys(options.keys), duration(options.duration)),
        move: (options) =>
          act('move', { position: point(options), keys: optionalKeys(options.keys) }),
        scroll: (options) =>
          act('scroll', {
            position: point(options),
            deltaX: number(options.scrollX, 'scrollX'),
            deltaY: number(options.scrollY, 'scrollY'),
            keys: optionalKeys(options.keypress),
          }),
        type: (options) => type(null, options.text),
      }),
      dom_cua: Object.freeze({
        get_visible_dom: () => call('dom.snapshot'),
        click: (options) => nodeClick(options, 1),
        double_click: (options) => nodeClick(options, 2),
        keypress: (options) => press(null, keys(options.keys), 0),
        type: (options) => type(null, options.text),
        scroll: (options) =>
          act('dom.scroll', {
            node: options.node_id === undefined ? undefined : node(options.node_id),
            deltaX: number(options.x, 'x'),
            deltaY: number(options.y, 'y'),
          }),
      }),
      clipboard: Object.freeze({
        read: () => call('clipboard.read'),
        readText: () => call('clipboard.readText'),
        write: (items) => act('clipboard.write', { items: clipboardItems(items) }),
        writeText: (value) =>
          act('clipboard.write', {
            items: [{ entries: [{ mimeType: 'text/plain', text: text(value, 'Text') }] }],
          }),
      }),
    };
  };
});
