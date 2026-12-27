import https from 'node:https';
import { NatType } from './constants.mjs';

/**
 * HTTPS Quality-of-Service & regional ping-site probe service.
 * Exposes /qos/qos, /qos/firewall, /qos/firetype.
 */
export class QosService {
  constructor({
    tlsOptions,
    pingSites = [],
    defaultNatType = NatType.OPEN,
    host = '127.0.0.1',
    port = 0,
  }) {
    this.tlsOptions = tlsOptions;
    this.pingSites = pingSites;
    this.defaultNatType = defaultNatType;
    this.host = host;
    this.port = port;
    this.server = null;
  }

  async start() {
    return new Promise((resolve, reject) => {
      this.server = https.createServer(this.tlsOptions, (req, res) => {
        const url = new URL(req.url, `https://${req.headers.host || '127.0.0.1'}`);
        res.setHeader('content-type', 'application/json');

        if (url.pathname === '/qos/qos') {
          const siteParam = url.searchParams.get('site');
          if (siteParam) {
            const site = this.pingSites.find((s) => s.alias === siteParam);
            if (!site) {
              res.writeHead(404);
              res.end(JSON.stringify({ error: 'unknown_ping_site' }));
              return;
            }
            const delay = site.simulated_latency_ms ?? 10;
            setTimeout(() => {
              res.writeHead(200);
              res.end(JSON.stringify({
                alias: site.alias,
                region: site.region,
                observed_ip: req.socket.remoteAddress,
                observed_port: req.socket.remotePort,
                packet_loss_pct: site.packet_loss_pct ?? 0,
                measured_at_utc: Date.now(),
              }));
            }, delay);
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify({
            observed_ip: req.socket.remoteAddress,
            observed_port: req.socket.remotePort,
            ping_sites: this.pingSites.map((s) => ({
              alias: s.alias,
              region: s.region,
              simulated_latency_ms: s.simulated_latency_ms ?? 10,
              packet_loss_pct: s.packet_loss_pct ?? 0,
            })),
          }));
          return;
        }

        if (url.pathname === '/qos/firewall' || url.pathname === '/qos/firetype') {
          res.writeHead(200);
          res.end(JSON.stringify({
            nat_type: this.defaultNatType,
            observed_ip: req.socket.remoteAddress,
            observed_port: req.socket.remotePort,
          }));
          return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not_found' }));
      });

      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
        resolve({ host: this.host, port: this.port });
      });
    });
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }
}
