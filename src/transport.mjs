import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_CONFIG, ErrorCode, Topology } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';
import { decodeUdpMessage, encodeUdpMessage } from './protocol.mjs';
import { bindUdpPortWithRetry } from './network-prober.mjs';

/**
 * UDP Match Transport Layer supporting:
 * - dedicated_server
 * - peer_hosted
 * - peer_to_peer_full_mesh
 * - peer_to_peer_partial_mesh
 * - disabled
 * Includes optional AES-256-GCM tunneling, simulated NAT drop hook, and automatic relay failover.
 */
export class MatchTransport extends EventEmitter {
  constructor({
    connGroupId,
    directConnectTimeoutMs = DEFAULT_CONFIG.directConnectTimeoutMs,
    relayConnectTimeoutMs = DEFAULT_CONFIG.relayConnectTimeoutMs,
    simulateSymmetricNat = false,
    simulatePacketLossRatio = 0,
  } = {}) {
    super();
    this.connGroupId = connGroupId;
    this.directConnectTimeoutMs = directConnectTimeoutMs;
    this.relayConnectTimeoutMs = relayConnectTimeoutMs;
    this.simulateSymmetricNat = simulateSymmetricNat;
    this.simulatePacketLossRatio = simulatePacketLossRatio;

    this.socket = null;
    this.boundPort = null;
    this.topology = Topology.DISABLED;
    this.sessionId = null;
    this.usingRelay = false;
    this.tunnelKey = null;
    this.peers = new Map(); // conn_group_id -> { host, port }
    this.serverEndpoint = null;
    this.relayEndpoint = null;
    this.pendingAcks = new Map();
    this.packetsSent = 0;
    this.packetsReceived = 0;
    this.packetsDroppedSimulated = 0;
  }

  async bind({ preferredPort = 0, host = '127.0.0.1', autoIncrement = true, maxRetries = DEFAULT_CONFIG.portBindMaxRetries } = {}) {
    if (this.socket) return { host, port: this.boundPort };
    const { socket, boundPort } = await bindUdpPortWithRetry({ preferredPort, host, autoIncrement, maxRetries });
    this.socket = socket;
    this.boundPort = boundPort;

    this.socket.on('message', (buf, rinfo) => {
      if (this.simulatePacketLossRatio > 0 && Math.random() < this.simulatePacketLossRatio) {
        this.packetsDroppedSimulated += 1;
        return;
      }
      let msg;
      try {
        // Relay/server envelopes are plain byte=0; inner payloads may be encrypted
        msg = decodeUdpMessage(buf, null);
      } catch {
        return;
      }

      if (msg.type === 'connect.ping' && !this.simulateSymmetricNat) {
        const pong = encodeUdpMessage({
          type: 'connect.pong',
          session_id: msg.session_id,
          sender_conn_group_id: this.connGroupId,
          nonce: msg.nonce,
        });
        this.socket.send(pong, rinfo.port, rinfo.address);
        return;
      }

      if (msg.type === 'connect.pong') {
        const key = `${msg.sender_conn_group_id}:${msg.nonce ?? ''}`;
        const resolver = this.pendingAcks.get(key) ?? this.pendingAcks.get(msg.sender_conn_group_id);
        if (resolver) resolver(msg);
        return;
      }

      if (msg.type === 'relay.ack') {
        const resolver = this.pendingAcks.get('relay');
        if (resolver) resolver(msg);
        return;
      }

      if (msg.encrypted_inner && this.tunnelKey) {
        try {
          const innerBuf = Buffer.from(msg.encrypted_inner, 'base64');
          const inner = decodeUdpMessage(innerBuf, this.tunnelKey);
          this.packetsReceived += 1;
          this.emit('message', inner);
        } catch {
          // drop corrupted/unauthenticated packet
        }
        return;
      }

      this.packetsReceived += 1;
      this.emit('message', msg);
    });

    return { host, port: boundPort };
  }

