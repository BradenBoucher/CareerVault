// content.js — runs on every page
// Handles the right-click → draft flow:
//   1. Find the question text near the focused textarea
//   2. Show a floating panel with detected question + edit field
//   3. Call localhost:7878/draft with the question
//   4. Show the draft, let user Insert / Save / Cancel

const SERVER = 'http://127.0.0.1:7878';

// ---------- target tracking ----------
// Track the last editable element the user interacted with so we know
// where to insert the draft. Right-click sets this via contextmenu.
let lastTarget = null;

function isEditable(el) {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT' && /^(text|search|email|url|tel|)$/i.test(el.type || '')) return true;
  if (el.isContentEditable) return true;
  return false;
}

document.addEventListener('contextmenu', (e) => {
  if (isEditable(e.target)) lastTarget = e.target;
}, true);

document.addEventListener('focusin', (e) => {
  if (isEditable(e.target)) lastTarget = e.target;
}, true);

// ---------- walk-through state ----------
// Holds the queue of fields to walk through and the current index.
let walkQueue = [];
let walkIndex = 0;

/**
 * Find every "answer-worthy" field on the page, in DOM order.
 * Skips short inputs (names, emails), hidden fields, and read-only fields.
 */
function collectAnswerableFields() {
  const out = [];
  const seen = new Set();

  // textareas and contenteditables: always candidates
  const candidates = [
    ...document.querySelectorAll('textarea'),
    ...document.querySelectorAll('[contenteditable="true"], [contenteditable=""]'),
    ...document.querySelectorAll('input[type="text"], input:not([type])'),
  ];

  for (const el of candidates) {
    if (seen.has(el)) continue;
    seen.add(el);

    // Skip hidden, disabled, read-only fields
    if (el.disabled || el.readOnly) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 10) continue;

    // For plain inputs, require either no maxlength or a long maxlength (>200).
    // This filters out name/email/phone fields without throwing away open-ended boxes.
    if (el.tagName === 'INPUT') {
      const max = el.maxLength;
      if (max && max > 0 && max <= 200) continue;
    }

    out.push(el);
  }

  return out;
}

// ---------- question detection ----------
// Walk up the DOM looking for the most plausible question label for `el`,
// plus any extra context (example answers, help text, character limits).
// Returns { question, subtext, constraints }.
function findFieldContext(el) {
  if (!el) return { question: '', subtext: '', constraints: '' };

  const GENERIC = /^(your answer|answer|response|enter your answer|short answer|long answer)$/i;

  // ---- Find the form-item container ----
  // Google Forms / most ATS systems wrap each question in role=listitem / role=group / fieldset.
  let container = null;
  for (const sel of ['[role="listitem"]', '[role="group"]', 'fieldset']) {
    const found = el.closest(sel);
    if (found) { container = found; break; }
  }

  // ---- Question text ----
  let question = '';

  if (container) {
    // Heading inside the container is usually the question
    const heading = container.querySelector('[role="heading"], legend, h1, h2, h3, h4');
    const t = heading?.innerText?.trim();
    if (t && t.length >= 5) question = t;
  }

  if (!question && el.labels && el.labels.length) {
    const t = el.labels[0].innerText?.trim();
    if (t && !GENERIC.test(t)) question = t;
  }

  if (!question) {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const ref = document.getElementById(labelledBy);
      const t = ref?.innerText?.trim();
      if (t && !GENERIC.test(t)) question = t;
    }
  }

  if (!question) {
    const aria = el.getAttribute('aria-label')?.trim();
    if (aria && !GENERIC.test(aria)) question = aria;
  }

  if (!question) {
    // Walk up looking for any plausible label
    let node = el.parentElement;
    for (let i = 0; i < 6 && node; i++) {
      const own = (el.value || '').trim();
      let text = (node.innerText || '').trim();
      if (own && text.includes(own)) text = text.split(own)[0].trim();
      if (text.length >= 10 && text.length <= 600 && !GENERIC.test(text)) {
        question = text;
        break;
      }
      node = node.parentElement;
    }
  }

  if (!question) {
    const ph = el.placeholder?.trim() || '';
    question = GENERIC.test(ph) ? '' : ph;
  }

  // ---- Subtext: example answers, help text, descriptions ----
  // Strategy: take the container's full text, subtract the question and the
  // input's own value, and keep what's left if it looks meaningful.
  let subtext = '';
  if (container) {
    let fullText = (container.innerText || '').trim();
    const own = (el.value || '').trim();
    if (question) fullText = fullText.split(question).join(' ');
    if (own) fullText = fullText.split(own).join(' ');

    // Strip "Your answer" placeholder, "This is a required question", etc.
    fullText = fullText
      .replace(/your answer/gi, '')
      .replace(/this is a required question/gi, '')
      .replace(/\*\s*$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (fullText.length >= 10 && fullText.length <= 2000) {
      subtext = fullText;
    }
  }

  // ---- Constraints: character limits, required, maxlength ----
  const constraintParts = [];

  if (el.maxLength && el.maxLength > 0 && el.maxLength < 100000) {
    constraintParts.push(`Maximum ${el.maxLength} characters.`);
  }

  // Look in the question + subtext for explicit limits like "Max: 500 characters"
  const limitMatch = (question + ' ' + subtext).match(
    /(?:max(?:imum)?|limit|up to)[:\s]*(\d+)\s*(characters?|words?|chars?)/i
  );
  if (limitMatch) {
    constraintParts.push(`Stay within ${limitMatch[1]} ${limitMatch[2].toLowerCase()}.`);
  }

  if (el.required || el.getAttribute('aria-required') === 'true') {
    constraintParts.push('This field is required.');
  }

  const constraints = constraintParts.join(' ');

  return { question, subtext, constraints };
}

