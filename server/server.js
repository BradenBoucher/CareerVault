// server/server.js
import express from 'express';
import cors from 'cors';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import 'dotenv/config';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import mammoth from 'mammoth';

const VAULT_DIR = path.join(os.homedir(), 'CareerVault');
const PORT = 7878;
const MODEL = 'claude-sonnet-4-6';

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// ---- Extraction cache ----
// Keyed by absolute path. Value: { mtimeMs, content }.
// Re-extracts only when the file's mtime changes, so PDFs aren't re-parsed every request.
const extractCache = new Map();

// Supported extensions → extractor function
const EXTRACTORS = {
  md:       readText,
  markdown: readText,
  txt:      readText,
  text:     readText,
  pdf:      readPdf,
  docx:     readDocx,
  rtf:      readRtf,
  html:     readHtml,
  htm:      readHtml,
};

async function readText(filePath) {
  return await fs.readFile(filePath, 'utf8');
}

async function readPdf(filePath) {
  const data = new Uint8Array(await fs.readFile(filePath));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
  let out = '';
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    out += content.items.map(it => it.str).join(' ') + '\n\n';
  }
  return out.trim();
}

async function readDocx(filePath) {
  const { value } = await mammoth.extractRawText({ path: filePath });
  return value;
}

async function readRtf(filePath) {
  // Cheap RTF text-extraction: strip control words, groups, and escapes.
  // Good enough for plain-text content; loses formatting (which we don't need).
  const raw = await fs.readFile(filePath, 'utf8');
  return raw
    .replace(/\\par[d]?/g, '\n')              // paragraph breaks
    .replace(/\\'[0-9a-fA-F]{2}/g, '')         // hex-escaped chars
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')        // control words
    .replace(/[{}]/g, '')                      // group braces
    .replace(/\\\*/g, '')                      // optional-destination markers
    .replace(/\\\\/g, '\\')                    // unescape backslashes
    .replace(/\s+\n/g, '\n')
    .trim();
}

async function readHtml(filePath) {
  // Strip tags + decode common entities. Not a parser, but fine for vault use.
  const raw = await fs.readFile(filePath, 'utf8');
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extract text from a file using the right extractor, with mtime-based caching.
 * Returns '' on failure (and logs) so one bad file doesn't break the whole vault.
 */
async function extractText(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const extractor = EXTRACTORS[ext];
  if (!extractor) return '';

  try {
    const stat = await fs.stat(filePath);
    const cached = extractCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.content;

    const content = await extractor(filePath);
    extractCache.set(filePath, { mtimeMs: stat.mtimeMs, content });
    return content;
  } catch (err) {
    console.error(`extract failed for ${filePath}:`, err.message);
    return '';
  }
}

// Recursively read every supported file in ~/CareerVault
async function loadVault() {
  const out = [];
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(full); continue; }
      const ext = path.extname(e.name).slice(1).toLowerCase();
      if (!EXTRACTORS[ext]) continue;
      const content = await extractText(full);
      if (!content) continue;
      const stat = await fs.stat(full).catch(() => null);
      const rel = path.relative(VAULT_DIR, full);
      out.push({
        path: rel,
        content,
        mtimeMs: stat?.mtimeMs ?? 0,
        // "core/" prefix = always-include regardless of relevance
        isCore: rel.startsWith('core/') || rel.startsWith('core\\'),
      });
    }
  }
  await walk(VAULT_DIR);
  return out;
}

// ---- Token estimation + truncation ----
// Rough approximation: ~4 chars per token for English-ish text. Good enough
// for budgeting; the actual tokenizer counts will differ a few percent.
const CHARS_PER_TOKEN = 4;

const PER_FILE_TOKEN_CAP = 2000;          // Truncate any single file to this
const TOTAL_TOKEN_BUDGET = 15000;          // Total vault context per request
const RECENT_FILES_TO_INCLUDE = 3;         // Top N most-recently-modified files always included

function estimateTokens(text) {
  return Math.ceil((text?.length ?? 0) / CHARS_PER_TOKEN);
}

function truncateToTokens(text, maxTokens) {
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars).trimEnd()
    + `\n\n[… truncated, ${text.length - maxChars} more characters in original file]`;
}

// ---- Relevance scoring ----
// Simple keyword overlap: count distinct query terms that appear in the file.
// Lowercased, stopword-filtered. Crude but predictable, and works well for a
// small personal vault where vocab overlap is usually a clean signal.
const STOPWORDS = new Set([
  'a','an','and','are','as','at','be','but','by','for','from','have','i','in',
  'is','it','its','of','on','or','that','the','this','to','was','were','will',
  'with','you','your','what','when','where','who','how','why','about','do',
  'did','does','can','could','should','would','my','me','our','we','they',
  'them','their','his','her','him','she','he',
]);

