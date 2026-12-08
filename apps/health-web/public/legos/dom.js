/** DOM helpers for chart drawings. No style attributes; sizes go through setProperty. */

export function node(tag, className = '', text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function svgNode(tag, attributes) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

export function paint(element, properties) {
  for (const [name, value] of Object.entries(properties)) {
    if (value === undefined || value === null) continue;
    element.style.setProperty(name, String(value));
  }
  return element;
}

export function prefersReducedMotion() {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}

export function markDrawn(element, animate = true) {
  if (animate && !prefersReducedMotion()) element.classList.add('compose-draw');
  return element;
}

export function finish(element, state, animate = true) {
  element.dataset.state = state;
  return markDrawn(element, animate);
}

export function titled(element, label) {
  if (element.namespaceURI === 'http://www.w3.org/2000/svg') {
    const title = svgNode('title', {});
    title.textContent = label;
    element.append(title);
    return element;
  }
  element.title = label;
  if (!element.getAttribute('aria-label')) element.setAttribute('aria-label', label);
  return element;
}
