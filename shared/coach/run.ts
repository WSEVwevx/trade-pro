/**
 * The coach loop: ask a model, validate, retry once with the problems listed, and fall back to the
 * template coach if the model still cites numbers that aren't in your data (or is unavailable).
 */
import { parseOutput, type CoachInput, type CoachOutput } from './schema';
import { systemPrompt, userPrompt } from './prompt';
import { templateCoach } from './template';
import { validate, type Problem } from './validate';

/** A language model: (system, user) → raw reply text. */
export type Llm = (system: string, user: string) => Promise<string>;

export interface CoachResult {
  output: CoachOutput;
  /** 'template', or the model's name. */
  engine: string;
  /** True when a model was tried but its answers were rejected and the template answered instead. */
  fellBack: boolean;
  attempts: number;
  /** Validation problems of rejected model answers (for transparency in the UI). */
  rejected: Problem[][];
  error?: string;
}

export async function runCoach(input: CoachInput, llm: { name: string; call: Llm } | null, maxAttempts = 2): Promise<CoachResult> {
  const rejected: Problem[][] = [];
  let error: string | undefined;
  if (llm) {
    let problems: Problem[] | undefined;
    for (let a = 1; a <= maxAttempts; a++) {
      let raw: string;
      try { raw = await llm.call(systemPrompt(), userPrompt(input, problems)); }
      catch (e) { error = (e as Error).message; break; }
      const parsed = parseOutput(raw);
      if (!parsed) { problems = [{ section: '', item: -1, issue: 'The reply was not valid JSON in the required shape.' }]; rejected.push(problems); continue; }
      const v = validate(parsed, input);
      if (v.ok) return { output: v.output, engine: llm.name, fellBack: false, attempts: a, rejected };
      problems = v.problems; rejected.push(problems);
    }
  }
  const t = validate(templateCoach(input), input);
  // The template is built to pass; if it ever doesn't, drop the offending items rather than show them.
  const output = t.ok ? t.output : { ...t.output, sections: t.output.sections.map((s) => ({ ...s, items: s.items.filter((_, i) => !t.problems.some((p) => p.section === s.title && p.item === i)) })).filter((s) => s.items.length) };
  return { output, engine: 'template', fellBack: !!llm, attempts: rejected.length, rejected, error };
}
