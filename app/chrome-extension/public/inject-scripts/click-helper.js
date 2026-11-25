// Mouse event dispatch shared by CSS locators and snapshot references.
(() => {
  if (window.__agenticClick) return;

  window.__agenticClick = (target) => {
    const element = window.__agenticDom.resolve(target);
    if (element.matches(':disabled, [aria-disabled="true"]'))
      throw new Error('The element is disabled.');
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (!rect.width || !rect.height || style.visibility !== 'visible' || style.opacity === '0') {
      throw new Error('The element is not visible.');
    }
    const x = Math.round((Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2);
    const y = Math.round((Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2);
    const hit = element.getRootNode().elementFromPoint(x, y);
    if (!hit || !element.contains(hit))
      throw new Error('The element is covered or outside the viewport.');
    const options = {
      clientX: x,
      clientY: y,
      button: 0,
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
    };
    const accepted = element.dispatchEvent(new MouseEvent('mousedown', { ...options, buttons: 1 }));
    if (accepted) element.focus?.();
    element.dispatchEvent(new MouseEvent('mouseup', options));
    element.dispatchEvent(new MouseEvent('click', options));
  };
})();
