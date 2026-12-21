// Two steps: tell it what happened, then edit the post on a LinkedIn-style card with the AI beside it.
import { api, copy, debounce, dialog, h, icon, initials, oops, plural, stream, toast } from './util.js';
import { insertAt, micButton } from './dictate.js';
import { editMention, isGroup, KINDS, LINKEDIN, profileUrl } from './mentions.js';
import { mediaBlock, paint, richText, shownMedia } from './preview.js';

const TONES = ['Corporate', 'Professional', 'Conversational', 'Casual', 'Informal'];
const MOODS = [['plain', 'Matter-of-fact'], ['humble', 'Humble'], ['proud', 'Proud'], ['ambitious', 'Ambitious'], ['visionary', 'Visionary'], ['humblebrag', 'Humblebrag'],
  ['pretentious', 'Pretentious'], ['inspirational', 'Inspirational'], ['grateful', 'Grateful'], ['vulnerable', 'Vulnerable'], ['ironic', 'Self-ironic'], ['provocative', 'Provocative']];
const STRENGTHS = [[1, 'A hint'], [2, 'Clear'], [3, 'Over the top']];
const LANGUAGES = ['English', 'German', 'Spanish', 'French', 'Italian', 'Dutch', 'Polish', 'Portuguese', 'Russian', 'Ukrainian', 'Czech', 'Turkish', 'Hindi', 'Japanese', 'Chinese', 'Arabic'];
const TYPES = [['auto', 'Whatever fits'], ['story', 'Story'], ['lesson', 'Lesson learned'], ['project', 'Project showcase'], ['launch', 'Announcement'], ['event', 'Event recap'], ['milestone', 'Career milestone'], ['thanks', 'Thank you'], ['opinion', 'Opinion'], ['hiring', 'We’re hiring']];
const DEFAULTS = { tone: 3, mood: 'plain', strength: 2, language: '', length: 'medium', type: 'auto', emojis: 'few', hashtags: 3, ending: 'auto', pov: 'i', links: 'post', audience: '' };
const LIMIT = 3000, SAVED = 'Saved automatically';

let post, contacts, ui, busy, creating, pending, dirty;

// --- saving -------------------------------------------------------------------

function ensurePost() {
  if (post.id) return Promise.resolve();
  creating ||= api('POST', '/posts', { doc: post.doc }).then((p) => {
    post.id = p.id;
    history.replaceState(null, '', '#/write/' + p.id);
  }).finally(() => { creating = null; });
  return creating;
}
async function flush() {
  const mine = post;
  if (!dirty && mine.id) return;
  await ensurePost();
  dirty = false;
  try { await api('PUT', '/posts/' + mine.id, { doc: mine.doc }); } catch (e) { dirty = true; throw e; }
  if (mine === post && ui) ui.saved.textContent = SAVED;
  dispatchEvent(new Event('posts-changed'));
}
const autosave = debounce(() => { if (post && dirty) flush().catch(oops); }, 700);
function changed() {
  dirty = true;
  if (ui) ui.saved.textContent = 'Saving…';
  autosave();
}
addEventListener('beforeunload', (e) => { if (dirty || busy) e.preventDefault(); });

export async function leaveWrite() {
  if (!ui) return;
  if (busy) { busy.abort.abort(); await busy.done; }
  if (dirty) await flush().catch(oops);
  document.removeEventListener('keydown', shortcuts);
  document.removeEventListener('selectionchange', showSelection);
  ui = null;
}

// --- screen ---------------------------------------------------------------------

export async function showWrite(view, id) {
  let settings;
  [settings, contacts, post] = await Promise.all([api('GET', '/settings'), api('GET', '/contacts'),
    id ? api('GET', '/posts/' + id) : { id: null, status: 'draft', doc: {}, attachments: [] }]);
  post.doc = { notes: '', qa: [], mentions: [], text: '', comment: '', versions: [], tags: [], at: -1, ...post.doc };
  post.doc.options = { ...DEFAULTS, ...settings.options, ...post.doc.options };
  dirty = false; busy = null; pending = new Map();
  ui = {};
  ui.saved = h('span', { class: 'hint hide-small' }, post.id ? SAVED : '');
  ui.desk = h('div', { class: 'desk' }, briefPane(), postPane());
  setSave();
  view.replaceChildren(ui.desk);
  mode('edit');
  tab(post.doc.text ? 'post' : 'brief');
  drawAttachments(); drawMentions(); drawQuestions(); drawVersions(); textChanged(false);
  document.addEventListener('keydown', shortcuts);
  document.addEventListener('selectionchange', showSelection);
  if (!id) ui.notes.focus();
  // Finish reading files that were interrupted, for example by closing the page.
  post.attachments.filter(unstudied).forEach((a) => analyze(a));
  absorb();
}
function tab(name) {
  ui.desk.dataset.tab = name;
  if (name === 'brief') { grow(ui.notes); ui.questions.querySelectorAll('textarea').forEach(grow); } else drawPreview();
  scrollTo(0, 0);
}
function shortcuts(e) {
  if (!(e.metaKey || e.ctrlKey) || document.querySelector('dialog[open]')) return;
  if (e.key === 'Enter') { e.preventDefault(); if (!busy && !ui.preparing) generate(); }
  if (e.key === 's') { e.preventDefault(); saveToLibrary(); }
}

// --- notes ----------------------------------------------------------------------