  async connect(session) {
    this.sessionId = session.session_id;
    this.topology = session.topology;
    this.usingRelay = false;
    this.peers.clear();
    this.tunnelKey = session.tunnel_config?.key_hex ? Buffer.from(session.tunnel_config.key_hex, 'hex') : null;
    this.serverEndpoint = session.dedicated_endpoint ?? null;
    this.relayEndpoint = session.relay_endpoint ?? null;

    if (this.topology === Topology.DISABLED) {
      return { mode: Topology.DISABLED, usingRelay: false };
    }

    if (!this.socket) await this.bind();

    if (this.topology === Topology.DEDICATED_SERVER) {
      if (!this.serverEndpoint) {
        throw new MultiplayerError(ErrorCode.DEDICATED_SERVER_UNAVAILABLE, 'Missing dedicated server endpoint');
      }
      await this._handshake(this.serverEndpoint, 'dedicated_server', this.directConnectTimeoutMs);
      return { mode: Topology.DEDICATED_SERVER, usingRelay: false, endpoint: this.serverEndpoint };
    }

    // Build peer endpoint list based on topology
    const remotePlayers = (session.players ?? []).filter((p) => p.conn_group_id !== this.connGroupId && p.endpoint);
    if (this.topology === Topology.PEER_HOSTED) {
      const hostPlayer = remotePlayers.find((p) => p.player_id === session.host_player_id);
      if (hostPlayer) {
        this.peers.set(hostPlayer.conn_group_id, hostPlayer.endpoint);
      } else {
        // We are the host: track all peers
        for (const p of remotePlayers) this.peers.set(p.conn_group_id, p.endpoint);
      }
    } else if (this.topology === Topology.PEER_TO_PEER_PARTIAL_MESH) {
      // Connect to subset (first peer per team / leader)
      for (const p of remotePlayers.slice(0, 1)) {
        this.peers.set(p.conn_group_id, p.endpoint);
      }
    } else {
      for (const p of remotePlayers) {
        this.peers.set(p.conn_group_id, p.endpoint);
      }
    }

    // Attempt direct handshake with every assigned peer
    let directFailed = false;
    if (this.simulateSymmetricNat) {
      directFailed = true;
    } else {
      for (const [cgId, endpoint] of this.peers.entries()) {
        try {
          await this._handshake(endpoint, cgId, this.directConnectTimeoutMs);
        } catch {
          directFailed = true;
          break;
        }
      }
    }

    if (!directFailed) {
      return { mode: this.topology, usingRelay: false };
    }

    // Automatic relay failover when enabled
    if (!session.allow_relay || !this.relayEndpoint) {
      throw new MultiplayerError(ErrorCode.CONNECTION_FAILED, 'Direct peer connection failed and relay failover unavailable');
    }

    this.emit('relay_fallback');
    try {
      await this._registerRelay(this.relayEndpoint, this.relayConnectTimeoutMs);
      this.usingRelay = true;
      return { mode: this.topology, usingRelay: true, endpoint: this.relayEndpoint };
    } catch (err) {
      throw new MultiplayerError(ErrorCode.RELAY_UNAVAILABLE, `Relay failover failed: ${err.message}`);
    }
  }

  _handshake(endpoint, expectedKey, timeoutMs) {
    const nonce = crypto.randomBytes(4).toString('hex');
    const ackKey = `${expectedKey}:${nonce}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(ackKey);
        this.pendingAcks.delete(expectedKey);
        reject(new MultiplayerError(ErrorCode.CONNECTION_FAILED, `Handshake timed out for ${expectedKey}`));
      }, timeoutMs);

      const done = (msg) => {
        clearTimeout(timer);
        this.pendingAcks.delete(ackKey);
        this.pendingAcks.delete(expectedKey);
        resolve(msg);
      };

      this.pendingAcks.set(ackKey, done);
      this.pendingAcks.set(expectedKey, done);

      const ping = encodeUdpMessage({
        type: 'connect.ping',
        session_id: this.sessionId,
        sender_conn_group_id: this.connGroupId,
        nonce,
      });
      this.socket.send(ping, endpoint.port, endpoint.host);
    });
  }

  _registerRelay(endpoint, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete('relay');
        reject(new MultiplayerError(ErrorCode.RELAY_UNAVAILABLE, 'Relay registration timed out'));
      }, timeoutMs);

      this.pendingAcks.set('relay', (msg) => {
        clearTimeout(timer);
        this.pendingAcks.delete('relay');
        resolve(msg);
      });

      const pkt = encodeUdpMessage({
        type: 'relay.register',
        session_id: this.sessionId,
        sender_conn_group_id: this.connGroupId,
      });
      this.socket.send(pkt, endpoint.port, endpoint.host);
    });
  }

  send(payload) {
    if (!this.socket || this.topology === Topology.DISABLED) return;

    const baseEnvelope = this.tunnelKey
      ? {
        session_id: this.sessionId,
        sender_conn_group_id: this.connGroupId,
        encrypted_inner: encodeUdpMessage(payload, this.tunnelKey).toString('base64'),
      }
      : {
        ...payload,
        session_id: this.sessionId,
        sender_conn_group_id: this.connGroupId,
      };

    const raw = encodeUdpMessage(baseEnvelope);
    if (this.topology === Topology.DEDICATED_SERVER && this.serverEndpoint) {
      this.socket.send(raw, this.serverEndpoint.port, this.serverEndpoint.host);
      this.packetsSent += 1;
      return;
    }

    if (this.usingRelay && this.relayEndpoint) {
      this.socket.send(raw, this.relayEndpoint.port, this.relayEndpoint.host);
      this.packetsSent += 1;
      return;
    }

    for (const endpoint of this.peers.values()) {
      this.socket.send(raw, endpoint.port, endpoint.host);
      this.packetsSent += 1;
    }
  }

  async close() {
    this.pendingAcks.clear();
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    await new Promise((resolve) => sock.close(() => resolve()));
  }
}
