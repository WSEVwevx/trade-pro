import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

/** A small stand-in for Tradovate's REST + WebSocket API, recording what the client sends. */
export class MockTradovate {
  server!: Server;
  wss!: WebSocketServer;
  base = '';
  calls: { path: string; body: Record<string, unknown> | null; auth: string | undefined }[] = [];
  loginReplies: Record<string, unknown>[] = [];
  snapshot: Record<string, unknown> = {};
  orderReply: Record<string, unknown> = { orderId: 5001 };
  sockets: WebSocket[] = [];
  refuseSync = false;

  async start(port = 0) {
    this.server = createServer(async (req: IncomingMessage, res) => {
      let raw = ''; for await (const c of req) raw += c;
      const path = (req.url ?? '').replace(/^\/v1/, '');
      const body = raw ? JSON.parse(raw) : null;
      this.calls.push({ path, body, auth: req.headers.authorization });
      const send = (code: number, d: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
      if (path === '/auth/accesstokenrequest') return send(200, this.loginReplies.shift() ?? { accessToken: 'tok-1', mdAccessToken: 'md-1', expirationTime: new Date(Date.now() + 80 * 60_000).toISOString(), userId: 42, name: 'trader' });
      if (req.headers.authorization !== 'Bearer tok-1') return send(401, { errorText: 'Access is denied' });
      if (path.startsWith('/contract/find')) { const name = new URL('http://x' + path).searchParams.get('name')!; const ok = /^(NQ|ES|MNQ|MES)[HMUZ]\d$/.test(name); return send(200, ok ? { id: { NQ: 101, ES: 102, MNQ: 103, MES: 104 }[name.replace(/[HMUZ]\d$/, '')], name } : null); }
      if (path.startsWith('/order/')) return send(200, this.orderReply);
      if (path.endsWith('/list')) return send(200, (this.snapshot[{ '/account/list': 'accounts', '/position/list': 'positions', '/order/list': 'orders', '/orderVersion/list': 'orderVersions', '/fill/list': 'fills', '/cashBalance/list': 'cashBalances' }[path] ?? ''] as unknown[]) ?? []);
      return send(404, { errorText: 'not found' });
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, sock, head) => this.wss.handleUpgrade(req, sock, head, (ws) => {
      this.sockets.push(ws);
      ws.send('o');
      ws.on('message', (m) => {
        const text = String(m);
        if (text === '[]') return;
        const [endpoint, id, , body] = text.split('\n');
        const reply = (s: number, d?: unknown) => ws.send('a' + JSON.stringify([{ i: Number(id), s, d }]));
        if (endpoint === 'authorize') return reply(body === 'tok-1' ? 200 : 401, body === 'tok-1' ? undefined : 'Access is denied');
        if (endpoint === 'user/syncrequest') return this.refuseSync ? reply(401, 'Access is denied') : reply(200, this.snapshot);
        reply(404, 'unknown');
      });
    }));
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  event(entityType: string, eventType: string, entity: Record<string, unknown>) {
    for (const ws of this.sockets) ws.send('a' + JSON.stringify([{ e: 'props', d: { entityType, eventType, entity } }]));
  }
  async stop() { for (const s of this.sockets) s.terminate(); this.wss.close(); await new Promise((r) => this.server.close(r)); }
}

