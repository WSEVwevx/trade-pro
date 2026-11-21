/**
 * Set or reset the Trade Pro password from the server's shell:  npm run set-password
 * Typing is hidden. Piped input works too (first line). Restart the gateway afterwards.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Auth } from '../server/auth';
import { PUBLIC_MIN_PASSWORD } from '../shared/exposure';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.TRADEPRO_DATA ? path.resolve(process.env.TRADEPRO_DATA) : path.join(ROOT, 'data');

function ask(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const input = process.stdin;
    process.stdout.write(prompt);
    let buf = '';
    const tty = input.isTTY === true;
    if (tty) input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    const done = (v: string) => { if (tty) input.setRawMode(false); input.pause(); input.removeListener('data', on); process.stdout.write('\n'); resolve(v); };
    const on = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }        // Ctrl+C
        if (ch === '\r' || ch === '\n') return done(buf);
        if (ch === '\u007f' || ch === '\b') { buf = buf.slice(0, -1); continue; }      // Backspace
        buf += ch;
      }
    };
    input.on('data', on);
    input.on('end', () => done(buf));
  });
}

const auth = new Auth(DATA, { minLength: PUBLIC_MIN_PASSWORD });
console.log(`Trade Pro password (data folder: ${DATA})`);
console.log(`${auth.required ? 'A password is already set; this replaces it.' : 'No password is set yet.'} Use at least ${PUBLIC_MIN_PASSWORD} characters.`);
const a = await ask('New password: ');
if (a.length < PUBLIC_MIN_PASSWORD) { console.error(`Too short — use at least ${PUBLIC_MIN_PASSWORD} characters.`); process.exit(1); }
const b = process.stdin.isTTY ? await ask('Repeat it:    ') : a;
if (a !== b) { console.error('The two entries differ — nothing changed.'); process.exit(1); }
const r = auth.reset(a);
if (!r.ok) { console.error(r.reason); process.exit(1); }
console.log('Saved (only a salted scrypt hash is stored). Restart Trade Pro to apply:  sudo systemctl restart tradepro');
process.exit(0);