function tokensFromText(text) {
  return (text.toLowerCase().match(/[a-z0-9]{3,}/g) || [])
    .filter(t => !STOPWORDS.has(t));
}

function scoreFile(file, queryTerms) {
  if (!queryTerms.length) return 0;
  const haystack = file.content.toLowerCase();
  let score = 0;
  for (const term of queryTerms) {
    if (haystack.includes(term)) score += 1;
  }
  return score;
}

/**
 * Pick a relevance-filtered subset of vault files that fits the token budget.
 * Always-on tiers:
 *   1. Files under core/  (the user's canonical context — bio, master resume, etc.)
 *   2. The N most recently-modified files (current state usually matters most)
 * Then keyword-scored remainder fills the rest of the budget.
 * Returns { files, totalTokens, debug } for transparency.
 */
function selectFilesForQuery(allFiles, query) {
  const queryTerms = [...new Set(tokensFromText(query))];

  // Pre-truncate each file's content to the per-file cap so budgeting is realistic
  const prepped = allFiles.map(f => ({
    ...f,
    content: truncateToTokens(f.content, PER_FILE_TOKEN_CAP),
  }));
  prepped.forEach(f => { f.tokens = estimateTokens(f.content); });

  const chosen = [];
  const chosenPaths = new Set();
  let budget = TOTAL_TOKEN_BUDGET;

  function take(file, reason) {
    if (chosenPaths.has(file.path)) return;
    if (file.tokens > budget) return;       // Doesn't fit — skip rather than break the cap
    chosen.push({ ...file, _reason: reason });
    chosenPaths.add(file.path);
    budget -= file.tokens;
  }

  // Tier 1: always-include core/ files
  for (const f of prepped.filter(x => x.isCore)) take(f, 'core');

  // Tier 2: N most-recent files
  const byRecent = [...prepped]
    .filter(f => !chosenPaths.has(f.path))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, RECENT_FILES_TO_INCLUDE);
  for (const f of byRecent) take(f, 'recent');

  // Tier 3: keyword-scored remainder, highest scores first
  const remaining = prepped
    .filter(f => !chosenPaths.has(f.path))
    .map(f => ({ ...f, _score: scoreFile(f, queryTerms) }))
    .filter(f => f._score > 0)
    .sort((a, b) => b._score - a._score);
  for (const f of remaining) take(f, `score=${f._score}`);

  const totalTokens = TOTAL_TOKEN_BUDGET - budget;
  return {
    files: chosen,
    totalTokens,
    debug: chosen.map(f => `${f.path} (${f._reason}, ~${f.tokens}t)`),
  };
}

function buildSystemPrompt(files) {
  const fileBlocks = files.map(f =>
    `<file path="${f.path}">\n${f.content}\n</file>`
  ).join('\n\n');

  return `You help the user draft answers to job and grad-school application questions.

The user's personal context library is below. It's a relevance-filtered subset of their full library, so it may not contain everything. Use this material to draft answers in their voice.

Rules:
- Write in the user's own voice. Match the sentence length, register, and phrasing patterns of their past answers and writing samples. Do not write in generic "AI assistant" prose.
- Ground every concrete claim (numbers, project names, accomplishments) in the library. Do not invent facts. If the library does not contain the information needed, say so briefly at the top and draft the best version you can with what's there.
- Some files may be marked "[… truncated, N more characters in original file]". If the answer plausibly needs the middle/end of a truncated file, say so briefly — the user can re-ask with a more specific question to surface different files.
- If a past answer to a similar question exists, reuse and adapt its structure rather than starting from scratch.
- The user's message may include an "Additional context" block with example answers, help text, or descriptions from the form. Use these signals to calibrate length, tone, structure, and what kind of details the asker is looking for — but never copy phrasing from an example answer. The example is about a different person; your answer is about the user.
- If a "Constraints" block is present (e.g. character or word limits), treat them as hard limits. Stay under the cap with room to spare.
- Match the length of the answer to the question. A 200-character box gets a tight paragraph; an open essay prompt gets paragraphs.
- Output the draft answer only. No preamble, no "Here's a draft:", no closing commentary.

<library>
${fileBlocks}
</library>`;
}

app.get('/health', async (_req, res) => {
  const files = await loadVault();
  res.json({ ok: true, vault: VAULT_DIR, files: files.length });
});

