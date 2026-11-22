/**
 * Two-server roles and automatic failover, as a pure state machine (server/repl.ts runs it every few seconds).
 *
 * Single-writer rule: a node writes the journal only as `primary`, and it becomes primary only when it has
 * proof the other node is NOT writing:
 *   - the peer answered and said it is not primary (with an epoch no newer than ours), or
 *   - the peer was fenced: its VM was confirmed stopped through the cloud API.
 * "Unreachable" alone is never proof: a primary can be cut off from the standby while still serving users.
 *
 * Every promotion increases the epoch. A node that sees a peer primary with a newer epoch steps down at once,
 * so an old primary that comes back after a failover can never write.
 */

export type Role = 'primary' | 'standby' | 'fenced';
export const FAIL_AFTER_MS = 120_000;     // primary failing its checks for 2 minutes → failover
export const FENCE_RETRY_MS = 60_000;
export const FENCE_TIMEOUT_MS = 300_000;

export interface NodeState {
  role: Role;
  epoch: number;
  /** First failed check of the peer in the current run of failures (null while the peer answers). */
  peerDownSince: number | null;
  /** A fence was requested and is running / last result. */
  fence: { requestedAt: number; result: 'pending' | 'confirmed' | 'failed' } | null;
  /** Alerts already sent in this incident, so each is sent once. */
  alerted: string[];
}

export interface PeerObs { ok: true; role: Role; epoch: number; /** False: a new server with no copy of the data yet. */ hasData?: boolean } // the peer answered (authenticated)
export type Observation = PeerObs | { ok: false; error: string };

export type Action =
  | { kind: 'fence-peer' }
  | { kind: 'promote'; epoch: number; reason: string }
  | { kind: 'demote'; to: 'standby'; epoch: number; reason: string }
  | { kind: 'repoint-dns' }
  | { kind: 'alert'; key: 'failover' | 'failover-blocked' | 'peer-down' | 'split-brain'; text: string }
  | { kind: 'log'; text: string };

export const initialState = (role: Role, epoch: number): NodeState => ({ role, epoch, peerDownSince: null, fence: null, alerted: [] });

const once = (s: NodeState, key: string, a: Action): Action[] => (s.alerted.includes(key) ? [] : (s.alerted.push(key), [a]));

export interface DecideOpts {
  peerConfigured: boolean; node: 'a' | 'b'; canFence: boolean;
  /** False: this server has no data yet (just built). It never becomes primary. */
  hasData?: boolean;
  /** Why this server must not take over from a peer that does not answer (its data may be old), or null. */
  blocked?: string | null;
}

/**
 * Why a server must not take over by fencing. Never promote data that may be missing fills:
 *  - a standby must have confirmed its copy matched the primary's within the minute before the primary failed
 *  - an ex-primary (fenced at boot) may only resume if it was down for less than the failover delay: any longer
 *    and the peer may have taken over and recorded fills this server has never seen.
 */
export const SYNC_WINDOW_MS = 60_000;
export const RESUME_WINDOW_MS = 100_000;
export function takeoverBlock(x: { role: Role; hasData: boolean; lastSyncedAt: number | null; peerDownSince: number | null; downBeforeBootMs: number | null }): string | null {
  if (!x.hasData) return 'this server has no copy of the data yet';
  if (x.role === 'standby') {
    if (x.lastSyncedAt === null) return 'this server has not confirmed an up-to-date copy since it started';
    if (x.peerDownSince !== null && x.peerDownSince - x.lastSyncedAt > SYNC_WINDOW_MS) return `its copy was last confirmed up to date ${Math.round((x.peerDownSince - x.lastSyncedAt) / 1000)} s before the primary failed`;
    return null;
  }
  if (x.role === 'fenced') {
    if (x.downBeforeBootMs === null) return 'it was the primary earlier and cannot tell whether the other server has newer data';
    if (x.downBeforeBootMs > RESUME_WINDOW_MS) return `it was down for ${Math.round(x.downBeforeBootMs / 1000)} s, so the other server may have newer data`;
  }
  return null;
}

/**
 * One tick. `peerConfigured` false = single-server mode (always primary, nothing to decide).
 * Returns the new state and the actions to run, in order.
 */