// ---------- floating panel UI ----------
let panel = null;

function closePanel() {
  if (panel) { panel.remove(); panel = null; }
}

function openPanel(ctx, walk) {
  closePanel();

  const isWalk = !!walk;
  const progress = isWalk ? `${walk.index + 1} / ${walk.total}` : '';

  panel = document.createElement('div');
  panel.id = 'cv-panel';
  panel.innerHTML = `
    <div class="cv-header">
      <span class="cv-title">CareerVault${isWalk ? ` <span class="cv-progress">${progress}</span>` : ''}</span>
      <button class="cv-x" title="Close">×</button>
    </div>
    <label class="cv-label">Detected question (edit if wrong)</label>
    <textarea class="cv-question" rows="3"></textarea>
    <label class="cv-label">Subtext / example / help text (optional)</label>
    <textarea class="cv-subtext" rows="3" placeholder="Examples, hints, or description from the question"></textarea>
    <label class="cv-label">Constraints (optional)</label>
    <input class="cv-constraints" type="text" placeholder="e.g. Stay within 500 characters." />
    <div class="cv-row">
      <button class="cv-draft">Draft answer</button>
      <span class="cv-status"></span>
    </div>
    <label class="cv-label">Draft</label>
    <textarea class="cv-answer" rows="10" placeholder="(draft will appear here)"></textarea>
    <div class="cv-row cv-row-end">
      ${isWalk ? `<button class="cv-skip">Skip</button>` : ''}
      <button class="cv-save" disabled>Save to library</button>
      <button class="cv-insert" disabled>${isWalk ? 'Insert &amp; next' : 'Insert into page'}</button>
    </div>
  `;
  document.body.appendChild(panel);

  panel.querySelector('.cv-question').value = ctx.question || '';
  panel.querySelector('.cv-subtext').value = ctx.subtext || '';
  panel.querySelector('.cv-constraints').value = ctx.constraints || '';
  panel.querySelector('.cv-x').onclick = closePanel;
  panel.querySelector('.cv-draft').onclick = onDraftClick;
  panel.querySelector('.cv-save').onclick = onSaveClick;
  panel.querySelector('.cv-insert').onclick = isWalk ? onInsertAndAdvance : onInsertClick;
  if (isWalk) {
    panel.querySelector('.cv-skip').onclick = advanceWalk;
  }
}

function setStatus(msg, isError) {
  if (!panel) return;
  const s = panel.querySelector('.cv-status');
  s.textContent = msg;
  s.className = 'cv-status' + (isError ? ' cv-error' : '');
}

