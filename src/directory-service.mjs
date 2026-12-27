import tls from 'node:tls';
import { ErrorCode } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';
import { RpcConnection } from './protocol.mjs';

/**
 * TLS Directory Service (front door).
 * Returns backend endpoint, remaps, certificate criteria, and sunset notices.
 */
export class DirectoryService {
  constructor({
    tlsOptions,
    routes = new Map(),
    addressRemaps = [],
    nameRemaps = [],
    caCertMatchCriteria = [],
    sunsetNotices = [],
    host = '127.0.0.1',
    port = 0,
  }) {
    this.tlsOptions = tlsOptions;
    this.routes = routes;
    this.addressRemaps = addressRemaps;
    this.nameRemaps = nameRemaps;
    this.caCertMatchCriteria = caCertMatchCriteria;
    this.sunsetNotices = sunsetNotices;
    this.host = host;
    this.port = port;
    this.server = null;
    this.connections = new Set();
  }

  registerEnvironment(envName, backendInfo) {
    this.routes.set(envName, backendInfo);
  }

  async start() {
    return new Promise((resolve, reject) => {
      this.server = tls.createServer(this.tlsOptions, (socket) => {
        const rpc = new RpcConnection(socket);
        this.connections.add(rpc);
        rpc.on('close', () => this.connections.delete(rpc));
        rpc.on('error', () => {});
        rpc.on('request', (msg) => {
          if (msg.method !== 'directory.resolve') {
            rpc.respondError(msg.id, new MultiplayerError(ErrorCode.UNKNOWN_METHOD, `Unknown method ${msg.method}`));
            return;
          }
          const env = msg.params?.environment ?? 'production';
          const target = this.routes.get(env);
          if (!target) {
            rpc.respondError(msg.id, new MultiplayerError(ErrorCode.DIRECTORY_UNREACHABLE, `No route for environment: ${env}`));
            return;
          }
          rpc.respond(msg.id, {
            backend_host: target.host,
            backend_port: target.port,
            instance_type: target.instance_type ?? env,
            address_remaps: this.addressRemaps,
            name_remaps: this.nameRemaps,
            ca_cert_match_criteria: target.ca_cert_match_criteria ?? this.caCertMatchCriteria,
            sunset_notices: target.sunset_notices ?? this.sunsetNotices,
          });
        });
      });

      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
        resolve({ host: this.host, port: this.port });
      });
    });
  }

  async stop() {
    for (const rpc of this.connections) rpc.close();
    this.connections.clear();
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }
}

/**
 * Connect over TLS strictly enforcing certificate validity and optional subject/CN match criteria.
 * Plaintext fallback is never permitted.
 */
export async function resolveDirectoryEndpoint({
  host,
  port,
  servername,
  ca,
  request,
  timeoutMs = 3000,
  expectedCertSubject = null,
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const socket = tls.connect({
      host,
      port,
      servername: servername ?? host,
      ca,
      rejectUnauthorized: true,
    });

    const timer = setTimeout(() => {
      socket.destroy();
      finish(new MultiplayerError(ErrorCode.DIRECTORY_UNREACHABLE, `Directory connection timed out (${host}:${port})`));
    }, timeoutMs);

    socket.once('error', (err) => {
      clearTimeout(timer);
      const isTlsError = /cert|tls|ssl|self.?signed|expired|mismatch|altnames|hostname/i.test(err.message || err.code || '');
      if (isTlsError) {
        finish(new MultiplayerError(ErrorCode.TLS_VALIDATION_FAILED, `TLS validation failed: ${err.message}`, { tlsCode: err.code }));
      } else {
        finish(new MultiplayerError(ErrorCode.DIRECTORY_UNREACHABLE, `Directory unreachable: ${err.message}`, { sysCode: err.code }));
      }
    });

    socket.once('secureConnect', async () => {
      try {
        const peerCert = socket.getPeerCertificate();
        if (!socket.authorized) {
          throw new MultiplayerError(ErrorCode.TLS_VALIDATION_FAILED, `Unauthorized certificate: ${socket.authorizationError}`);
        }
        if (expectedCertSubject) {
          const cn = peerCert?.subject?.CN ?? '';
          if (cn !== expectedCertSubject) {
            throw new MultiplayerError(ErrorCode.TLS_VALIDATION_FAILED, `Certificate CN mismatch: expected ${expectedCertSubject}, got ${cn}`);
          }
        }
        const rpc = new RpcConnection(socket);
        const result = await rpc.request('directory.resolve', request, { timeoutMs });
        clearTimeout(timer);
        rpc.close();
        finish(null, { ...result, verified_cn: peerCert?.subject?.CN ?? null });
      } catch (err) {
        clearTimeout(timer);
        socket.destroy();
        if (err instanceof MultiplayerError) finish(err);
        else finish(new MultiplayerError(ErrorCode.DIRECTORY_UNREACHABLE, err.message));
      }
    });
  });
}