/**
 * Call the Anthropic Messages API with retry-on-429 + exponential backoff.
 * Honors the retry-after header when present (Anthropic sends it in seconds).
 * Bounded retries — gives up after `maxAttempts` so the caller doesn't hang forever.
 */
async function callAnthropicWithRetry(body, maxAttempts = 6) {
  let lastResponse = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });

    // Success or non-retryable error — return immediately
    if (r.ok || r.status !== 429) return r;

    lastResponse = r;

    // 429: respect retry-after if present, otherwise exponential backoff (capped)
    const retryAfter = parseFloat(r.headers.get('retry-after') || '');
    const waitSec = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter
      : Math.min(2 ** attempt, 30);
    // If Anthropic asks for an unreasonable wait, give up rather than hang.
    // The caller surfaces this as a 429 error to the user, who can decide
    // (tier up, slim vault, etc.).
    if (waitSec > 30) {
      console.log(`Anthropic 429 — retry-after is ${waitSec}s, giving up.`);
      return r;
    }
    console.log(`Anthropic 429 — waiting ${waitSec}s before retry (attempt ${attempt + 1}/${maxAttempts})`);
    await new Promise(res => setTimeout(res, waitSec * 1000));
  }
  return lastResponse;  // Out of attempts — return the last 429 so caller surfaces it
}

app.post('/draft', async (req, res) => {
  const { question, subtext, constraints, pageContext } = req.body ?? {};
  if (!question || typeof question !== 'string') {
    return res.status(400).json({ error: 'question (string) required' });
  }

  try {
    const allFiles = await loadVault();

    // Score & select files based on the question + subtext so we send a
    // small, relevant context window instead of the whole vault.
    const queryForRanking = [question, subtext || ''].join(' ');
    const selection = selectFilesForQuery(allFiles, queryForRanking);
    console.log(
      `[draft] q="${question.slice(0, 60)}..." ` +
      `selected ${selection.files.length}/${allFiles.length} files, ~${selection.totalTokens} tokens`
    );

    const system = buildSystemPrompt(selection.files);

    // Build a structured user message so Claude can see each piece distinctly.
    const parts = [`Question:\n${question}`];
    if (subtext && subtext.trim()) {
      parts.push(`Additional context from the form (examples, descriptions, help text — use these to calibrate length, tone, and structure, but do not copy them):\n${subtext.trim()}`);
    }
    if (constraints && constraints.trim()) {
      parts.push(`Constraints (treat as hard limits):\n${constraints.trim()}`);
    }
    if (pageContext) {
      parts.push(`Page: ${pageContext}`);
    }
    const userMsg = parts.join('\n\n');

    // Call Anthropic with retry on 429 (rate limit). Honors retry-after header.
    const r = await callAnthropicWithRetry({
      model: MODEL,
      max_tokens: 2000,
      system,
      messages: [{ role: 'user', content: userMsg }],
    });

    if (!r.ok) {
      const text = await r.text();
      console.error('Anthropic error:', r.status, text);
      return res.status(502).json({ error: 'anthropic_error', detail: text });
    }

    const data = await r.json();
    const answer = data.content?.map(b => b.text ?? '').join('').trim();
    res.json({
      answer,
      files_used: selection.files.length,
      files_available: allFiles.length,
      files_included: selection.files.map(f => f.path),
      context_tokens: selection.totalTokens,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'server_error', detail: String(err) });
  }
});

app.post('/save-answer', async (req, res) => {
  const { question, answer, source } = req.body ?? {};
  if (!question || !answer) {
    return res.status(400).json({ error: 'question and answer required' });
  }
  try {
    const answersDir = path.join(VAULT_DIR, 'answers');
    await fs.mkdir(answersDir, { recursive: true });

    // Build a safe-ish filename from the first few words of the question
    const slug = question
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .split(/\s+/)
      .slice(0, 8)
      .join('-')
      .slice(0, 80) || 'answer';

    const stamp = new Date().toISOString().slice(0, 10);  // YYYY-MM-DD
    const filename = `${stamp}-${slug}.md`;
    const fullPath = path.join(answersDir, filename);

    const body = `---
date: ${new Date().toISOString()}
source: ${source || 'unknown'}
type: answer
---

# Question

${question}

# Answer

${answer}
`;
    await fs.writeFile(fullPath, body, 'utf8');
    res.json({ ok: true, path: path.relative(VAULT_DIR, fullPath) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'save_failed', detail: String(err) });
  }
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`CareerVault server on http://127.0.0.1:${PORT}`);
  console.log(`Vault: ${VAULT_DIR}`);
});
