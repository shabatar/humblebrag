import { api, debounce, h, oops, toast } from './util.js';
import { micButton } from './dictate.js';

export async function showSettings(view, refreshStatus) {
  const [s, status] = await Promise.all([api('GET', '/settings'), refreshStatus()]);
  const save = debounce(async (values) => { try { await api('PUT', '/settings', values); toast('Saved'); if ('model' in values) refreshStatus(); } catch (e) { oops(e); } }, 500);
  const samples = h('textarea', { rows: 9, value: s.voice_samples, placeholder: 'Paste one to three posts or messages you wrote yourself. Put --- on its own line between them.', onchange: (e) => save({ voice_samples: e.target.value }) });
  const speech = status.speech;
  view.replaceChildren(h('div', { class: 'page narrow' }, h('h1', null, 'Settings'),
    h('section', null, h('h2', null, 'Write like me'),
      h('p', { class: 'muted' }, 'The AI copies the rhythm and vocabulary of these samples. You can also mark posts in the library with “My voice”.'),
      samples, h('div', null, micButton(samples, 'Dictate'))),
    h('section', null, h('h2', null, 'Local AI'),
      status.error && h('p', { class: 'warn' }, status.error),
      status.models.length > 0 && h('label', { class: 'field' }, 'Writing model', h('select', { onchange: (e) => save({ model: e.target.value }) },
        status.models.map((m) => h('option', { value: m.name, selected: m.name === status.model }, `${m.name} (${(m.size / 1e9).toFixed(1)} GB${m.vision ? ', reads images' : ''})`)))),
      h('p', { class: 'muted' }, 'Models come from Ollama. Larger ones usually write better, especially in languages other than English. Cloud models are left out on purpose.'),
      h('label', { class: 'field' }, 'Dictation language', h('select', { onchange: (e) => save({ speech_language: e.target.value }) },
        [['', 'Detect automatically'], ['en', 'English'], ['de', 'German'], ['es', 'Spanish'], ['fr', 'French'], ['it', 'Italian'], ['nl', 'Dutch'], ['pl', 'Polish'], ['pt', 'Portuguese'], ['ru', 'Russian'], ['uk', 'Ukrainian'], ['cs', 'Czech'], ['tr', 'Turkish'], ['ja', 'Japanese'], ['zh', 'Chinese']]
          .map(([v, l]) => h('option', { value: v, selected: v === s.speech_language }, l)))),
      h('p', { class: 'muted' }, speech.installed ? `Speech model: ${speech.model}, ready.` : 'The speech model is not installed yet. Press any microphone button to set it up.')),
    h('section', null, h('h2', null, 'Where your data goes'),
      h('p', null, 'Posts, notes, files and recordings stay on this computer, in the data folder of the app. Writing, reading photos and dictation all run locally.'),
      h('p', null, 'The internet is only used to open links you add, including public LinkedIn pages to look up a name, and for the one-time download of the speech model.'))));
}