function briefPane() {
  const o = post.doc.options;
  const set = (key, value) => { o[key] = value; changed(); rememberOptions(); drawPreview(); };
  const pick = (key, options, label) => h('label', { class: 'field' }, label, h('select', { onchange: (e) => set(key, e.target.value) },
    options.map(([v, l]) => h('option', { value: v, selected: String(o[key]) === v }, l))));

  const names = mentionMenu(() => ui.notes, () => { post.doc.notes = ui.notes.value; changed(); grow(ui.notes); });
  ui.notes = h('textarea', { class: 'notes', rows: 4, value: post.doc.notes, 'aria-label': 'What happened?',
    placeholder: 'Talk or type, in any language. It doesn’t have to be tidy: what did you do, what surprised you, what came of it? Paste links, and use @ for people and companies.',
    onkeydown: names.key, onclick: names.suggest,
    oninput: () => { post.doc.notes = ui.notes.value; changed(); grow(ui.notes); textChecks(); names.suggest(); } });
  requestAnimationFrame(() => ui && grow(ui.notes));
  ui.notes.addEventListener('paste', () => setTimeout(absorb));
  ui.notes.addEventListener('blur', () => { names.hide(); absorb(); });
  ui.questions = h('div', { class: 'questions' });
  ui.ask = h('button', { onclick: askQuestions }, 'Ask me questions');

  ui.file = h('input', { type: 'file', multiple: true, class: 'visually-hidden', accept: 'image/*,.heic,video/mp4,video/quicktime,video/webm,.pdf',
    onchange: () => { addFiles([...ui.file.files]); ui.file.value = ''; } });
  const link = h('input', { type: 'text', inputMode: 'url', placeholder: 'Paste a repository or web link', 'aria-label': 'Link to attach' });
  const linkForm = h('form', { class: 'row tight', hidden: true, onsubmit: async (e) => {
    e.preventDefault();
    if (!link.value.trim()) return;
    const button = linkForm.querySelector('button');
    button.disabled = true; button.textContent = 'Reading…';
    if (await addLink(link.value)) { link.value = ''; linkForm.hidden = true; }
    button.disabled = false; button.textContent = 'Add';
  } }, link, h('button', null, 'Add'));
  ui.attachments = h('ul', { class: 'items' });
  ui.mentions = h('ul', { class: 'people-chips' });
  ui.go = h('button', { class: 'primary', onclick: () => (busy ? busy.abort.abort() : ui.skip ? ui.skip() : generate()) });
  const composer = h('div', { class: 'composer' }, h('div', { class: 'anchor' }, ui.notes, names.box), ui.mentions, ui.attachments, linkForm,
    h('div', { class: 'toolbar' }, micButton(ui.notes, 'Dictate'),
      h('label', { class: 'button ghost' }, icon('image'), 'File', ui.file),
      h('button', { class: 'ghost', onclick: () => { linkForm.hidden = !linkForm.hidden; if (!linkForm.hidden) link.focus(); } }, icon('link'), 'Link'),
      h('button', { class: 'ghost', onclick: () => { insertAt(ui.notes, '@'); } }, icon('at'), 'Mention'), h('span', { class: 'push' }), ui.go));

  // Options that differ from the defaults stay readable while the section is closed.
  const LABELS = { type: Object.fromEntries(TYPES), emojis: { none: 'no emojis', many: 'lots of emojis' }, ending: { question: 'ends with a question', invite: 'ends with an invitation', none: 'no call to action' }, pov: { we: 'written as “we”' }, links: { comment: 'links in first comment' } };
  const extra = h('small');
  const summarise = () => {
    const parts = Object.entries(LABELS).filter(([k]) => o[k] !== DEFAULTS[k]).map(([k, names]) => names[o[k]]);
    if (o.hashtags !== DEFAULTS.hashtags) parts.push(o.hashtags ? plural(o.hashtags, 'hashtag') : 'no hashtags');
    if (o.audience) parts.push('for ' + o.audience);
    extra.textContent = parts.join(', ');
  };
  const pill = (label, control) => h('label', { class: 'pill' }, h('span', null, label), control);
  const strength = pill('Strength', h('select', { onchange: (e) => set('strength', +e.target.value) }, STRENGTHS.map(([v, l]) => h('option', { value: v, selected: v === o.strength }, l))));
  strength.hidden = o.mood === 'plain';
  const style = h('div', { class: 'style', onchange: summarise },
    h('div', { class: 'pills' }, pill('Tone', h('select', { onchange: (e) => set('tone', +e.target.value) },
      TONES.map((t, i) => h('option', { value: i + 1, selected: i + 1 === o.tone }, t)))),
    pill('Mood', h('select', { onchange: (e) => { set('mood', e.target.value); strength.hidden = o.mood === 'plain'; } }, MOODS.map(([v, l]) => h('option', { value: v, selected: v === o.mood }, l)))),
    strength,
    pill('Length', h('select', { onchange: (e) => set('length', e.target.value) }, [['short', 'Short'], ['medium', 'Medium'], ['long', 'Long']].map(([v, l]) => h('option', { value: v, selected: v === o.length }, l)))),
    pill('Language', h('input', { value: o.language, list: 'languages', placeholder: 'Same as notes', maxLength: 40, onchange: (e) => set('language', e.target.value.trim()) }))),
    h('datalist', { id: 'languages' }, LANGUAGES.map((l) => h('option', { value: l }))),
    h('details', null, h('summary', null, 'More style options ', extra), h('div', { class: 'three' },
      pick('type', TYPES, 'Kind of post'),
      pick('emojis', [['none', 'None'], ['few', 'A few'], ['many', 'Lots']], 'Emojis'),
      h('label', { class: 'field' }, 'Hashtags', h('select', { onchange: (e) => set('hashtags', +e.target.value) }, [0, 1, 2, 3, 4, 5].map((n) => h('option', { value: n, selected: n === o.hashtags }, n || 'None')))),
      pick('ending', [['auto', 'Whatever fits'], ['question', 'A question'], ['invite', 'An invitation'], ['none', 'Just stop']], 'Ending'),
      pick('pov', [['i', 'I'], ['we', 'We']], 'Written as'),
      pick('links', [['post', 'In the post'], ['comment', 'In the first comment']], 'Links go')),
    h('label', { class: 'field' }, 'Who should read it?', h('input', { value: o.audience, maxLength: 200, placeholder: 'For example: QA engineers, founders', onchange: (e) => set('audience', e.target.value.trim()) }))));
  summarise();

  ui.own = h('button', { class: 'ghost', onclick: () => { tab('post'); if (!post.doc.text) ui.text.focus(); } });
  const pane = h('section', { class: 'brief', 'aria-label': 'Notes' }, h('div', { class: 'sheet' },
    h('h1', null, 'What happened?'), h('p', { class: 'lead' }, 'Tell it like you’d tell a friend. You’ll get a LinkedIn post back.'),
    composer, ui.questions, style, h('div', { class: 'row asides' }, ui.ask, ui.own)));
  const files = composer;
  pane.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); files.classList.add('over'); } });
  pane.addEventListener('dragleave', (e) => { if (!pane.contains(e.relatedTarget)) files.classList.remove('over'); });
  pane.addEventListener('drop', (e) => { files.classList.remove('over'); if (e.dataTransfer.files.length) { e.preventDefault(); addFiles([...e.dataTransfer.files]); } });
  pane.addEventListener('paste', (e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles([...e.clipboardData.files]); } });
  return pane;
}
const rememberOptions = debounce(() => { if (post) api('PUT', '/settings', { options: { ...post.doc.options, audience: '' } }).catch(oops); }, 800);
function grow(area) { area.style.height = 'auto'; area.style.height = area.scrollHeight + 2 + 'px'; }
function setGo(label) {
  const working = !!(busy || ui.preparing);
  ui.go.replaceChildren(...(working ? [h('span', { class: 'spinner' }), label || 'Working…', h('small', null, busy ? 'Stop' : ui.skip ? 'Skip' : '')]
    : [post.doc.text ? 'Write it again' : 'Write my post']));
  ui.go.title = '⌘ Enter';
  ui.status.hidden = !working;
  ui.tools.hidden = working;
  ui.stop.hidden = !busy;
  ui.statusText.textContent = label || 'Working…';
  ui.own.textContent = post.doc.text ? 'Back to the post' : 'I already have a draft';
  ui.text.classList.toggle('waiting', working);
}

