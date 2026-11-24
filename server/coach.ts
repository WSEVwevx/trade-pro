/**
 * The optional local model for letters (rule 9: AI is local Ollama or rules only). It is reached only on this
 * computer's loopback address, never a host taken from a request, and it may only reword: the rewording is
 * checked against the letter's own numbers and thrown away if it changes any (DECISIONS 180).
 */
import { unfaithful } from '../shared/coach/letter';

const HOST = 'http://127.0.0.1:11434';
const PROMPT = (text: string) => `Rewrite this trading-journal letter in plainer, calmer English for the person who wrote the journal. Keep every number exactly as written, add no numbers, give no advice, make no predictions, and do not praise. Reply with the letter only.\n\n${text}`;

async function call<T>(path: string, init: RequestInit | undefined, ms: number): Promise<T | null> {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(HOST + path, { ...init, signal: ac.signal }); return r.ok ? ((await r.json()) as T) : null; } catch { return null; } finally { clearTimeout(timer); }
}

/** The model to use: TRADEPRO_OLLAMA_MODEL if it is installed, else the first installed one; null without Ollama. */
export async function localModel(): Promise<string | null> {
  const r = await call<{ models?: { name: string }[] }>('/api/tags', undefined, 1500);
  const names = (r?.models ?? []).map((m) => m.name);
  if (!names.length) return null;
  const want = process.env.TRADEPRO_OLLAMA_MODEL;
  return want && names.includes(want) ? want : names[0];
}

export async function rephrase(text: string): Promise<{ ok: true; text: string; model: string } | { ok: false; reason: string }> {
  if (!text.trim() || text.length > 8000) return { ok: false, reason: 'Nothing to reword.' };
  const model = await localModel();
  if (!model) return { ok: false, reason: 'No local model is running on this computer (Ollama at 127.0.0.1:11434). The rules version stands.' };
  const r = await call<{ response?: string }>('/api/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, prompt: PROMPT(text), stream: false, options: { temperature: 0 } }) }, 90_000);
  const out = (r?.response ?? '').trim();
  const why = unfaithful(out, text);
  return why ? { ok: false, reason: `The local model's wording was not used: it ${why}. The rules version stands.` } : { ok: true, text: out, model };
}
