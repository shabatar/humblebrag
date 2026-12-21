// The saved posts.
import { api, confirm, copy, debounce, h, icon, moreMenu, oops, plural, toast, when } from './util.js';

export const STATUS = { draft: 'Draft', ready: 'Saved', posted: 'Posted' };

export async function showLibrary(view) {
  let status = '';
  const list = h('div', { class: 'cards' });
  const search = h('input', { type: 'search', placeholder: 'Search text, notes, tags and people', 'aria-label': 'Search posts', oninput: debounce(() => load(), 200) });
  const filter = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Status' }, [['', 'All'], ...Object.entries(STATUS)].map(([k, label]) =>
    h('label', null, h('input', { type: 'radio', name: 'status', checked: k === '', onchange: () => { status = k; load(); } }), h('span', null, label))));
  let turn = 0;
  const load = async () => {
    dispatchEvent(new Event('posts-changed'));
    const mine = ++turn;
    try {
      const posts = await api('GET', `/posts?q=${encodeURIComponent(search.value)}&status=${status}`);
      if (mine !== turn) return;
      list.replaceChildren(...posts.map((p) => card(p, load)));
      if (!posts.length) {
        list.append(h('div', { class: 'empty' }, h('p', null, search.value || status ? 'No posts match.' : 'Nothing here yet. Everything you write is kept in this library, on this computer.'),
          !search.value && !status && h('a', { class: 'button primary', href: '#/write' }, 'Write your first post')));
      }
    } catch (e) { oops(e); }
  };
  view.replaceChildren(h('div', { class: 'page' }, h('div', { class: 'page-head' }, h('h1', null, 'Library'), search, filter), list));
  await load();
}

function card(p, reload) {
  const d = p.doc, act = (fn) => async () => { try { await fn(); reload(); } catch (e) { oops(e); } };
  const setTags = (tags) => act(() => api('PATCH', '/posts/' + p.id, { tags }))();
  const cover = p.attachments.map((a) => (a.kind === 'image' ? a.file : a.meta.image)).find(Boolean);
  const tags = d.tags || [];
  return h('article', { class: 'card' },
    h('a', { class: 'card-main', href: '#/write/' + p.id },
      h('div', { class: 'card-meta' }, h('span', { class: 'status ' + p.status }, STATUS[p.status]), when(p.updated_at),
        p.attachments.length > 0 && h('span', null, plural(p.attachments.length, 'attachment'))),
      cover && h('img', { src: '/uploads/' + cover, alt: '', loading: 'lazy' }),
      h('p', { class: d.text ? '' : 'muted' }, d.text || d.notes || 'Empty draft')),
    h('div', { class: 'tags' }, tags.map((t) => h('span', { class: 'tag' }, t, h('button', { 'aria-label': `Remove tag ${t}`, onclick: () => setTags(tags.filter((x) => x !== t)) }, icon('close')))),
      h('input', { placeholder: 'Add tag', 'aria-label': 'Add tag', maxLength: 30, onkeydown: (e) => {
        const t = e.target.value.trim();
        if (e.key === 'Enter' && t && !tags.includes(t)) setTags([...tags, t]);
      } })),
    h('div', { class: 'card-actions' },
      d.text && h('button', { class: 'ghost', onclick: () => copy(d.text, 'Post copied') }, 'Copy'),
      d.text && h('button', { class: 'ghost star' + (d.voice ? ' on' : ''), 'aria-pressed': String(!!d.voice), title: 'Use this post as an example of how you write',
        onclick: act(() => api('PATCH', '/posts/' + p.id, { voice: !d.voice })) }, icon('star'), 'My voice'),
      h('span', { class: 'push' }),
      moreMenu('More', [
        ['Duplicate', act(async () => { await api('POST', `/posts/${p.id}/duplicate`); toast('Copy added as a draft'); })],
        ['Delete', async () => {
          if (await confirm('Delete this post?', 'The text, its notes and its attached files are removed from this computer.', 'Delete')) act(() => api('DELETE', '/posts/' + p.id))();
        }]])));
}