async function askQuestions() {
  ui.ask.disabled = true; ui.ask.textContent = 'Thinking of questions…';
  const mine = post;
  try {
    await settle();
    await flush();
    const { items } = await api('POST', `/posts/${mine.id}/questions`);
    if (mine !== post || !ui) return;
    const answered = post.doc.qa.filter((x) => x.a.trim());
    post.doc.qa = [...answered, ...items.filter((q) => !answered.some((x) => x.q === q)).map((q) => ({ q, a: '' }))];
    changed(); drawQuestions();
    ui.questions.querySelectorAll('textarea')[answered.length]?.focus();
  } catch (e) { oops(e); } finally { if (ui) { ui.ask.disabled = false; ui.ask.textContent = post.doc.qa.length ? 'Ask more questions' : 'Ask me questions'; } }
}
function drawQuestions() {
  ui.questions.replaceChildren(...post.doc.qa.map((x) => {
    const field = h('textarea', { rows: 1, value: x.a, 'aria-label': x.q, placeholder: 'Skip it if it doesn’t matter', oninput: () => { x.a = field.value; changed(); grow(field); } });
    requestAnimationFrame(() => grow(field));
    return h('div', { class: 'question' }, h('p', null, x.q), h('div', { class: 'row tight' }, field, micButton(field),
      h('button', { class: 'ghost square', 'aria-label': 'Remove question', onclick: () => { post.doc.qa = post.doc.qa.filter((y) => y !== x); changed(); drawQuestions(); } }, icon('close'))));
  }));
}

// --- attachments ------------------------------------------------------------------

