// Fill controls and dispatch their DOM input and change events.
(() => {
  if (window.__agenticFill) return;

  const textTypes = new Set([
    'text',
    'email',
    'password',
    'search',
    'tel',
    'url',
    'number',
    'range',
    'date',
    'time',
    'month',
    'week',
    'datetime-local',
    'color',
  ]);

  window.__agenticFill = (target, value) => {
    const element = window.__agenticDom.resolve(target);
    if (element.matches(':disabled, [aria-disabled="true"]') || element.readOnly) {
      throw new Error('The element is disabled or read-only.');
    }
    const style = getComputedStyle(element);
    if (
      !element.getClientRects().length ||
      style.visibility !== 'visible' ||
      style.opacity === '0'
    ) {
      throw new Error('The element is not visible.');
    }
    let fill;
    if (element instanceof HTMLSelectElement) {
      const option = Array.from(element.options).find(
        (item) => item.value === value || item.text === value,
      );
      if (!option || option.matches(':disabled'))
        throw new Error('No enabled option with that value or label exists.');
      fill = () => {
        element.selectedIndex = option.index;
      };
    } else if (element instanceof HTMLInputElement && element.type === 'checkbox') {
      const boolean = value.trim().toLowerCase();
      const checked = ['true', '1', 'yes', 'on'].includes(boolean);
      if (!checked && !['false', '0', 'no', 'off'].includes(boolean)) {
        throw new Error('The checkbox requires a boolean-like string.');
      }
      fill = () => {
        element.checked = checked;
      };
    } else if (element instanceof HTMLInputElement && element.type === 'radio') {
      fill = () => {
        element.checked = true;
      };
    } else if (
      element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement && textTypes.has(element.type))
    ) {
      if (['number', 'range'].includes(element.type) && value && !Number.isFinite(Number(value))) {
        throw new Error('The input requires a numeric value.');
      }
      fill = () => {
        element.value = value;
      };
    } else if (element.isContentEditable) {
      fill = () => {
        element.textContent = value;
      };
    } else {
      throw new Error('The element is not an editable control.');
    }
    element.scrollIntoView({ block: 'center', inline: 'center' });
    element.focus();
    fill();
    element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    element.blur();
  };
})();
