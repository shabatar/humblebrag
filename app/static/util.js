// Small DOM and network helpers. Text always goes in as text nodes, never as HTML.
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k in el && !['list', 'form', 'width', 'height'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const PATHS = {
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11a7 7 0 0 0 14 0M12 18v3',
  close: 'M6 6l12 12M18 6 6 18', left: 'M15 5l-7 7 7 7', right: 'M9 5l7 7-7 7', up: 'M12 19V5M6 11l6-6 6 6',
  copy: 'M9 9h11v11H9ZM5 15H4V4h11v1',
  plus: 'M12 5v14M5 12h14', down: 'M6 9l6 6 6-6', image: 'M4 5h16v14H4ZM4 16l5-5 4 4 3-3 4 4M15 9h.01',
  at: 'M16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0Zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1', link: 'M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1',
  star: 'M12 4l2.5 5 5.5.8-4 3.9.9 5.5L12 16.6l-4.9 2.6.9-5.5-4-3.900 5.5-.8Z', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM16 16l4 4',
};
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', PATHS[name]);
  svg.append(p);
  return svg;
}

async function fail(r) {
  let message = 'Something went wrong. Try again.';
  try {
    const d = (await r.json()).detail;
    if (typeof d === 'string') message = d;
    else if (Array.isArray(d)) message = 'Some of that is missing or too long. Check it and try again.';
  } catch { /* not JSON */ }
  const e = new Error(message);
  e.status = r.status;
  throw e;
}

async function request(path, options) {
  try {
    return await fetch('/api' + path, options);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('Humblebrag isn’t responding. Check that run.sh is still running.');
  }
}

export async function api(method, path, body) {
  const form = body instanceof FormData;
  const r = await request(path, {
    method,
    headers: body && !form ? { 'Content-Type': 'application/json' } : undefined,
    body: form ? body : body && JSON.stringify(body),
  });
  if (!r.ok) await fail(r);
  return r.json();
}

// Reads a stream of JSON lines. onToken gets the text so far; resolves with the final event.
export async function stream(path, body, signal, onToken) {
  const r = await request(path, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  if (!r.ok) await fail(r);
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '', text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.type === 'token') onToken(text += event.text);
      else if (event.type === 'reset') text = '';
      else if (event.type === 'error') throw new Error(event.message);
      else if (event.type === 'done') return event;
    }
  }
  throw new Error('The answer was cut off. Try again.');
}

export function toast(message, kind = '', action) {
  const el = h('div', { class: 'toast ' + kind }, h('span', null, message),
    action && h('button', { class: 'link', onclick: () => { action.run(); el.remove(); } }, action.label));
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 9000 : 4500);
}
export const oops = (e) => { if (e.name !== 'AbortError') toast(e.message, 'error'); };

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

// Opens a dialog. Resolves with whatever close(value) receives, or undefined when dismissed.
export function dialog(title, build, cls = '') {
  return new Promise((resolve) => {
    let result;
    const close = (value) => { result = value; el.close(); };
    const el = h('dialog', { class: cls, 'aria-label': title, onclose: () => { el.remove(); resolve(result); } });
    el.append(h('header', null, h('h2', null, title),
      h('button', { class: 'ghost square', 'aria-label': 'Close', onclick: () => close() }, icon('close'))), build(close));
    document.body.append(el);
    el.showModal();
  });
}

export function confirm(title, text, action) {
  return dialog(title, (close) => h('div', null, h('p', null, text), h('div', { class: 'row end' },
    h('button', { onclick: () => close(false) }, 'Cancel'),
    h('button', { class: 'danger', onclick: () => close(true) }, action))));
}

export async function copy(text, message = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
    return true;
  } catch {
    toast('The browser blocked copying. Select the text and copy it yourself.', 'error');
    return false;
  }
}

export const initials = (name) => (name || '?').split(/\s+/).slice(0, 2).map((w) => [...w][0] || '').join('').toUpperCase();

export function when(seconds) {
  const d = new Date(seconds * 1000), days = Math.floor((Date.now() - d) / 864e5);
  if (days < 1 && d.getDate() === new Date().getDate()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// A button that opens a short list of actions.
export function moreMenu(label, actions) {
  const el = h('details', { class: 'more' }, h('summary', { class: 'button', onmousedown: (e) => e.preventDefault() }, label, icon('down')),
    h('div', { class: 'more-list' }, actions.map(([text, run]) => h('button', { type: 'button', onmousedown: (e) => e.preventDefault(), onclick: () => { el.open = false; run(); } }, text))));
  return el;
}
const closeMenus = (keep) => document.querySelectorAll('details.more[open]').forEach((d) => { if (!keep || !d.contains(keep)) d.open = false; });
document.addEventListener('click', (e) => closeMenus(e.target));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(); });