async function addFiles(files) {
  const mine = post;
  try { await ensurePost(); } catch (e) { return oops(e); }
  for (const file of files) {
    const row = h('li', { class: 'item' }, h('span', { class: 'spinner' }), `Adding ${file.name}…`);
    ui?.attachments.append(row);
    try {
      const form = new FormData();
      form.append('file', file);
      const a = await api('POST', `/posts/${mine.id}/files`, form);
      if (mine !== post || !ui) return;
      post.attachments.push(a);
      analyze(a);
      drawAttachments();
    } catch (e) { row.remove(); toast(`${file.name}: ${e.message}`, 'error'); }
  }
}
const unstudied = (a) => (['image', 'video'].includes(a.kind) ? !a.notes : !!a.meta.source && !a.meta.studied);
function analyze(a, fresh = false) {
  if (pending.has(a.id)) return;
  const mine = post;
  a.problem = '';
  const job = api('POST', `/attachments/${a.id}/analyze${fresh ? '?fresh=true' : ''}`).then((r) => { a.notes = r.notes; a.meta = r.meta || a.meta; a.name = r.name || a.name; },
    (e) => { a.problem = e.message; if (fresh || a.notes) oops(e); })
    .finally(() => { if (mine === post) { pending.delete(a.id); if (ui) { drawAttachments(); textChecks(); } } });
  pending.set(a.id, job);
  drawAttachments();
}
// Opens a link, attaches it and has it studied. Resolves to false when it could not be added.
function addLink(address) {
  const mine = post, url = fullUrl(address), key = 'link ' + url;
  if (pending.has(key)) return pending.get(key);
  const waiting = h('li', { class: 'item' }, h('div', { class: 'opening' }, h('span', { class: 'spinner' }), `Opening ${url.replace(/^https?:\/\/(www\.)?/, '')}…`));
  ui.attachments.after(waiting);
  const job = (async () => {
    try {
      await ensurePost();
      const a = await api('POST', `/posts/${mine.id}/links`, { url });
      if (mine !== post || !ui || post.attachments.some((x) => x.id === a.id)) return true;
      post.attachments.push(a);
      if (unstudied(a)) analyze(a); else drawAttachments();
      return true;
    } catch (e) { oops(e); return false; } finally { waiting.remove(); if (mine === post) pending.delete(key); }
  })();
  pending.set(key, job);
  return job;
}
const fullUrl = (s) => { s = s.trim(); return /^https?:\/\//i.test(s) ? s : 'https://' + s; };
// Links written into the notes are attached and read as well. LinkedIn profiles and pages become mentions.
function absorb() {
  if (!ui || busy) return;
  absorbMentions();
  const found = post.doc.notes.match(/(?:https?:\/\/|www\.|git(?:hub|lab)\.com\/)[^\s<>"'«»“”]+/gi) || [];
  for (const raw of new Set(found.map((u) => fullUrl(u.replace(/[.,;:!?)\]]+$/, ''))))) {
    if (raw.match(LINKEDIN) || post.attachments.some((a) => a.url === raw) || post.doc.skipLinks?.includes(raw)) continue;
    addLink(raw);
  }
}
// Waits until every link and file has been read, including links found just now.
async function settle(onwait) {
  absorb();
  let skipped = false;
  const skip = new Promise((r) => { ui.skip = () => { skipped = true; r(); }; });
  // Skipping is safe: the raw text of a link stands in for the notes about it.
  while (pending.size && !skipped) { onwait?.(); await Promise.race([skip, Promise.all(pending.values())]); }
  if (ui) ui.skip = null;
}

// A one-line row that opens to show its settings.
const openRows = (list) => new Set([...list.querySelectorAll('details[open]')].map((d) => d.dataset.id));
function row(id, open, head, body, removeLabel, remove) {
  return h('li', { class: 'item' }, h('details', { 'data-id': id, open: open.has(id) }, h('summary', { title: 'Show details' }, head), h('div', { class: 'item-body' }, body)),
    h('button', { class: 'ghost square', 'aria-label': removeLabel, onclick: remove }, icon('close')));
}
function drawAttachments() {
  if (!ui) return;
  const list = post.attachments;
  const patch = async (a, values) => { Object.assign(a, values); try { await api('PATCH', '/attachments/' + a.id, values); } catch (e) { oops(e); } drawPreview(); textChecks(); };
  const open = openRows(ui.attachments);
  ui.attachments.replaceChildren(...list.map((a, i) => {
    const thumb = a.kind === 'image' ? a.file : a.meta.image;
    const reading = pending.has(a.id), problem = !a.notes && !reading && (a.problem || a.meta.warning);
    const state = reading ? { video: 'Watching and listening…', image: 'Looking at the picture…', document: 'Studying the document…', link: 'Studying what’s in the link…' }[a.kind]
      : problem || (a.notes ? (a.meta.read?.length ? 'Read: ' + a.meta.read.join(', ') : 'Read by the AI') : 'Describe it for the AI');
    return row(a.id, open, [thumb ? h('img', { class: 'thumb', src: '/uploads/' + thumb, alt: '' }) : h('span', { class: 'thumb' }, { link: icon('link'), video: 'Video', document: 'PDF', image: '' }[a.kind]),
      h('span', { class: 'grow' }, h('b', { title: a.url || a.name }, a.name),
        h('small', { class: problem ? 'warn' : '' }, reading && h('span', { class: 'spinner' }), state, !a.in_post && ', not shown in the post'))],
    [h('label', { class: 'field' }, 'What the AI knows about this', h('textarea', { rows: a.notes.length > 300 ? 10 : 4, value: a.notes, placeholder: 'What does it show, and why does it matter?', onchange: (e) => patch(a, { notes: e.target.value }).then(drawAttachments) })),
      h('div', { class: 'row tight' }, h('label', { class: 'check grow' }, h('input', { type: 'checkbox', checked: a.in_post, onchange: (e) => patch(a, { in_post: e.target.checked }).then(drawAttachments) }), a.kind === 'link' ? 'Include the link' : 'Show it in the post'),
        !reading && h('button', { class: 'ghost', title: 'Replaces the text above', onclick: () => analyze(a, true) }, 'Read again'),
        a.kind === 'image' && i > 0 && h('button', { class: 'ghost', onclick: () => {
          [list[i - 1], list[i]] = [list[i], list[i - 1]];
          drawAttachments();
          api('PUT', `/posts/${post.id}/order`, { ids: list.map((x) => x.id) }).catch(oops);
        } }, icon('up'), 'Move up'))],
    `Remove ${a.name}`, async () => {
      try { await api('DELETE', '/attachments/' + a.id); post.attachments = post.attachments.filter((x) => x !== a);
        // Don't bring it back just because the address is still in the notes.
        if (a.url) { post.doc.skipLinks = [...(post.doc.skipLinks || []), a.url]; changed(); }
        drawAttachments(); } catch (e) { oops(e); }
    });
  }));
  drawPreview(); textChecks();
}

// --- mentions -----------------------------------------------------------------------

function addMention(c) {
  if (!post.doc.mentions.some((m) => m.id === c.id)) {
    post.doc.mentions.push({ ...c, note: '', mode: isGroup(c.url) ? 'link' : 'tag' });
    post.doc.skipMentions = (post.doc.skipMentions || []).filter((n) => n !== c.name);
    changed(); drawMentions();
  }
  return post.doc.mentions.find((m) => m.id === c.id);
}
// Turns a typed name or a LinkedIn address into a mention. The server looks up the real name behind an address.
async function resolveMention(text) {
  const mine = post;
  const c = await api('POST', '/mentions/resolve', { text });
  if (mine !== post || !ui) return null;
  const { guessed, ...contact } = c;
  contacts = [...contacts.filter((x) => x.id !== c.id), contact];
  if (guessed) toast(`LinkedIn didn’t share the name, so “${c.name}” comes from the link. Click it under your notes to correct it.`);
  return addMention(contact);
}
// Text written by the AI is left out until the user edits it, so an invented @name is flagged and not adopted.
function absorbMentions(areas = [post.doc.notes]) {
  const d = post.doc;
  for (const raw of new Set(d.notes.match(LINKEDIN) || [])) {
    const key = 'mention ' + raw;
    if (pending.has(key)) continue;
    pending.set(key, resolveMention(raw).then((m) => {
      if (!m) return;
      const at = ui.notes.value.indexOf(raw);
      // “@Ann Lee https://linkedin.com/in/ann” needs the name only once.
      if (at >= 0) ui.notes.setRangeText(ui.notes.value.replace(raw, '').includes('@' + m.name) ? '' : '@' + m.name, at, at + raw.length, 'preserve');
      d.notes = ui.notes.value; changed(); grow(ui.notes);
    }).catch(oops).finally(() => pending.delete(key)));
  }
  for (const area of areas) {
    // People mentioned before are recognised by their full name, even without @.
    for (const c of contacts) if (/\s/.test(c.name) && area.includes(c.name) && !d.skipMentions?.includes(c.name)) addMention(c);
    const rest = d.mentions.reduce((t, m) => t.replaceAll('@' + m.name, ''), area);
    for (const [, name] of rest.matchAll(/(?:^|[\s(])@(\p{Lu}[\p{L}\p{N}’'-]*(?: \p{Lu}[\p{L}’'-]*){0,2})/gu)) {
      const key = 'mention ' + name;
      if (!pending.has(key)) pending.set(key, resolveMention(name).catch(oops).finally(() => pending.delete(key)));
    }
  }
}
function matches(q) {
  q = q.toLowerCase();
  return contacts.filter((c) => c.name.toLowerCase().includes(q)).sort((a, b) => b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q)).slice(0, 6);
}
// The list that opens when typing @.
function menu(box, onpick) {
  let options = [], at = 0;
  const draw = () => box.replaceChildren(...options.map((o, i) => h('button', { type: 'button', role: 'option', 'aria-selected': String(i === at), onmousedown: (e) => { e.preventDefault(); onpick(o); } },
    o.contact ? [h('span', { class: 'face ' + o.contact.kind }, initials(o.contact.name)), h('span', null, o.contact.name, h('small', null, KINDS[o.contact.kind]))] : [icon('plus'), h('span', null, o.label)])));
  return {
    show(list) { options = list; at = 0; box.hidden = !list.length; draw(); },
    hide() { box.hidden = true; },
    key(e) {
      if (box.hidden) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { at = (at + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length; draw(); }
      else if (e.key === 'Enter' || e.key === 'Tab') onpick(options[at]);
      else if (e.key === 'Escape') box.hidden = true;
      else return false;
      e.preventDefault();
      return true;
    },
  };
}
const suggestions = (q) => [...matches(q).map((contact) => ({ contact })), ...(q.trim() ? [{ label: `Mention “${q.trim()}”`, name: q.trim() }] : [])];

// Suggestions while typing @ in a text field. A pick is written into the text straight away.
function mentionMenu(field, typed) {
  const box = h('div', { class: 'menu floating', hidden: true, role: 'listbox' });
  const list = menu(box, async (o) => {
    list.hide();
    const area = field(), end = area.selectionStart, from = area.value.lastIndexOf('@', end - 1);
    try {
      const m = o.contact ? addMention(o.contact) : await resolveMention(o.name);
      if (!m || !area.isConnected) return;
      const shown = m.mode === 'link' && area === ui.text ? m.name + (area.value.includes(m.url) ? '' : ` (${m.url})`) : '@' + m.name;
      area.setRangeText(shown + (/^[\s.,!?;:)]/.test(area.value.slice(end)) ? '' : ' '), from, end, 'end');
      area.focus();
      typed();
    } catch (e) { oops(e); }
  });
  const suggest = () => {
    const area = field(), before = area.value.slice(0, area.selectionStart);
    const m = /(?:^|[\s(])@([^\n@]{0,30})$/.exec(before);
    if (!m || contacts.some((c) => m[1].startsWith(c.name)) || (!matches(m[1]).length && m[1].trim().split(/\s+/).length > 3)) return list.hide();
    const place = caret(area, before.length - m[1].length - 1);
    box.style.left = Math.max(0, Math.min(place.x, area.clientWidth - 250)) + 'px';
    box.style.top = place.y + 'px';
    list.show(suggestions(m[1]));
  };
  return { box, suggest, hide: list.hide, key: list.key };
}
function drawMentions() {
  ui.mentions.replaceChildren(...post.doc.mentions.map((m) => h('li', null,
    h('button', { title: m.url || 'Add a LinkedIn link', onclick: async () => {
      const c = await editMention(m);
      if (!c || !ui) return;
      if (c.forget) { contacts = contacts.filter((x) => x.id !== m.id); return dropMention(m); }
      if (c.name !== m.name) {
        const swap = (t) => t.replaceAll('@' + m.name, '@' + c.name);
        ui.notes.value = post.doc.notes = swap(post.doc.notes);
        setText(swap(post.doc.text));
      }
      Object.assign(m, c, { mode: isGroup(c.url) ? 'link' : 'tag' });
      contacts = contacts.map((x) => (x.id === c.id ? c : x));
      changed(); drawMentions();
    } }, h('span', { class: 'face ' + m.kind }, initials(m.name)), m.name),
    h('button', { class: 'ghost', 'aria-label': `Don’t mention ${m.name}`, onclick: () => dropMention(m) }, icon('close')))));
  drawPreview(); textChecks();
}
function dropMention(m) {
  const d = post.doc;
  d.mentions = d.mentions.filter((x) => x !== m);
  d.skipMentions = [...(d.skipMentions || []), m.name];
  ui.notes.value = d.notes = d.notes.replaceAll('@' + m.name, m.name);
  if (d.text.includes('@' + m.name)) setText(d.text.replaceAll('@' + m.name, m.name));
  changed(); drawMentions();
}

// --- the post -------------------------------------------------------------------------

function postPane() {
  const typed = () => { post.doc.text = ui.text.value; changed(); textChanged(); };
  const names = mentionMenu(() => ui.text, typed);
  ui.text = h('textarea', { class: 'post-text', 'aria-label': 'Post text', value: post.doc.text, spellcheck: true,
    placeholder: 'Write or paste your draft here. Type @ to mention someone.',
    oninput: () => { ui.typed = true; typed(); names.suggest(); }, onkeydown: names.key, onclick: names.suggest, onblur: () => { names.hide(); if (!busy && ui.typed) absorbMentions([post.doc.text]); ui.typed = false; } });
  ui.paint = h('div', { class: 'paint', 'aria-hidden': 'true' });
  ui.editor = h('div', { class: 'editor' }, ui.paint, ui.text, names.box);
  ui.read = h('div', { class: 'read' });
  ui.media = h('div');
  ui.comment = h('div');
  ui.modes = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'View' }, [['edit', 'Edit'], ['preview', 'Preview']].map(([k, l]) =>
    h('label', null, h('input', { type: 'radio', name: 'mode', value: k, onchange: () => mode(k) }), h('span', null, l))));
  ui.versions = h('div', { class: 'versions' });
  ui.count = h('span', { class: 'count', title: 'Characters used, LinkedIn allows 3,000' });
  ui.copy = h('button', { onclick: () => copy(post.doc.text.trim(), 'Post copied') }, icon('copy'), 'Copy post');
  ui.save = h('button', { onclick: saveToLibrary });

  ui.checks = h('ul', { class: 'checks' });
  ui.scope = h('p', { class: 'scope', hidden: true }, 'Only the selected text will change');
  ui.request = h('textarea', { rows: 2, placeholder: 'Tell the AI what to change', 'aria-label': 'What should change?', maxLength: 1000,
    onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } } });
  const send = async () => { if (ui.request.value.trim() && await refine('', 'Your request', ui.request.value) && ui) ui.request.value = ''; };
  // Keeping focus in the post keeps its selection visible.
  const tool = (label, run) => h('button', { onmousedown: (e) => e.preventDefault(), onclick: run }, label);
  ui.tools = h('fieldset', { class: 'tools' }, ui.scope,
    h('div', { class: 'ask' }, ui.request, h('div', { class: 'row tight' }, micButton(() => ui.request), h('span', { class: 'push' }), h('button', { class: 'primary', onclick: send }, 'Change'))),
    h('div', { class: 'chips' }, tool('Polish', () => refine('polish', 'Polished')), tool('Shorter', () => refine('shorter', 'Shorter')),
      tool('More personal', () => refine('personal', 'More personal')), tool('Simpler words', () => refine('simpler', 'Simpler')),
      tool('New opening', openings), tool('Change mood', changeMood), tool('Translate', translate), tool('Write again from notes', generate)));
  ui.statusText = h('span', { class: 'grow' });
  ui.stop = h('button', { onclick: () => busy?.abort.abort() }, 'Stop');
  ui.status = h('div', { class: 'working', hidden: true }, h('span', { class: 'spinner' }), ui.statusText, ui.stop);
  ui.card = h('article', { class: 'li-post' }, ui.editor, ui.read, ui.media, ui.comment);
  return h('section', { class: 'result', 'aria-label': 'Post' },
    h('div', { class: 'bar' }, h('button', { class: 'ghost', onclick: () => tab('brief') }, icon('left'), 'Notes'), h('span', { class: 'push' }), ui.saved, ui.save, h('button', { class: 'primary', onclick: publish }, 'Get it onto LinkedIn')),
    h('div', { class: 'work' },
      h('div', { class: 'stage' }, h('div', { class: 'card-bar' }, ui.modes, ui.versions, h('span', { class: 'push' }), micButton(() => { mode('edit'); return ui.text; }), ui.copy), ui.card, ui.count),
      h('aside', { class: 'helper', 'aria-label': 'AI changes' }, h('h2', null, 'Improve it'), ui.status, ui.tools, ui.checks)));
}
function mode(name) {
  ui.mode = name;
  ui.modes.querySelector(`[value=${name}]`).checked = true;
  ui.editor.hidden = name !== 'edit';
  ui.read.hidden = name !== 'preview';
  delete ui.read.dataset.open;
  drawPreview();
}
// Position of a character inside a textarea, measured with a hidden copy.
function caret(area, index) {
  const s = getComputedStyle(area);
  const twin = h('div', { style: `position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;width:${area.clientWidth}px;padding:${s.padding};font:${s.font};line-height:${s.lineHeight}` }, area.value.slice(0, index));
  const mark = h('span', null, '@');
  twin.append(mark);
  document.body.append(twin);
  const at = { x: mark.offsetLeft, y: mark.offsetTop + mark.offsetHeight - area.scrollTop + area.offsetTop + 4 };
  twin.remove();
  return at;
}
function selection() {
  const { selectionStart: a, selectionEnd: b, value } = ui.text;
  return b > a && value.slice(a, b).trim() && b - a < value.trim().length ? [a, b] : null;
}
function showSelection() { if (ui && !busy) ui.scope.hidden = !selection(); }
function setText(text) { ui.text.value = post.doc.text = text; changed(); textChanged(); }
function count() {
  const n = post.doc.text.length;
  ui.count.textContent = `${n.toLocaleString()} / 3,000`;
  ui.count.classList.toggle('over', n > LIMIT);
}
function textChanged(redraw = true) {
  count();
  if (!busy) setGo();
  ui.tools.disabled = !!busy || !post.doc.text.trim();
  if (redraw) drawPreview();
  textChecks();
}