export function decide(prev: NodeState, obs: Observation, now: number, opts: DecideOpts): { state: NodeState; actions: Action[] } {
  const s: NodeState = { ...prev, alerted: [...prev.alerted], fence: prev.fence ? { ...prev.fence } : null };
  const actions: Action[] = [];
  if (!opts.peerConfigured) {
    if (s.role !== 'primary') { s.epoch += 1; s.role = 'primary'; actions.push({ kind: 'promote', epoch: s.epoch, reason: 'single-server mode' }); }
    return { state: s, actions };
  }

  if (obs.ok) {
    // The peer answered: no incident. Settle roles from what it says.
    if (s.peerDownSince !== null) actions.push({ kind: 'log', text: `peer answering again after ${Math.round((now - s.peerDownSince) / 1000)} s` });
    s.peerDownSince = null; s.fence = null; s.alerted = [];
    const peerNewer = obs.epoch > s.epoch;
    if (obs.role === 'primary') {
      if (s.role === 'primary') {
        // Both claim primary (should be impossible). The newer epoch wins; on a tie node b steps down.
        if (peerNewer || (obs.epoch === s.epoch && opts.node === 'b')) {
          s.role = 'standby'; s.epoch = Math.max(s.epoch, obs.epoch);
          actions.push({ kind: 'demote', to: 'standby', epoch: s.epoch, reason: `peer is primary at epoch ${obs.epoch}` });
          actions.push({ kind: 'alert', key: 'split-brain', text: 'Both servers claimed to be primary; this one stepped down. Check the failover log.' });
        }
      } else if (s.role === 'fenced' || peerNewer) {
        if (s.role !== 'standby' || peerNewer) { s.role = 'standby'; s.epoch = Math.max(s.epoch, obs.epoch); actions.push({ kind: 'demote', to: 'standby', epoch: s.epoch, reason: `peer is primary at epoch ${obs.epoch}` }); }
      }
    } else if (s.role !== 'primary') {
      // Nobody is primary. The peer has just told us it is not writing, which is the proof we need. The newer
      // epoch takes over; on a tie the ex-primary (fenced: its own data is the newest) wins, then node a.
      const rank = (r: Role) => (r === 'fenced' ? 1 : 0);
      const mine = s.epoch > obs.epoch || (s.epoch === obs.epoch && (rank(s.role) > rank(obs.role) || (rank(s.role) === rank(obs.role) && opts.node === 'a')));
      // A server without data never wins; one with data takes over from one without.
      const win = opts.hasData === false ? false : obs.hasData === false ? true : mine;
      if (win) { s.epoch = Math.max(s.epoch, obs.epoch) + 1; s.role = 'primary'; actions.push({ kind: 'promote', epoch: s.epoch, reason: `peer is ${obs.role}; no primary` }, { kind: 'repoint-dns' }); }
    }
    return { state: s, actions };
  }

  // The peer did not answer.
  s.peerDownSince ??= now;
  const downFor = now - s.peerDownSince;
  if (s.role === 'primary') {
    if (downFor >= FAIL_AFTER_MS) actions.push(...once(s, 'peer-down', { kind: 'alert', key: 'peer-down', text: `The standby server has not answered for ${Math.round(downFor / 60000)} min (${obs.error}). This server keeps running; replication is paused until it is back.` }));
    return { state: s, actions };
  }
  if (downFor < FAIL_AFTER_MS) return { state: s, actions };

  // Standby (or fenced ex-primary) and the peer has failed for 2 minutes: fence it, then take over.
  if (opts.hasData === false) return { state: s, actions }; // a new server waits for its first copy
  if (opts.blocked) {
    actions.push(...once(s, 'failover-blocked', { kind: 'alert', key: 'failover-blocked', text: `The other server has been down for ${Math.round(downFor / 60000)} min. This server did not take over automatically because ${opts.blocked}. Start the other server, or promote this one by hand if you accept that.` }));
    return { state: s, actions };
  }
  if (!opts.canFence) {
    actions.push(...once(s, 'failover-blocked', { kind: 'alert', key: 'failover-blocked', text: `The primary has been down for ${Math.round(downFor / 60000)} min but this server cannot confirm it is stopped (no fencing configured), so it will not take over. Run on this server: sudo tradepro-receive role primary only if the other server is really off.` }));
    return { state: s, actions };
  }
  // A fence that has not reported back in 5 minutes counts as failed (the runner also times it out).
  if (s.fence?.result === 'pending' && now - s.fence.requestedAt > FENCE_TIMEOUT_MS) s.fence.result = 'failed';
  if (!s.fence || (s.fence.result === 'failed' && now - s.fence.requestedAt >= FENCE_RETRY_MS)) {
    s.fence = { requestedAt: now, result: 'pending' };
    actions.push({ kind: 'log', text: `primary failed checks for ${Math.round(downFor / 1000)} s (${obs.error}); fencing it` }, { kind: 'fence-peer' });
  } else if (s.fence.result === 'failed') {
    actions.push(...once(s, 'failover-blocked', { kind: 'alert', key: 'failover-blocked', text: 'The primary does not answer and could not be confirmed stopped (either the cloud API refused, or this server is the one cut off), so this server has not taken over (to avoid two writers). It retries every minute.' }));
  } else if (s.fence.result === 'confirmed') {
    s.epoch += 1; s.role = 'primary';
    actions.push({ kind: 'promote', epoch: s.epoch, reason: 'primary fenced after failing checks for 2 min' }, { kind: 'repoint-dns' },
      { kind: 'alert', key: 'failover', text: `Failed over: this server is now primary (epoch ${s.epoch}). The old primary was stopped. Check the failover log, then start the old VM; it rejoins as standby.` });
  }
  return { state: s, actions };
}

/** Record the outcome of a fence started by a 'fence-peer' action. */
export function fenced(s: NodeState, ok: boolean): NodeState {
  return s.fence ? { ...s, fence: { ...s.fence, result: ok ? 'confirmed' : 'failed' } } : s;
}

/** Role at boot from the saved role file. A primary that has a peer starts fenced until the peer confirms. */
export function bootRole(saved: { role: Role; epoch: number } | null, node: 'a' | 'b', peerConfigured: boolean): { role: Role; epoch: number } {
  if (!peerConfigured) return { role: 'primary', epoch: saved?.epoch ?? 1 };
  if (!saved) return { role: node === 'a' ? 'fenced' : 'standby', epoch: 0 };
  return { role: saved.role === 'primary' ? 'fenced' : saved.role, epoch: saved.epoch };
}
