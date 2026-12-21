// Records the microphone and types the transcript at the cursor of a text field.
import { api, dialog, h, icon, oops, toast } from './util.js';

const bar = document.getElementById('recorder');
let active = null;

export function micButton(target, label = '') {
  return h('button', {
    type: 'button', class: label ? 'mic' : 'mic square ghost', title: 'Dictate', 'aria-label': label || 'Dictate',
    onclick: () => start(typeof target === 'function' ? target() : target),
  }, icon('mic'), label);
}

export function insertAt(field, text) {
  const start = field.selectionStart ?? field.value.length, end = field.selectionEnd ?? start;
  const before = field.value.slice(0, start), after = field.value.slice(end);
  const lead = before && !/\s$/.test(before) ? ' ' : '', tail = after && !/^[\s.,!?;:]/.test(after) ? ' ' : '';
  field.value = before + lead + text + tail + after;
  const caret = (before + lead + text).length;
  field.focus();
  field.setSelectionRange(caret, caret);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

async function offerDownload(status) {
  await dialog('Set up dictation', (close) => {
    const note = h('p', { class: 'muted' }, 'Your recordings are never uploaded. The model runs on this computer after the download.');
    const go = h('button', {
      class: 'primary', onclick: async () => {
        go.disabled = true;
        go.textContent = 'Downloading…';
        try {
          await api('POST', '/speech/download');
          for (;;) {
            await new Promise((r) => setTimeout(r, 2500));
            if (!go.isConnected) return;
            const s = await api('GET', '/speech');
            if (s.installed && !s.downloading) { toast('Dictation is ready'); return close(); }
            if (s.error) throw new Error(s.error);
          }
        } catch (e) { oops(e); go.disabled = false; go.textContent = 'Try again'; }
      },
    }, 'Download speech model');
    if (status.downloading) go.click();
    return h('div', null, h('p', null, `Dictation needs a one-time download of the Whisper speech model (${status.model}, up to 1.6 GB).`), note,
      h('div', { class: 'row end' }, go));
  });
}

async function start(field) {
  if (active) return toast('Finish the current recording first.');
  active = { starting: true };
  let media;
  try {
    const status = await api('GET', '/speech');
    if (!status.installed) { active = null; return offerDownload(status); }
    media = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    active = null;
    return toast(e.name === 'NotAllowedError' ? 'Microphone access is blocked. Allow it in the browser’s site settings.'
      : e.name === 'NotFoundError' ? 'No microphone was found.' : e.message, 'error');
  }
  const recorder = new MediaRecorder(media), chunks = [], began = Date.now();
  const audio = new AudioContext(), meter = audio.createAnalyser();
  audio.createMediaStreamSource(media).connect(meter);
  meter.fftSize = 256;
  const levels = new Uint8Array(meter.frequencyBinCount);
  const bars = Array.from({ length: 16 }, () => h('i'));
  const clock = h('b', null, '0:00');
  let keep = true;
  const tick = setInterval(() => {
    const s = Math.floor((Date.now() - began) / 1000);
    clock.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    meter.getByteFrequencyData(levels);
    bars.forEach((b, i) => { b.style.height = 4 + (levels[2 + i * 3] / 255) * 24 + 'px'; });
  }, 80);
  const onKey = (e) => { if (e.key === 'Escape') { keep = false; recorder.stop(); } };
  document.addEventListener('keydown', onKey);
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = async () => {
    clearInterval(tick);
    document.removeEventListener('keydown', onKey);
    media.getTracks().forEach((t) => t.stop());
    audio.close();
    try {
      if (!keep) return;
      bar.replaceChildren(h('span', { class: 'spinner' }), 'Turning your recording into text…');
      const form = new FormData();
      form.append('audio', new Blob(chunks, { type: recorder.mimeType }), 'recording');
      form.append('language', (await api('GET', '/settings')).speech_language);
      const { text } = await api('POST', '/transcribe', form);
      if (!text) toast('No speech was heard. Check your microphone and try again.', 'error');
      else if (field.isConnected) insertAt(field, text);
      else { await navigator.clipboard.writeText(text).catch(() => {}); toast('You left the page, so the transcript was copied instead.'); }
    } catch (e) { oops(e); } finally { bar.hidden = true; active = null; }
  };
  bar.replaceChildren(h('span', { class: 'dot' }), clock, h('span', { class: 'meter', 'aria-hidden': 'true' }, bars),
    h('span', { class: 'hide-small' }, 'Listening on this computer only'),
    h('button', { onclick: () => { keep = false; recorder.stop(); } }, 'Cancel'),
    h('button', { class: 'primary', onclick: () => recorder.stop() }, 'Done'));
  bar.hidden = false;
  recorder.start(1000);
}