// Versions: every AI change and the text before it, so nothing written is ever lost.
function keep(label) {
  const { versions, text, at } = post.doc;
  if (!text.trim() || versions[at]?.text === text) return;
  versions.push({ text, label });
  if (versions.length > 30) versions.shift();
  post.doc.at = versions.length - 1;
}
function drawVersions() {
  const { versions, at } = post.doc;
  const go = (step) => {
    const before = post.doc.at;
    keep('Your edit');
    const to = Math.max(0, Math.min(post.doc.versions.length - 1, before + step));
    post.doc.at = to;
    setText(post.doc.versions[to].text);
    drawVersions();
  };
  ui.versions.replaceChildren(...(versions.length < 2 ? [] : [
    h('button', { class: 'ghost square', 'aria-label': 'Previous version', disabled: at <= 0 || !!busy, onclick: () => go(-1) }, icon('left')),
    h('span', null, `${at + 1} of ${versions.length}`, h('small', null, versions[at]?.label)),
    h('button', { class: 'ghost square', 'aria-label': 'Next version', disabled: at >= versions.length - 1 || !!busy, onclick: () => go(1) }, icon('right'))]));
}

// Runs one AI job that streams into the post.
async function run(label, path, body, place) {
  const mine = post, before = post.doc.text;
  let finish, ok = false;
  keep('Your edit');
  busy = { abort: new AbortController(), done: new Promise((r) => { finish = r; }) };
  const job = busy;
  mode('edit');
  ui.text.readOnly = true;
  setGo('Starting the model…'); drawVersions(); textChanged(false);
  const slow = setTimeout(() => toast('The model is slow to start, usually because memory is full. Close some apps or pick a smaller model.', '',
    { label: 'Settings', run: () => { location.hash = '#/settings'; } }), 25000);
  try {
    const result = await stream(path(mine.id), body, job.abort.signal, (soFar) => {
      if (!soFar.trim()) return;
      clearTimeout(slow);
      setGo('Writing…');
      ui.text.value = mine.doc.text = place(soFar);
      count();
      drawPreview();
    });
    mine.doc.text = place(result.text);
    if ('comment' in result) mine.doc.comment = result.comment;
    ok = true;
  } catch (e) {
    mine.doc.text = before;
    if (e.name === 'AbortError') toast('Stopped. Your post is unchanged.'); else oops(e);
  }
  clearTimeout(slow);
  busy = null;
  ui.text.readOnly = false;
  ui.text.value = mine.doc.text;
  if (ok) keep(label);
  changed(); textChanged(); drawVersions();
  if (!ok && !before.trim() && mine.doc.notes.trim()) tab('brief');
  finish();
  return ok;
}
async function generate() {
  const d = post.doc;
  if (!d.notes.trim() && !d.qa.some((x) => x.a.trim()) && !post.attachments.length) {
    tab('brief'); ui.notes.focus();
    return toast('Add a few words about what happened first. You can also dictate them.');
  }
  if (ui.preparing) return;
  ui.preparing = true;
  const mine = post;
  try {
    await settle(() => setGo('Studying your attachments…'));
    await flush();
  } catch (e) { return oops(e); } finally { if (ui) { ui.preparing = false; setGo(); } }
  if (mine !== post || !ui) return;
  tab('post');
  await run('Written from notes', (id) => `/posts/${id}/generate`, {}, (t) => t);
}
async function refine(action, label, instruction = '', language = '') {
  const text = post.doc.text, range = selection();
  try { await flush(); } catch (e) { return oops(e); }
  if (!ui || busy) return false;
  // Whitespace around the selection stays put.
  let [a, b] = range || [0, 0];
  while (a < b && /\s/.test(text[a])) a++;
  while (b > a && /\s/.test(text[b - 1])) b--;
  return run(label, (id) => `/posts/${id}/refine`, { text, part: range ? text.slice(a, b) : null, action, instruction, language },
    (t) => (range ? text.slice(0, a) + t + text.slice(b) : t));
}
async function openings() {
  const text = post.doc.text, end = (text + '\n').indexOf('\n');
  const chosen = await dialog('Choose a new opening', (close) => {
    const list = h('div', { class: 'choices' }, h('p', { class: 'muted' }, h('span', { class: 'spinner' }), ' Writing four openings…'));
    const load = async () => {
      try {
        const { items } = await api('POST', '/hooks', { text });
        list.replaceChildren(...items.map((i) => h('button', { onclick: () => close(i) }, i)), h('button', { class: 'link', onclick: () => { list.replaceChildren(h('p', { class: 'muted' }, h('span', { class: 'spinner' }), ' Writing four more…')); load(); } }, 'Show others'));
      } catch (e) { oops(e); close(); }
    };
    load();
    return h('div', null, h('p', { class: 'current' }, h('small', null, 'Now'), text.slice(0, end)), list);
  });
  if (!chosen || !ui || post.doc.text !== text) return;
  keep('Your edit');
  setText(chosen + text.slice(end));
  keep('New opening'); drawVersions();
}
async function changeMood() {
  const o = post.doc.options;
  const picked = await dialog('Change the mood', (close) => {
    const mood = h('select', null, MOODS.map(([v, l]) => h('option', { value: v, selected: v === (o.mood === 'plain' ? 'humblebrag' : o.mood) }, l)));
    const strength = h('select', null, STRENGTHS.map(([v, l]) => h('option', { value: v, selected: v === o.strength }, l)));
    return h('form', { onsubmit: (e) => { e.preventDefault(); close({ mood: mood.value, strength: +strength.value }); } },
      h('div', { class: 'three' }, h('label', { class: 'field' }, 'Mood', mood), h('label', { class: 'field' }, 'Strength', strength)),
      h('p', { class: 'hint' }, 'Only the attitude changes, not the facts. The current text stays available as an earlier version.'),
      h('div', { class: 'row end' }, h('button', { class: 'primary' }, 'Rewrite')));
  });
  if (!picked) return;
  const { moods, strengths } = await api('GET', '/moods').catch((e) => { oops(e); return {}; });
  if (!moods) return;
  const label = MOODS.find(([v]) => v === picked.mood)[1];
  refine('', label, `Rewrite it in this mood. ${moods[picked.mood]} ${picked.mood === 'plain' ? '' : strengths[picked.strength]} Keep every fact, name, @mention, link and hashtag; change only attitude, framing and wording.`);
}
async function translate() {
  const language = await dialog('Translate the post', (close) => {
    const input = h('input', { list: 'languages', required: true, maxLength: 40, value: post.doc.options.language, placeholder: 'Language' });
    return h('form', { onsubmit: (e) => { e.preventDefault(); close(input.value.trim()); } }, h('label', { class: 'field' }, 'Into', input),
      h('p', { class: 'hint' }, 'The current text stays available as an earlier version.'), h('div', { class: 'row end' }, h('button', { class: 'primary' }, 'Translate')));
  });
  if (language) refine('translate', language, '', language);
}

