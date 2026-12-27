import dgram from 'node:dgram';
import { decodeUdpMessage, encodeUdpMessage } from './protocol.mjs';

/**
 * UDP Dedicated Game Server for dedicated_server topology.
 * Tracks registered clients per session and broadcasts input frames at configured tick rate.
 */
export class DedicatedGameServer {
  constructor({ host = '127.0.0.1', port = 0, tickRateHz = 60 } = {}) {
    this.host = host;
    this.port = port;
    this.tickRateHz = tickRateHz;
    this.socket = null;
    this.sessions = new Map(); // session_id -> Map<conn_group_id, { address, port }>
    this.forwardedPackets = 0;
  }

  getEndpoint() {
    return { host: this.host, port: this.port, tick_rate_hz: this.tickRateHz };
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
      const peers = this.sessions.get(msg.session_id);
      peers.set(msg.sender_conn_group_id, { address: rinfo.address, port: rinfo.port });

      if (msg.type === 'connect.ping') {
        const reply = encodeUdpMessage({
          type: 'connect.pong',
          session_id: msg.session_id,
          sender_conn_group_id: 'dedicated_server',
          tick_rate_hz: this.tickRateHz,
        });
        this.socket.send(reply, rinfo.port, rinfo.address);
        return;
      }

      // Broadcast input/checksum packets to all other clients in session
      const out = encodeUdpMessage({
        ...msg,
        server_tick_rate_hz: this.tickRateHz,
        relayed_by: 'dedicated_server',
      });
      for (const [cgId, addr] of peers.entries()) {
        if (cgId === msg.sender_conn_group_id) continue;
        this.socket.send(out, addr.port, addr.address);
        this.forwardedPackets += 1;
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
