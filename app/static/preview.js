// Shows text and media the way LinkedIn does in the feed.
import { h } from './util.js';
import { profileUrl } from './mentions.js';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function tokens(text, mentions) {
  const names = mentions.map((m) => m.name).sort((a, b) => b.length - a.length).map((n) => '@' + escape(n));
  return text.matchAll(new RegExp([...names.map((n) => n + '(?![\\p{L}\\p{N}])'), 'https?:\\/\\/[^\\s]+', '#[\\p{L}\\p{N}_]+'].join('|'), 'gu'));
}
// The same characters as the text, only coloured. It lies under the editor, so nothing may change width.
export function paint(text, mentions) {
  const out = [];
  let at = 0;
  for (const m of tokens(text, mentions)) {
    out.push(text.slice(at, m.index), h('span', null, m[0]));
    at = m.index + m[0].length;
  }
  return [...out, text.slice(at)];
}
export function richText(text, mentions) {
  const out = [];
  let at = 0;
  for (const m of tokens(text, mentions)) {
    out.push(text.slice(at, m.index));
    let token = m[0];
    if (token[0] === '@') {
      const who = mentions.find((x) => '@' + x.name === token);
      out.push(h('a', { class: 'li-link', href: profileUrl(who), target: '_blank', rel: 'noreferrer' }, who.name));
    } else if (token[0] === 'h') {
      token = token.replace(/[.,;:!?)]+$/, '');
      // LinkedIn replaces links longer than 26 characters with a short one.
      out.push(h('a', { class: 'li-link', href: token, target: '_blank', rel: 'noreferrer', title: token }, token.length > 26 ? 'https://lnkd.in/…' : token));
    } else out.push(h('span', { class: 'li-link' }, token));
    at = m.index + token.length;
  }
  out.push(text.slice(at));
  return out;
}

export const shownMedia = (attachments) => {
  const used = attachments.filter((a) => a.in_post);
  const first = used.find((a) => a.kind !== 'link');
  if (!first) return used.slice(0, 1);
  return first.kind === 'image' ? used.filter((a) => a.kind === 'image').slice(0, 20) : [first];
};

export function mediaBlock(attachments) {
  const items = shownMedia(attachments);
  if (!items.length) return null;
  const [first] = items, src = first.file && '/uploads/' + first.file;
  if (first.kind === 'video') return h('video', { class: 'li-media', src, controls: true, preload: 'metadata' });
  if (first.kind === 'document') {
    return h('div', { class: 'li-doc' }, h('b', null, first.name.replace(/\.pdf$/i, '')), h('span', null, `${first.meta.pages} pages`),
      h('iframe', { src: src + '#toolbar=0&navpanes=0&view=FitH', title: first.name, loading: 'lazy' }));
  }
  if (first.kind === 'link') {
    return h('div', { class: 'li-card' }, first.meta.image && h('img', { src: '/uploads/' + first.meta.image, alt: '' }),
      h('div', null, h('b', null, first.meta.title || first.name), h('span', null, first.meta.host)));
  }
  const shown = items.slice(0, items.length > 4 ? 5 : 4);
  return h('div', { class: `li-grid n${shown.length}` }, shown.map((a, i) => h('div', null,
    h('img', { src: '/uploads/' + a.file, alt: a.name }),
    i === shown.length - 1 && items.length > shown.length && h('span', null, `+${items.length - shown.length}`))));
}