// --- checks -----------------------------------------------------------------------------

function textChecks() {
  if (!ui?.checks || busy) return;
  const d = post.doc, text = d.text, out = [];
  const warn = (message, label, act) => out.push(h('li', null, h('span', null, message), label && h('button', { class: 'link', onclick: act }, label)));
  if (text.trim()) {
    if (text.length > LIMIT) warn(`${(text.length - LIMIT).toLocaleString()} characters too long for LinkedIn.`, 'Shorten', () => refine('shorter', 'Shorter'));
    const plain = text.replace(/https?:\/\/\S+/g, ''), digits = (s) => s.replace(/[.,\s]/g, '');
    const known = [d.notes, ...d.qa.map((x) => x.a), ...post.attachments.map((a) => a.name + ' ' + a.notes), ...d.mentions.map((m) => `${m.name} ${m.role} ${m.note}`)].join(' ');
    const facts = new Set((known.match(/\d+(?:[.,]\d+)*/g) || []).map(digits));
    const odd = [...new Set((plain.match(/\d+(?:[.,]\d+)*/g) || []).filter((n) => digits(n).length > 1 && !facts.has(digits(n))))];
    if (odd.length && d.notes.trim()) warn(`Not in your notes, please check: ${odd.join(', ')}`);
    for (const m of d.mentions) {
      const shown = m.mode === 'link' ? m.name : '@' + m.name;
      if (!text.includes(shown)) warn(`${shown} isn’t in the post.`, 'Add at the cursor', () => insertAt(ui.text, shown));
    }
    for (const a of post.attachments) {
      if (a.kind === 'link' && a.in_post && !(text + d.comment).includes(a.url)) warn(`The link to ${a.name} isn’t in the post.`, 'Add at the cursor', () => insertAt(ui.text, a.url));
    }
    const rest = d.mentions.reduce((t, m) => t.replaceAll('@' + m.name, ''), plain);
    for (const [, name] of rest.matchAll(/(?:^|[\s(])@([\p{L}][\p{L}\p{N}_.-]*)/gu)) warn(`@${name} isn’t linked to anyone yet.`, 'Mention', () => resolveMention(name).catch(oops));
    if ((plain.match(/#[\p{L}\p{N}_]+/gu) || []).length > 5) warn('More than five hashtags tends to look like spam.');
    if (text.split('\n')[0].length > 140) warn('The opening line is long. Phones cut it off before the end.', 'New opening', openings);
    const cjk = plain.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) || [];
    if (cjk.length && cjk.join('').length < plain.length / 10) warn(`Stray characters from another language: ${cjk.slice(0, 3).join(', ')}`);
    if (/\[[^\]\n]{3,}\]/.test(plain)) warn('There is still a placeholder in [brackets].');
  }
  const media = post.attachments.filter((a) => a.in_post && a.kind !== 'link'), shown = shownMedia(media);
  if (media.length > shown.length) warn('LinkedIn takes photos (up to 20), one video or one document per post, not a mix. The preview shows what fits.');
  if (out.length) out.unshift(h('li', { class: 'checks-title' }, 'Worth checking'));
  ui.checks.replaceChildren(...out);
}

// --- preview and output -----------------------------------------------------------------

const setSave = () => { ui.save.textContent = { draft: 'Save to library', ready: 'In your library', posted: 'Posted' }[post.status]; ui.save.disabled = post.status !== 'draft'; };
function drawPreview() {
  if (!ui?.card) return;
  const d = post.doc, text = d.text;
  ui.copy.disabled = !!busy || !text.trim();
  ui.paint.replaceChildren(...paint(text, d.mentions), '\n');
  if (ui.mode === 'preview') {
    const body = h('div', { class: 'li-text clamp' }, text ? richText(text, d.mentions) : 'Nothing to preview yet.');
    const more = h('button', { class: 'li-more', hidden: true, onclick: () => { ui.read.dataset.open = '1'; drawPreview(); } }, '…more');
    ui.read.replaceChildren(body, more);
    if (ui.read.dataset.open) body.classList.remove('clamp'); else more.hidden = body.scrollHeight <= body.clientHeight + 2;
  }
  // Rebuilt only when it changes, so a playing video survives typing.
  const link = post.attachments.find((a) => a.kind === 'link' && a.in_post && text.includes(a.url));
  const media = post.attachments.filter((a) => a.kind !== 'link' || a === link), key = JSON.stringify(shownMedia(media).map((a) => [a.id, a.name, a.meta.image]));
  if (ui.media.dataset.key !== key) { ui.media.dataset.key = key; ui.media.replaceChildren(...[mediaBlock(media)].filter(Boolean)); }
  ui.comment.replaceChildren(...(d.comment ? [h('div', { class: 'li-comment' }, h('div', { class: 'row' }, h('b', null, 'First comment'), h('button', { class: 'link push', onclick: () => copy(d.comment, 'Comment copied') }, 'Copy')), h('p', null, richText(d.comment, d.mentions)))] : []));
}
async function setStatus(status) {
  await flush();
  await api('PUT', '/posts/' + post.id, { status });
  post.status = status;
  setSave();
}
async function saveToLibrary() {
  if (busy) return;
  if (!post.doc.text.trim()) return toast('There is no post to save yet.');
  try {
    if (post.status === 'draft') await setStatus('ready'); else await flush();
    toast('Saved to your library', '', { label: 'Open library', run: () => { location.hash = '#/library'; } });
  } catch (e) { oops(e); }
}
async function publish() {
  const d = post.doc, text = d.text.trim();
  if (busy) return;
  if (!text) return toast('There is no post yet.');
  const tags = d.mentions.filter((m) => m.mode === 'tag' && text.includes('@' + m.name));
  const files = shownMedia(post.attachments.filter((a) => a.kind !== 'link'));
  await dialog('Get it onto LinkedIn', (close) => {
    const step = (title, ...body) => h('li', null, h('b', null, title), ...body);
    const url = h('input', { type: 'url', value: d.postedUrl || '', placeholder: 'Link to the published post (optional)', 'aria-label': 'Link to the published post' });
    return h('div', null, h('ol', { class: 'steps' },
      step('Copy the text and paste it into a new LinkedIn post', h('div', { class: 'row tight' }, h('button', { class: 'primary', onclick: () => copy(text, 'Post copied') }, 'Copy text'),
        h('a', { class: 'button', href: 'https://www.linkedin.com/feed/?shareActive=true', target: '_blank', rel: 'noreferrer' }, 'Open LinkedIn'))),
      tags.length > 0 && step('Turn the names into tags', h('p', { class: 'muted' }, 'LinkedIn only creates a tag when you pick the name from its own list, so no app can paste one. After pasting, retype each @name there and pick it.'),
        h('ul', { class: 'plain' }, tags.map((m) => h('li', { class: 'row tight' }, h('span', { class: 'grow' }, '@' + m.name), h('button', { onclick: () => copy('@' + m.name, 'Name copied') }, 'Copy name'), h('a', { class: 'button', href: profileUrl(m), target: '_blank', rel: 'noreferrer' }, m.url ? 'Open profile' : 'Find on LinkedIn'))))),
      files.length > 0 && step('Attach the files', h('ul', { class: 'plain' }, files.map((a) => h('li', { class: 'row tight' }, h('span', { class: 'grow' }, a.name), h('a', { class: 'button', href: `/api/attachments/${a.id}/download`, download: '' }, 'Download'))))),
      d.comment && step('Add the links as the first comment', h('p', { class: 'quote' }, d.comment), h('button', { onclick: () => copy(d.comment, 'Comment copied') }, 'Copy comment')),
      step('Mark it as posted', h('div', { class: 'row tight' }, url, h('button', { onclick: async () => {
        d.postedUrl = url.value.trim(); changed();
        try { await setStatus('posted'); toast('Marked as posted'); close(); } catch (e) { oops(e); }
      } }, 'Mark as posted')))));
  }, 'wide');
}