// ---------- actions ----------
async function onDraftClick() {
  const question = panel.querySelector('.cv-question').value.trim();
  const subtext = panel.querySelector('.cv-subtext').value.trim();
  const constraints = panel.querySelector('.cv-constraints').value.trim();
  if (!question) { setStatus('No question text', true); return; }

  const draftBtn = panel.querySelector('.cv-draft');
  const answerEl = panel.querySelector('.cv-answer');
  draftBtn.disabled = true;
  setStatus('Drafting…');
  answerEl.value = '';

  try {
    const r = await fetch(`${SERVER}/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        question,
        subtext,
        constraints,
        pageContext: location.hostname,
      }),
    });
    if (!r.ok) throw new Error(`server ${r.status}`);
    const data = await r.json();
    answerEl.value = data.answer || '';
    const used = data.files_used ?? '?';
    const avail = data.files_available;
    const tokens = data.context_tokens;
    const summary = avail != null
      ? `Used ${used}/${avail} files${tokens ? ` · ~${tokens}t` : ''}`
      : `Used ${used} files`;
    setStatus(summary);
    panel.querySelector('.cv-save').disabled = !data.answer;
    panel.querySelector('.cv-insert').disabled = !data.answer;
  } catch (err) {
    setStatus(`Error: ${err.message}. Is the server running?`, true);
  } finally {
    draftBtn.disabled = false;
  }
}

async function onSaveClick() {
  const question = panel.querySelector('.cv-question').value.trim();
  const answer = panel.querySelector('.cv-answer').value.trim();
  if (!question || !answer) return;

  setStatus('Saving…');
  try {
    const r = await fetch(`${SERVER}/save-answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question, answer, source: location.href }),
    });
    if (!r.ok) throw new Error(`server ${r.status}`);
    const data = await r.json();
    setStatus(`Saved to ${data.path}`);
  } catch (err) {
    setStatus(`Save failed: ${err.message}`, true);
  }
}

/**
 * Try every reasonable mechanism to put `text` into `el`. Returns true if the
 * value was actually applied, false if every strategy failed (caller should
 * fall back to clipboard).
 *
 * Order:
 *   1. For <textarea>/<input>: native value setter + 'input'/'change' events
 *      (works for React, Vue, Angular controlled inputs).
 *   2. execCommand('insertText') — deprecated but still works in many editors.
 *   3. dispatchEvent(new InputEvent('beforeinput'/'input', { inputType: 'insertText', data })).
 *      Mimics real typing; what Google Forms actually listens for in some setups.
 */
function insertIntoElement(el, text) {
  if (!el || !document.body.contains(el)) return false;

  try { el.focus(); } catch {}

  // Strategy 1 — native setter (textarea / input only)
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    try {
      const proto = el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (el.value === text) return true;
    } catch (err) {
      console.warn('CareerVault: native-setter insert failed', err);
    }
  }

  // Strategy 2 — execCommand (works for contenteditable in many cases)
  try {
    const ok = document.execCommand('insertText', false, text);
    if (ok) {
      // For inputs we can verify; for contenteditable we trust execCommand's return.
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        if (el.value === text) return true;
      } else if (el.isContentEditable) {
        return true;
      }
    }
  } catch (err) {
    console.warn('CareerVault: execCommand insert failed', err);
  }

  // Strategy 3 — InputEvent (mimics real typing — what some frameworks listen for)
  try {
    const beforeInput = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: text,
    });
    el.dispatchEvent(beforeInput);
    if (!beforeInput.defaultPrevented) {
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto = el.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, text);
      } else if (el.isContentEditable) {
        el.textContent = text;
      }
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: text,
      }));
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        if (el.value === text) return true;
      } else if (el.isContentEditable) {
        return el.textContent === text || el.innerText === text;
      }
    }
  } catch (err) {
    console.warn('CareerVault: InputEvent insert failed', err);
  }

  return false;
}

async function onInsertClick() {
  const answer = panel.querySelector('.cv-answer').value;
  if (!answer) return;

  const ok = insertIntoElement(lastTarget, answer);
  if (ok) {
    setStatus('Inserted');
    return;
  }

  try {
    await navigator.clipboard.writeText(answer);
    setStatus('Copied to clipboard — click your field and Cmd+V');
  } catch (err) {
    setStatus('Insert failed — copy the draft manually', true);
  }
}

// ---------- walk-through orchestration ----------
async function startWalk() {
  walkQueue = collectAnswerableFields();
  walkIndex = 0;

  if (walkQueue.length === 0) {
    alert('CareerVault: no fillable fields found on this page.');
    return;
  }

  presentCurrentWalkField();
}

function presentCurrentWalkField() {
  if (walkIndex >= walkQueue.length) {
    closePanel();
    alert(`CareerVault: walked through ${walkQueue.length} field${walkQueue.length === 1 ? '' : 's'}.`);
    walkQueue = [];
    walkIndex = 0;
    return;
  }

  const el = walkQueue[walkIndex];
  lastTarget = el;

  // Bring the target into view so the user can see what's being filled
  try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}

  const ctx = findFieldContext(el);
  openPanel(ctx, { index: walkIndex, total: walkQueue.length });

  // If we got a question, auto-trigger a draft so the user can just review and click Insert
  if (ctx.question) {
    // Fire-and-forget; onDraftClick handles its own errors/status
    setTimeout(() => { onDraftClick(); }, 50);
  }
}

