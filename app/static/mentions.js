// Names and LinkedIn links resolve themselves. This only covers the small correction dialog.
import { api, dialog, h, oops } from './util.js';

export const KINDS = { person: 'Person', company: 'Company', community: 'Community' };
export const isGroup = (url) => /linkedin\.com\/groups\//i.test(url || '');
export const profileUrl = (m) => m.url || 'https://www.linkedin.com/search/results/all/?keywords=' + encodeURIComponent(m.name);
export const LINKEDIN = /(?:https?:\/\/)?(?:[a-z]+\.)?linkedin\.com\/(?:in|company|school|showcase|groups)\/[^\s<>"'«»“”),;]+/gi;

export function editMention(m) {
  return dialog('Mention', (close) => {
    const name = h('input', { value: m.name, required: true, maxLength: 120 });
    const url = h('input', { value: m.url || '', inputMode: 'url', maxLength: 500, placeholder: 'https://www.linkedin.com/in/…' });
    const note = h('input', { value: m.note || '', maxLength: 300, placeholder: 'For example: helped me rehearse' });
    return h('form', { onsubmit: async (e) => {
      e.preventDefault();
      const kind = /\/groups\//.test(url.value) ? 'community' : /\/(company|school|showcase)\//.test(url.value) ? 'company' : m.kind;
      try { close({ ...await api('POST', '/contacts', { id: m.id, kind, name: name.value, url: url.value, role: m.role || '' }), note: note.value.trim() }); } catch (err) { oops(err); }
    } }, h('label', { class: 'field' }, 'Name, as on LinkedIn', name), h('label', { class: 'field' }, 'LinkedIn link', url), h('label', { class: 'field' }, 'What did they do? Helps the AI', note),
    h('div', { class: 'row end' }, h('button', { type: 'button', class: 'link', onclick: async () => {
      try { await api('DELETE', '/contacts/' + m.id); close({ forget: true }); } catch (err) { oops(err); }
    } }, 'Remove and stop suggesting'), h('span', { class: 'push' }), h('button', { class: 'primary' }, 'Save')));
  });
}
