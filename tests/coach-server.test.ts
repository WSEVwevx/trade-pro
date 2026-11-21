import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CoachService, isLocalUrl } from '../server/coach';
import { DEFAULT_RISK } from '../shared/risk';
import { emptyJournal } from '../shared/journal/schema';
import type { JournalStore } from '../server/journal';

const KEY = 'sk-ant-test-' + 'x'.repeat(40); // a made-up, well-formed test value — never a real key
function rig(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'coach-'));
  const journal = { trades: () => [], doc: emptyJournal(), conditionsNow: () => null } as unknown as JournalStore;
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = (async (url: string, init?: RequestInit) => { calls.push({ url, init }); return fetchImpl(url, init); }) as typeof fetch;
  return { svc: new CoachService(dir, { journal, rs: () => DEFAULT_RISK, events: () => [] }, f), dir, calls };
}
const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
const down = async () => { throw Object.assign(new Error('fetch failed'), { cause: 'ECONNREFUSED' }); };

describe('coach service', () => {
  it('without Ollama, reports setup help and answers with the template', async () => {
    const { svc } = rig(down);
    const st = await svc.status();
    expect(st).toMatchObject({ active: 'template', ollama: { available: false, error: 'Ollama is not running on this machine.' } });
    const r = await svc.run('chat', { question: 'how am I doing?' });
    expect(r.result).toMatchObject({ engine: 'template', fellBack: false });
    expect(r.result.output.sections[0].items.map((i) => i.text).join(' ')).toMatch(/Not enough data/);
  });
  it('auto-detects Ollama and prefers a small instruction model', async () => {
    const { svc } = rig(async (url) => (url.endsWith('/api/tags') ? ok({ models: [{ name: 'nomic-embed-text:latest' }, { name: 'llama3.2:3b' }, { name: 'qwen2.5:7b' }] }) : down()));
    const st = await svc.status();
    expect(st.ollama).toMatchObject({ available: true, model: 'qwen2.5:7b' });
    expect(st.active).toBe('ollama:qwen2.5:7b');
  });
  it('runs through Ollama, validates, and falls back when the model fabricates', async () => {
    let chats = 0;
    const { svc, calls } = rig(async (url) => {
      if (url.endsWith('/api/tags')) return ok({ models: [{ name: 'llama3.2:3b' }] });
      chats++;
      return ok({ message: { content: JSON.stringify({ sections: [{ title: 'Answer', items: [{ text: 'You have made $12,345 this month.', cite: ['M:all'] }] }] }) } });
    });
    const r = await svc.run('chat', { question: 'how much did I make?' });
    expect(chats).toBe(2); // first try + one retry
    expect(r.result).toMatchObject({ engine: 'template', fellBack: true });
    const body = JSON.parse(String(calls.find((c) => c.url.endsWith('/api/chat'))!.init!.body));
    expect(body).toMatchObject({ model: 'llama3.2:3b', stream: false, format: 'json' });
    expect(body.messages[1].content).toContain('"kind":"chat"'); // the JSON summary, not the browser's text, is the data
    // Same data → cached answer, no new model calls.
    await svc.run('chat', { question: 'how much did I make?' });
    expect(chats).toBe(2);
  });
  it('keeps the Claude key on the gateway and off by default', async () => {
    const { svc, dir, calls } = rig(async (url) => (url.includes('anthropic') ? ok({ content: [{ type: 'text', text: '{"sections":[{"title":"Answer","items":[{"text":"Keep journaling.","cite":[]}]}]}' }] }) : down()));
    expect((await svc.status()).claude).toEqual({ enabled: false, hasKey: false, model: 'claude-haiku-5-5' });
    expect(await svc.configure({ claudeEnabled: true })).toMatch(/API key/);
    expect(await svc.configure({ claudeKey: 'hunter2' })).toMatch(/doesn’t look like/);
    expect(await svc.configure({ claudeKey: KEY, claudeEnabled: true })).toBeNull();
    const st = await svc.status();
    expect(JSON.stringify(st)).not.toContain(KEY); // never returned to the browser
    expect(st).toMatchObject({ active: 'claude:claude-haiku-5-5', claude: { enabled: true, hasKey: true } });
    const r = await svc.run('chat', { question: 'tips?' });
    expect(r.result.engine).toBe('claude:claude-haiku-5-5');
    const call = calls.find((c) => c.url === 'https://api.anthropic.com/v1/messages')!;
    expect((call.init!.headers as Record<string, string>)['x-api-key']).toBe(KEY);
    expect(JSON.parse(readFileSync(path.join(dir, 'coach.json'), 'utf8')).claudeKey).toBe(KEY);
    expect(await svc.configure({ claudeKey: null })).toMatch(/API key/); // can't remove the key while it's on
    expect(await svc.configure({ claudeEnabled: false, claudeKey: null })).toBeNull();
    expect((await svc.status()).claude.hasKey).toBe(false);
  });
  it('only talks to Ollama on this machine', async () => {
    expect(isLocalUrl('http://127.0.0.1:11434')).toBe(true);
    expect(isLocalUrl('http://localhost:11434')).toBe(true);
    expect(isLocalUrl('http://192.168.1.5:11434')).toBe(false);
    expect(isLocalUrl('https://evil.example')).toBe(false);
    const { svc } = rig(down);
    expect(await svc.configure({ ollamaUrl: 'http://10.0.0.2:11434' })).toMatch(/this machine/);
  });
  it('the template provider never calls a model', async () => {
    const { svc, calls } = rig(async () => ok({ models: [{ name: 'qwen2.5:7b' }] }));
    await svc.configure({ provider: 'template' });
    const r = await svc.run('weekly', { date: '2026-11-19' });
    expect(r.result.engine).toBe('template');
    expect(calls.some((c) => c.url.endsWith('/api/chat'))).toBe(false);
  });
});
