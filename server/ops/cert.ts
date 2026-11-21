/** Reads the expiry date of the certificate a host actually serves (what visitors get, not a file on disk). */
import tls from 'node:tls';

export function certExpiry(host: string, port = 443, timeoutMs = 8000): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: host, timeout: timeoutMs }, () => {
      const c = sock.getPeerCertificate();
      sock.end();
      const t = c?.valid_to ? Date.parse(c.valid_to) : NaN;
      if (!sock.authorized) reject(new Error(`certificate not trusted: ${sock.authorizationError}`));
      else if (Number.isNaN(t)) reject(new Error('no certificate expiry'));
      else resolve(t);
    });
    sock.once('timeout', () => { sock.destroy(); reject(new Error('timed out')); });
    sock.once('error', reject);
  });
}
