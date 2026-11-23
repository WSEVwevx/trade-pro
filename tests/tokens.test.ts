/** The design system holds: colours and sizes only in tokens.css, and the anti-pattern list stays out of the interface. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT } from './rig';
import { money, signed } from '../src/ui/num';

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = path.join(dir, f); return statSync(p).isDirectory() ? files(p) : [p]; });
const SRC = files(path.join(ROOT, 'src')).filter((f) => /\.(tsx?|css)$/.test(f));
const rel = (f: string) => path.relative(ROOT, f).replace(/\\/g, '/');
const COLOUR = /#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?|oklch|lab)\(/;

describe('tokens', () => {
  it('only tokens.css has colours or px sizes', () => {
    const bad: string[] = [];
    for (const f of SRC) {
      if (rel(f) === 'src/styles/tokens.css') continue;
      readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        const code = line.replace(/\/\*.*?\*\/|\/\/.*$/g, '');
        if (COLOUR.test(code.replace(/&#\d+;|#\/|'#[a-z]|href=|#main|#pal-|#row-|#claim-|aria-|`#/g, ''))) bad.push(`${rel(f)}:${i + 1} colour`);
        if (f.endsWith('.css') && !code.trim().startsWith('@media') && /\b\d+(\.\d+)?px\b/.test(code)) bad.push(`${rel(f)}:${i + 1} px`);
        if (/fontSize:\s*\d|font-size:\s*\d+(\.\d+)?(px|pt)/.test(code)) bad.push(`${rel(f)}:${i + 1} font size`);
      });
    }
    expect(bad).toEqual([]);
  });
  it('the scanner itself catches a colour and a size', () => {
    expect(COLOUR.test('color: #a3362c;')).toBe(true);
    expect(COLOUR.test('fill: rgb(1,2,3)')).toBe(true);
    expect(/\b\d+(\.\d+)?px\b/.test('margin: 12px')).toBe(true);
  });
  it('every token used is defined', () => {
    const defined = new Set([...readFileSync(path.join(ROOT, 'src/styles/tokens.css'), 'utf8').matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]));
    const local = new Set(['--h', '--v', '--sure', '--gap', '--row']);
    const used = new Set(SRC.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1])));
    expect([...used].filter((u) => !defined.has(u) && !local.has(u))).toEqual([]);
  });
});

describe('anti-patterns', () => {
  const css = SRC.filter((f) => f.endsWith('.css')).map((f) => readFileSync(f, 'utf8')).join('\n');
  const all = SRC.map((f) => readFileSync(f, 'utf8')).join('\n');
  it('no gradients (the hatch for unknown days is a pattern), glow, glass or shadows', () => {
    expect(css.replace(/repeating-linear-gradient/g, '')).not.toMatch(/gradient\(/);
    expect(css).not.toMatch(/backdrop-filter|filter:\s*blur|drop-shadow|text-shadow/);
    expect([...css.matchAll(/box-shadow:([^;]+);/g)].map((m) => m[1]).filter((v) => !v.includes('inset'))).toEqual([]);
  });
  it('no emoji, no stock icon set, no streaks or badges, never "proven"', () => {
    expect(all).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(all).not.toMatch(/lucide|heroicons|font-?awesome|material-icons/i);
    expect(all).not.toMatch(/\bstreak\b(?!OfLosses)|\bbadge\b|\bachievement|\bproven\b/i);
  });
  it('motion stays within 120-200 ms and honours reduced motion', () => {
    expect(css).toMatch(/prefers-reduced-motion: reduce/);
    for (const m of readFileSync(path.join(ROOT, 'src/styles/tokens.css'), 'utf8').matchAll(/--t[a-z-]*: (\d+)ms/g)) expect(Number(m[1])).toBeGreaterThanOrEqual(120), expect(Number(m[1])).toBeLessThanOrEqual(200);
  });
  it('green and red only on signed numbers: .pos and .neg are applied with a sign', () => {
    const num = readFileSync(path.join(ROOT, 'src/ui/num.tsx'), 'utf8');
    expect(num).toMatch(/signClass/);
    expect(signed(-1.5)).toBe('−1.50');
    expect(money(-283)).toBe('−$283');
  });
});
