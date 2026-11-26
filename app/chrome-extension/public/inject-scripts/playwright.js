(() => {
  if (globalThis.__agenticPlaywright) return;
  const engine = globalThis.__agenticPlaywrightEngine;
  const nodes = (selector) => engine.querySelectorAll(engine.parseSelector(selector), document);
  const value = (value) => ({ value });
  const retry = (retry) => ({ retry });

  function frameIndex(element) {
    if (!(element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement)) {
      throw new Error('Frame selector matched an element that does not host a frame.');
    }
    for (let i = 0; i < window.frames.length; i++) {
      if (window.frames[i] === element.contentWindow) return i;
    }
    return -1;
  }

  function frameGeometry(element) {
    const rect = element.getBoundingClientRect();
    const scaleX = element.offsetWidth ? rect.width / element.offsetWidth : 1;
    const scaleY = element.offsetHeight ? rect.height / element.offsetHeight : 1;
    const style = getComputedStyle(element);
    return {
      left: rect.left + (element.clientLeft + parseFloat(style.paddingLeft)) * scaleX,
      top: rect.top + (element.clientTop + parseFloat(style.paddingTop)) * scaleY,
      scaleX,
      scaleY,
    };
  }

  async function operate(request) {
    const { method, selector } = request;
    if (method === 'ready') return value(document.readyState);
    if (method === 'scrollOffset') return value({ x: scrollX, y: scrollY });
    if (method === 'framePath') {
      const indices = [];
      for (let frame = window; frame !== frame.top; frame = frame.parent) {
        const parent = frame.parent;
        let index = 0;
        while (index < parent.length && parent.frames[index] !== frame) index++;
        if (index === parent.length) return value(null);
        indices.unshift(index);
      }
      return value(indices);
    }
    if (method === 'snapshot') {
      const snapshot = engine.incrementalAriaSnapshot(document.body || document.documentElement, {
        mode: 'ai',
        refPrefix: request.refPrefix,
      });
      return value({
        text: snapshot.full,
        frames: snapshot.iframeRefs.flatMap((ref) => {
          const element = nodes('aria-ref=' + ref)[0];
          return element ? [{ ref, index: frameIndex(element) }] : [];
        }),
      });
    }
    if (method === 'evaluate')
      return value(await globalThis.__agenticReadScope.evaluate(request, []));
    const matches = nodes(selector);
    if (
      matches.length > 1 &&
      ![
        'count',
        'allTextContents',
        'evaluateAll',
        'innerText',
        'textContent',
        'getAttribute',
        'isVisible',
        'isEnabled',
      ].includes(method)
    ) {
      throw engine.strictModeViolationError(engine.parseSelector(selector), matches);
    }
    if (method === 'count') return value(matches.length);
    if (method === 'allTextContents')
      return value(matches.map((element) => element.textContent ?? ''));
    if (method === 'evaluateAll')
      return value(await globalThis.__agenticReadScope.evaluate(request, matches));
    const target = matches[0];
    if (method === 'waitFor') {
      const state = request.state;
      const visible = target ? engine.elementState(target, 'visible').matches : false;
      const ready =
        state === 'detached'
          ? !target
          : state === 'attached'
            ? !!target
            : state === 'hidden'
              ? !visible
              : visible;
      return ready ? value(null) : retry('waiting for locator to be ' + state);
    }
    if (method === 'isVisible' || method === 'isEnabled')
      return value(
        !!target &&
          engine.elementState(target, method === 'isVisible' ? 'visible' : 'enabled').matches,
      );
    if (!target) return retry('waiting for a matching element');
    if (method === 'textContent') return value(target.textContent);
    if (method === 'innerText') return value(target.innerText ?? target.textContent);
    if (method === 'getAttribute') {
      if (
        request.value.toLowerCase() === 'value' &&
        target.matches(
          'input[type="password" i],input[autocomplete~="current-password" i],input[autocomplete~="new-password" i],input[autocomplete~="one-time-code" i]',
        )
      )
        return value(null);
      return value(target.getAttribute(request.value));
    }
    if (method === 'evaluateOne')
      return value(await globalThis.__agenticReadScope.evaluate(request, matches));
    if (method === 'frame' || method === 'framePoint') {
      const index = frameIndex(target);
      if (index < 0 || (method === 'framePoint' && request.index !== index))
        return retry('waiting for the frame to attach');
      if (request.scroll)
        target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const geometry = frameGeometry(target);
      if (method === 'frame') return value({ index, ...geometry });
      const point = {
        x: request.point.x * geometry.scaleX + geometry.left,
        y: request.point.y * geometry.scaleY + geometry.top,
      };
      if (!request.force && engine.expectHitTarget(point, target) !== 'done')
        return retry('frame is obscured');
      return value(point);
    }
    if (method === 'inspectChecked') return value(engine.elementState(target, 'checked').matches);

    const element = engine.retarget(target, 'follow-label');
    if (!element) return retry('waiting for an attached control');
    if (method === 'press' || method === 'type') {
      const result = engine.focusNode(element, true);
      return result === 'error:notconnected'
        ? retry('element was detached')
        : value({ input: method });
    }
    const states =
      method === 'fill'
        ? ['visible', 'enabled', 'editable']
        : method === 'screenshot'
          ? ['visible', 'stable']
          : method === 'selectOption'
            ? ['enabled']
            : ['visible', 'stable', 'enabled'];
    if (!request.force) {
      const readiness = await engine.checkElementStates(element, states);
      if (readiness) return retry(readiness.missingState || 'element was detached');
    }
    if (method === 'selectOption') {
      const result = engine.selectOptions(element, request.options);
      return Array.isArray(result) ? value(null) : retry(result);
    }
    if (method === 'fill') {
      const result = engine.fill(element, request.value);
      return result === 'done'
        ? value(null)
        : result === 'needsinput'
          ? value({ input: 'fill' })
          : retry(result);
    }
    if (
      method === 'setChecked' &&
      engine.elementState(element, 'checked').matches === request.checked
    ) {
      return value(null);
    }
    element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return retry('element has no visible bounds');
    if (method === 'screenshot')
      return value({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
    const point = {
      x: (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2,
      y: (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2,
    };
    if (!request.force && engine.expectHitTarget(point, element) !== 'done')
      return retry('element is obscured');
    return value({ input: 'click', point });
  }

  globalThis.__agenticPlaywright = {
    async run(request) {
      try {
        return await operate(request);
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
})();
