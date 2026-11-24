// Stand-in for `ssh` used ONLY by the local two-server harness (scripts/twonode.ts): forwards the receiver
// request (host + command + stdin) to the harness, which emulates deploy/receiver.sh against local servers.
const args = process.argv.slice(2);
const target = args.find((a) => a.startsWith('tpdeploy@'));
const cmd = args[args.indexOf(target) + 1] ?? '';
const chunks = [];
if (!process.stdin.isTTY) for await (const c of process.stdin) chunks.push(c);
const r = await fetch(`http://127.0.0.1:${process.env.TRADEPRO_TWONODE_CTL || 8899}/ssh?host=${encodeURIComponent(target.slice(9))}&cmd=${encodeURIComponent(cmd)}`, { method: 'POST', body: Buffer.concat(chunks) }).catch((e) => ({ status: 255, text: async () => `ssh: connect failed: ${e.message}` }));
const text = await r.text();
if (r.status === 200) { process.stdout.write(text + '\n'); process.exit(0); }
process.stderr.write(text + '\n'); process.exit(r.status === 255 ? 255 : 1);
