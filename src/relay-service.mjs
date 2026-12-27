import dgram from 'node:dgram';
import { decodeUdpMessage, encodeUdpMessage } from './protocol.mjs';

/**
 * UDP Relay Service used when direct peer-to-peer or peer-hosted connectivity fails.
 */
export class RelayService {
  constructor({ host = '127.0.0.1', port = 0 } = {}) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.sessions = new Map(); // session_id -> Map<conn_group_id, { address, port }>
    this.relayedPackets = 0;
  }

  getEndpoint() {
    return { host: this.host, port: this.port };
  }

  async start() {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (buf, rinfo) => {
      let msg;
      try {
        msg = decodeUdpMessage(buf);
      } catch {
        return;
      }
      if (!msg.session_id || !msg.sender_conn_group_id) return;

      if (!this.sessions.has(msg.session_id)) {
        this.sessions.set(msg.session_id, new Map());
      }
      const members = this.sessions.get(msg.session_id);
      members.set(msg.sender_conn_group_id, { address: rinfo.address, port: rinfo.port });

      if (msg.type === 'relay.register') {
        const ack = encodeUdpMessage({
          type: 'relay.ack',
          session_id: msg.session_id,
          sender_conn_group_id: 'relay',
        });
        this.socket.send(ack, rinfo.port, rinfo.address);
        return;
      }

      // Forward to target peer(s) in the same session
      for (const [cgId, addr] of members.entries()) {
        if (cgId === msg.sender_conn_group_id) continue;
        if (msg.target_conn_group_id && msg.target_conn_group_id !== cgId) continue;
        this.socket.send(buf, addr.port, addr.address);
        this.relayedPackets += 1;
      }
    });

    await new Promise((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(this.port, this.host, () => {
        this.port = this.socket.address().port;
        resolve();
      });
    });
    return this.getEndpoint();
  }

  async stop() {
    if (!this.socket) return;
    await new Promise((resolve) => this.socket.close(() => resolve()));
    this.socket = null;
    this.sessions.clear();
  }
}
