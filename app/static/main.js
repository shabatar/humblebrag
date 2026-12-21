import { api, debounce, h, oops } from './util.js';
import { showLibrary } from './library.js';
import { showSettings } from './settings.js';
import { leaveWrite, showWrite } from './write.js';

const view = document.getElementById('view'), pill = document.getElementById('ai-status');

async function refreshStatus() {
  try {
    const s = await api('GET', '/status');
    pill.className = 'ai-status ' + (s.error ? 'bad' : 'good');
    pill.textContent = s.error ? 'Local AI is off' : 'Local AI ready';
    pill.title = s.error || `${s.model}, running on this computer`;
    return s;
  } catch (e) {
    pill.className = 'ai-status bad';
    pill.textContent = 'App not responding';
    throw e;
  }
}

// The latest posts stay one click away.
const recent = document.getElementById('recent');
async function showRecent() {
  try {
    const posts = (await api('GET', '/posts')).filter((p) => p.doc.text || p.doc.notes).slice(0, 8), here = location.hash.split('/')[2];
    recent.replaceChildren(...(posts.length ? [h('h2', null, 'Recent')] : []), ...posts.map((p) => h('a', { href: '#/write/' + p.id, 'aria-current': p.id === here && 'page' },
      (p.doc.text || p.doc.notes).trim().split('\n')[0])));
  } catch { /* shown by the status line */ }
}
addEventListener('posts-changed', debounce(showRecent, 400));
// “New post” starts afresh even when a new post is already open under the same address.
document.getElementById('new-post').addEventListener('click', () => { if (location.hash === '#/write') route(); });

let turn = 0;
async function route() {
  const mine = ++turn;
  const [, page = 'write', id] = location.hash.split('/');
  await leaveWrite();
  if (mine !== turn) return;
  document.querySelectorAll('[data-nav]').forEach((a) => (a.dataset.nav === page ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  try {
    if (page === 'library') await showLibrary(view);
    else if (page === 'settings') await showSettings(view, refreshStatus);
    else await showWrite(view, id);
  } catch (e) {
    view.replaceChildren(h('div', { class: 'page' }, h('div', { class: 'empty' }, h('p', null, e.message), h('a', { class: 'button', href: '#/library' }, 'Go to the library'))));
  }
  scrollTo(0, 0);
  showRecent();
}
addEventListener('hashchange', route);
route();
refreshStatus().catch(oops);
setInterval(() => refreshStatus().catch(() => {}), 60000);