function advanceWalk() {
  walkIndex += 1;
  presentCurrentWalkField();
}

async function onInsertAndAdvance() {
  await onInsertClick();          // try insert; falls back to clipboard
  // Give the page a moment to reflect the change, then move on
  setTimeout(advanceWalk, 250);
}

// ---------- autofill-all orchestration ----------
// Floating progress toast (separate from the main panel — autofill doesn't open it)
let autofillToast = null;

function showAutofillToast(html) {
  if (!autofillToast) {
    autofillToast = document.createElement('div');
    autofillToast.id = 'cv-toast';
    document.body.appendChild(autofillToast);
  }
  autofillToast.innerHTML = html;
}

function hideAutofillToast(delay = 0) {
  setTimeout(() => {
    if (autofillToast) { autofillToast.remove(); autofillToast = null; }
  }, delay);
}

/** Draft an answer for a single field — used by both walk-through and autofill-all. */
async function draftForField(el) {
  const ctx = findFieldContext(el);
  if (!ctx.question) return { ok: false, reason: 'no-question', ctx };

  try {
    const r = await fetch(`${SERVER}/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        question: ctx.question,
        subtext: ctx.subtext,
        constraints: ctx.constraints,
        pageContext: location.hostname,
      }),
    });
    if (!r.ok) return { ok: false, reason: `server-${r.status}`, ctx };
    const data = await r.json();
    if (!data.answer) return { ok: false, reason: 'empty', ctx };
    return { ok: true, answer: data.answer, ctx };
  } catch (err) {
    return { ok: false, reason: err.message, ctx };
  }
}

/**
 * Autofill every detected field on the page.
 * Fires drafts in parallel with bounded concurrency (so we don't slam the server),
 * inserts each as it returns, shows a live progress toast, ends with a summary.
 */
async function startAutofillAll() {
  closePanel();
  const fields = collectAnswerableFields();
  if (fields.length === 0) {
    alert('CareerVault: no fillable fields found on this page.');
    return;
  }

  // Confirm with the user — autofill-all writes unreviewed drafts, so it should be deliberate.
  const proceed = confirm(
    `CareerVault will draft and insert answers for ${fields.length} field${fields.length === 1 ? '' : 's'}.\n\n` +
    `Drafts are NOT reviewed first. Continue?`
  );
  if (!proceed) return;

  let completed = 0;
  let inserted = 0;
  let failed = 0;
  let skipped = 0;
  let cliped = 0;
  let lastClipText = null;

  showAutofillToast(`<strong>CareerVault</strong> · drafting 0 / ${fields.length}`);

  // Sequential, one field at a time. Parallel bursts blow past tier-1
  // rate limits since each request includes the full vault. This is slower
  // but reliable, and lets the user watch each field fill in as a bonus.
  for (let i = 0; i < fields.length; i++) {
    const el = fields[i];

    // Scroll to the field so the user can see it get filled
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}

    const result = await draftForField(el);
    completed++;

    if (!result.ok) {
      if (result.reason === 'no-question') skipped++;
      else failed++;
    } else {
      const ok = insertIntoElement(el, result.answer);
      if (ok) {
        inserted++;
      } else {
        cliped++;
        lastClipText = result.answer;
      }
    }

    showAutofillToast(
      `<strong>CareerVault</strong> · ${completed} / ${fields.length}` +
      ` &nbsp;<span class="cv-toast-ok">${inserted} inserted</span>` +
      (cliped ? ` &nbsp;<span class="cv-toast-warn">${cliped} need paste</span>` : '') +
      (skipped ? ` &nbsp;<span class="cv-toast-muted">${skipped} skipped</span>` : '') +
      (failed ? ` &nbsp;<span class="cv-toast-err">${failed} failed</span>` : '')
    );
  }

  // If at least one field needed clipboard fallback, copy the last one so user has something
  if (cliped > 0 && lastClipText) {
    try { await navigator.clipboard.writeText(lastClipText); } catch {}
  }

  const summary =
    `Done. ${inserted} inserted, ${cliped} couldn't insert (last one on clipboard), ` +
    `${skipped} skipped, ${failed} failed.`;
  showAutofillToast(`<strong>CareerVault</strong> · ${summary}`);
  hideAutofillToast(6000);
}

// ---------- message bus ----------
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'CV_DRAFT_REQUEST') {
    const ctx = findFieldContext(lastTarget);
    openPanel(ctx);
  } else if (msg?.type === 'CV_WALK_REQUEST') {
    startWalk();
  } else if (msg?.type === 'CV_AUTOFILL_REQUEST') {
    startAutofillAll();
  }
});
