// The cover letter card on a job page: draft in the background, show the flags, edit, save, copy and
// download. Nothing here sends a letter anywhere. Text is always added with textContent.
import { el, sendJson } from './ui.js';

// Matches LETTER_MAX_WORDS in src/config.mjs; the server's check on save is the one that counts.
const MAX_WORDS = 350;
const SLOW_SECONDS = 180;
const FLAG_NAMES = { claim: 'Claim to check', number: 'Number to check', note: 'Note' };

const isActive = (run) => run?.state === 'queued' || run?.state === 'running';

function seconds(fromIso) {
  return Math.max(0, Math.round((Date.now() - new Date(fromIso).getTime()) / 1000));
}

function when(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function countWords(text) {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

// "Lumenfield AI Engineer cover letter.txt", without characters Windows, macOS or Linux reject.
export function letterFileName(company, title) {
  const name = [company, title, 'cover letter']
    .filter(Boolean)
    .join(' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .replace(/[. ]+$/, '');
  return `${name || 'cover letter'}.txt`;
}

// onStart() reloads the job and follows progress; onAnalyze(button) starts an analysis.
export function createLetterCard({ jobId, onStart, onAnalyze }) {
  const status = el('div');
  const content = el('div');
  const node = el('section', { className: 'card letter' }, el('h2', { textContent: 'Cover letter' }), status, content);
  let shownId = null;
  let editor = null;

  async function draft(button, message) {
    if (editor?.dirty && !confirm('You have unsaved edits. Redraft anyway? Your saved text stays in the database as an earlier draft.')) return;
    button.disabled = true;
    try {
      await sendJson('POST', `/api/jobs/${jobId}/letter`, {});
      await onStart();
    } catch (err) {
      button.disabled = false;
      message.textContent = err.body?.needsAnalysis ? err.message : `Could not start the draft: ${err.message}`;
      message.className = 'message error';
      message.hidden = false;
    }
  }

  function draftButton(label) {
    const message = el('p', { className: 'message', role: 'status', hidden: true });
    const button = el('button', { type: 'button', textContent: label });
    button.addEventListener('click', () => draft(button, message));
    return [button, message];
  }

  function analyzeButton() {
    const button = el('button', { type: 'button', textContent: 'Analyze first' });
    button.addEventListener('click', () => onAnalyze(button));
    return button;
  }

  function renderStatus({ letter, letterRun: run, analysis, run: analysisRun }) {
    if (isActive(run)) {
      const waiting = run.state === 'queued';
      const elapsed = seconds(waiting ? run.queuedAt : run.startedAt);
      status.replaceChildren(
        el(
          'div',
          { className: 'progress-card', ariaBusy: 'true' },
          el('h3', { textContent: waiting ? 'Waiting for the model to finish another job' : 'Writing the draft with the local model' }),
          el('progress', { ariaLabel: 'Cover letter draft in progress' }),
          el('p', { role: 'status', textContent: `${waiting ? 'Queued' : 'Drafting'}. ${elapsed} seconds so far; it usually takes about 2 minutes.` }),
          elapsed > SLOW_SECONDS
            ? el('p', { className: 'muted', textContent: 'Still working. If the model does not answer within 5 minutes, this stops and says so.' })
            : null,
        ),
      );
      return;
    }
    if (run?.state === 'failed') {
      const e = run.error ?? {};
      status.replaceChildren(
        el(
          'div',
          { className: 'banner error', role: 'alert' },
          el('h3', { textContent: 'The draft did not finish' }),
          el('p', { textContent: e.message ?? 'Unknown error.' }),
          e.details?.length ? el('ul', {}, ...e.details.slice(0, 8).map((d) => el('li', { textContent: d }))) : null,
          e.raw ? el('details', { open: true }, el('summary', { textContent: 'Raw model reply' }), el('pre', { className: 'raw', textContent: e.raw })) : null,
          letter ? el('p', { className: 'muted', textContent: 'The letter below is from an earlier draft.' }) : null,
          ...(analysis ? draftButton('Try again') : [analyzeButton()]),
        ),
      );
      return;
    }
    if (!analysis) {
      const running = isActive(analysisRun);
      status.replaceChildren(
        el('p', {
          textContent: running
            ? 'The analysis is still running. The letter is built from it, so you can queue a draft now and it starts right after.'
            : 'This job has not been analyzed yet. The letter is built from the analysis, so analyze it first.',
        }),
        ...(running ? draftButton('Draft when the analysis is done') : [analyzeButton()]),
      );
      return;
    }
    if (!letter) {
      status.replaceChildren(
        el('p', { textContent: 'No draft yet. The local model writes one in your voice from your resume and this analysis, in about 2 minutes. Every claim is checked against the resume.' }),
        ...draftButton('Draft a cover letter'),
      );
      return;
    }
    status.replaceChildren();
  }

  function update(data) {
    renderStatus(data);
    if (!data.letter) {
      shownId = null;
      editor = null;
      content.replaceChildren();
    } else if (data.letter.id !== shownId) {
      shownId = data.letter.id;
      editor = letterView(data);
      content.replaceChildren(editor.node);
    }
    editor?.setBusy(isActive(data.letterRun));
  }

  // The draft itself. Built once per letter, so typing is never lost when the page refreshes.
  function letterView({ letter: first, job, analysis }) {
    let letter = first;
    const view = { dirty: false };
    const meta = el('p', { className: 'small muted model-line' });
    const flagsBox = el('div');
    const text = el('textarea', { id: 'letter-body', className: 'letter-body', rows: 20, maxLength: 10000, value: letter.body, spellcheck: true });
    const counter = el('p', { className: 'small', id: 'letter-count' });
    const message = el('p', { className: 'message', role: 'status', hidden: true });
    const say = (t, kind = 'ok') => {
      message.textContent = t;
      message.className = `message ${kind}`;
      message.hidden = false;
    };
    const setDirty = (dirty) => {
      view.dirty = dirty;
      if (dirty) say('Unsaved changes.', 'info');
    };

    function renderCounter() {
      const words = countWords(text.value);
      const dashes = (text.value.match(/—/g) ?? []).length;
      const parts = [`${words} of ${MAX_WORDS} words`];
      if (words > MAX_WORDS) parts.push(`${words - MAX_WORDS} over the limit`);
      if (dashes) parts.push(`${dashes} em dash${dashes > 1 ? 'es' : ''}`);
      counter.textContent = parts.join(' · ');
      counter.className = `small ${words > MAX_WORDS || dashes ? 'warn-text' : 'muted'}`;
    }

    function renderMeta() {
      const parts = [`Drafted ${when(letter.createdAt)} by ${letter.model}.`];
      if (letter.editedAt) parts.push(`Edited ${when(letter.editedAt)}.`);
      if (letter.updatedAt !== letter.createdAt) parts.push(`Last saved ${when(letter.updatedAt)}.`);
      meta.textContent = parts.join(' ');
    }

    function renderFlags() {
      const draftFlags = letter.flags.filter((f) => f.source === 'draft' && f.kind !== 'note');
      const notes = letter.flags.filter((f) => f.kind === 'note');
      const style = letter.flags.filter((f) => f.source === 'style');
      const parts = [
        el('h3', { textContent: 'Claims not found in the resume' }),
        letter.editedAt
          ? el('p', {
              className: 'banner warn small',
              textContent: `These claim flags come from the draft of ${when(letter.createdAt)}. You edited the letter after that, so new or changed sentences were not checked against the resume and these flags may be stale.`,
            })
          : null,
        draftFlags.length
          ? el('ul', { className: 'flags' }, ...draftFlags.map(flagItem))
          : el('p', { className: 'muted', textContent: 'Every claim in the draft was found in the resume.' }),
        el('h3', { textContent: 'Style checks' }),
        el('p', { className: 'small muted', textContent: 'Rechecked every time you save: no em dashes, no dashes used as punctuation, at most 350 words.' }),
        style.length || notes.length
          ? el('ul', { className: 'flags' }, ...style.map((f) => el('li', { className: 'flag style', textContent: f.message })), ...notes.map((f) => el('li', { className: 'muted', textContent: f.message })))
          : el('p', { className: 'muted', textContent: 'All style checks pass.' }),
      ];
      flagsBox.replaceChildren(...parts.filter(Boolean));
    }

    function flagItem(f) {
      const box = el('input', { type: 'checkbox', checked: Boolean(f.confirmed), value: f.id, id: `flag-${f.id}` });
      box.addEventListener('change', () => setDirty(true));
      return el(
        'li',
        { className: `flag ${f.confirmed ? 'confirmed' : ''}` },
        el('span', { className: 'pill partly', textContent: FLAG_NAMES[f.kind] ?? f.kind }),
        ' ',
        f.claim ? el('strong', { textContent: f.claim }) : null,
        f.quote ? el('blockquote', { className: 'quote not-found', textContent: f.quote }) : null,
        el('p', { className: 'small', textContent: f.message }),
        el('label', { className: 'confirm', htmlFor: box.id }, box, ' I confirm this is true. If it is not, remove it from the letter.'),
      );
    }

    async function save(button) {
      button.disabled = true;
      const confirmed = [...flagsBox.querySelectorAll('input[type=checkbox]:checked')].map((b) => b.value);
      try {
        ({ letter } = await sendJson('PATCH', `/api/letters/${letter.id}`, { body: text.value, confirmed }));
        view.dirty = false;
        renderMeta();
        renderFlags();
        say('Saved. Style checks were run again.');
      } catch (err) {
        say(err.message, 'error');
      } finally {
        button.disabled = false;
      }
    }

    async function copy() {
      try {
        await navigator.clipboard.writeText(text.value);
        say('Copied to the clipboard.');
      } catch {
        text.select();
        say(document.execCommand('copy') ? 'Copied to the clipboard.' : 'Could not copy. The text is selected; press Ctrl+C.', 'info');
      }
    }

    function download() {
      const f = analysis?.fields ?? {};
      const name = letterFileName(job.company || f.company, job.title || f.title);
      const url = URL.createObjectURL(new Blob([text.value], { type: 'text/plain;charset=utf-8' }));
      const link = el('a', { href: url, download: name, hidden: true });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      say(view.dirty ? `Downloaded ${name}, including your unsaved changes.` : `Downloaded ${name}.`);
    }

    text.addEventListener('input', () => {
      renderCounter();
      setDirty(true);
    });
    const saveButton = el('button', { type: 'button', textContent: 'Save' });
    saveButton.addEventListener('click', () => save(saveButton));
    const copyButton = el('button', { type: 'button', className: 'secondary', textContent: 'Copy' });
    copyButton.addEventListener('click', copy);
    const downloadButton = el('button', { type: 'button', className: 'secondary', textContent: 'Download .txt' });
    downloadButton.addEventListener('click', download);
    const [redraftButton, redraftMessage] = draftButton('Redraft');
    redraftButton.className = 'secondary';

    // While a new draft is being written it will replace this one, so editing waits for it.
    const busyNote = el('p', { className: 'banner warn small', hidden: true, textContent: 'A new draft is being written. Editing is paused until it is ready; this draft stays saved.' });
    view.setBusy = (busy) => {
      text.readOnly = busy;
      saveButton.disabled = busy;
      redraftButton.disabled = busy;
      busyNote.hidden = !busy;
    };

    renderMeta();
    renderFlags();
    renderCounter();
    view.node = el(
      'div',
      { className: 'letter-view' },
      meta,
      flagsBox,
      el('label', { htmlFor: text.id, textContent: 'Letter' }),
      busyNote,
      text,
      counter,
      el('div', { className: 'actions' }, saveButton, copyButton, downloadButton, redraftButton),
      message,
      redraftMessage,
      el('p', { className: 'small muted', textContent: 'Nothing is sent from here. Copy or download the letter and send it yourself. Redrafting keeps this draft in the database.' }),
    );
    return view;
  }

  return { node, update };
}
