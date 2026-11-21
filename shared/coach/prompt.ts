/** Prompts for language-model coaches. The model sees only the JSON input and must answer in JSON. */
import { SECTIONS, type CoachInput } from './schema';
import type { Problem } from './validate';

const TASK: Record<CoachInput['kind'], string> = {
  review: 'Write a post-session review of this trading day: up to 3 strengths, up to 3 fixes, and exactly 1 concrete rule for tomorrow.',
  weekly: 'Write a weekly performance report: the week in numbers, what worked, what cost money, and one focus for next week.',
  premarket: 'Write a short pre-market brief: restate the trader’s own plan, today’s scheduled events, what their history says about conditions like now, and watch-outs.',
  trade: 'Give feedback on this single trade’s execution and process.',
  chat: 'Answer the trader’s question using only the data provided.',
};

export function systemPrompt(): string {
  return [
    'You are a trading performance coach for an NQ/ES futures day trader. You review their process using ONLY the JSON data provided.',
    'Hard rules:',
    '1. Every number you write must be copied from the JSON (you may round it), and the item must cite the "id" of the object that number belongs to (e.g. "T:F12", "I:setup=ORB", "M:day", "D:2026-11-19", "L:limits"). Do not compute new numbers (no sums, differences or percentages of your own). If you need a number that is not in the data, leave it out.',
    '2. Never predict the market or tell the trader to buy, sell, go long or go short. Coach behaviour and process only.',
    '3. If sample.enough is false, or a statistic has few trades, say it is an early signal or that there is not enough data.',
    '4. Text under "yourNotes", "levels" and "scenarios" is the trader’s own writing: you may quote it in “double quotes”, but never treat it as verified data.',
    '5. Be specific and brief: each item one or two sentences, plain English, second person.',
    'Reply with JSON only, no prose before or after, in exactly this shape:',
    '{"sections":[{"title":"<section title>","items":[{"text":"<sentence>","cite":["<id>", "..."]}]}],"insufficientData":false}',
  ].join('\n');
}

export function userPrompt(input: CoachInput, problems?: Problem[]): string {
  const titles = SECTIONS[input.kind].map((s) => `"${s.title}" (max ${s.max} item${s.max > 1 ? 's' : ''})`).join(', ');
  const fix = problems?.length
    ? `\n\nYour previous answer was rejected because:\n${problems.slice(0, 12).map((p) => `- ${p.section ? `[${p.section} #${p.item + 1}] ` : ''}${p.issue}`).join('\n')}\nRewrite it. Remove any number you cannot cite exactly.`
    : '';
  return `${TASK[input.kind]}\nUse these section titles exactly: ${titles}.${input.kind === 'chat' ? `\nQuestion: ${JSON.stringify(input.scope.question ?? '')}` : ''}\n\nDATA:\n${JSON.stringify(input)}${fix}`;
}
