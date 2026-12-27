import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { DEFAULT_CONFIG, ErrorCode, LAN_PROTOCOL_VERSION } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';
import { decodeLanBeacon, decodeUdpMessage, encodeLanBeacon, encodeUdpMessage } from './protocol.mjs';

/**
 * Optional Local LAN Discovery & Direct Join extension (spec §4.10).
 * Supports periodic UDP beacons, 3x interval expiry, direct IP:port join, and strict build_hash check.
 */
export class LanHost {
  constructor({
    sessionId,
    hostName,
    modeId = 'lan_match',
    buildHash,
    maxPlayers = 2,
    gamePort,
    host = '127.0.0.1',
    discoveryTargetHost = '127.0.0.1',
    discoveryPort = 0,
    beaconIntervalMs = DEFAULT_CONFIG.lanBeaconIntervalMs,
  }) {
    this.sessionId = sessionId;
    this.hostName = hostName;
    this.modeId = modeId;
    this.buildHash = buildHash;
    this.maxPlayers = maxPlayers;
    this.currentPlayers = 1;
    this.gamePort = gamePort;
    this.host = host;
    this.discoveryTargetHost = discoveryTargetHost;
    this.discoveryPort = discoveryPort;
    this.beaconIntervalMs = beaconIntervalMs;

    this.beaconSocket = null;
    this.handshakeSocket = null;
    this.timer = null;
  }

  async start() {
    this.beaconSocket = dgram.createSocket('udp4');
    await new Promise((resolve) => this.beaconSocket.bind(0, this.host, resolve));
    if (this.discoveryTargetHost.endsWith('.255')) {
      this.beaconSocket.setBroadcast(true);
    }

    this.handshakeSocket = dgram.createSocket('udp4');
    this.handshakeSocket.on('message', (buf, rinfo) => {
      let msg;
      try {
        msg = decodeUdpMessage(buf);
      } catch {
        return;
      }
      if (msg.type === 'lan.join') {
        if (msg.build_hash !== this.buildHash) {
          const rejectMsg = encodeUdpMessage({
            type: 'lan.join_rejected',
            code: ErrorCode.LAN_VERSION_MISMATCH,
            expected_build_hash: this.buildHash,
            received_build_hash: msg.build_hash,
          });
          this.handshakeSocket.send(rejectMsg, rinfo.port, rinfo.address);
          return;
        }
        this.currentPlayers += 1;
        const okMsg = encodeUdpMessage({
          type: 'lan.join_accepted',
          session_id: this.sessionId,
          host_name: this.hostName,
          game_port: this.gamePort,
          build_hash: this.buildHash,
        });
        this.handshakeSocket.send(okMsg, rinfo.port, rinfo.address);
      }
    });

    await new Promise((resolve) => this.handshakeSocket.bind(this.gamePort, this.host, resolve));
    this.gamePort = this.handshakeSocket.address().port;

    const sendBeacon = () => {
      if (!this.beaconSocket) return;
      const packet = encodeLanBeacon({
        protocol_version: LAN_PROTOCOL_VERSION,
        build_hash: this.buildHash,
        session_id: this.sessionId,
        host_name: this.hostName,
        mode_id: this.modeId,
        current_players: this.currentPlayers,
        max_players: this.maxPlayers,
        game_port: this.gamePort,
        timestamp_ms: Date.now(),
      });
      this.beaconSocket.send(packet, this.discoveryPort, this.discoveryTargetHost);
    };

    sendBeacon();
    this.timer = setInterval(sendBeacon, this.beaconIntervalMs);
    return { game_port: this.gamePort, session_id: this.sessionId };
  }

  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const sockets = [this.beaconSocket, this.handshakeSocket].filter(Boolean);
    this.beaconSocket = null;
    this.handshakeSocket = null;
    for (const s of sockets) {
      await new Promise((resolve) => s.close(() => resolve()));
    }
  }
}

export class LanBrowser extends EventEmitter {
  constructor({
    host = '127.0.0.1',
    listenPort = 0,
    beaconIntervalMs = DEFAULT_CONFIG.lanBeaconIntervalMs,
    expiryMultiplier = DEFAULT_CONFIG.lanExpiryMultiplier,
  } = {}) {
    super();
    this.host = host;
    this.listenPort = listenPort;
    this.ttlMs = beaconIntervalMs * expiryMultiplier;
    this.socket = null;
    this.sweepTimer = null;
    this.lobbies = new Map(); // session_id -> entry
  }

  async start() {
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket.on('message', (buf, rinfo) => {
      let beacon;
      try {
        beacon = decodeLanBeacon(buf);
      } catch {
        return;
      }
      if (!beacon) return;
      const entry = { ...beacon, host_ip: rinfo.address, last_seen_ms: Date.now() };
      const isNew = !this.lobbies.has(beacon.session_id);
      this.lobbies.set(beacon.session_id, entry);
      if (isNew) this.emit('lobby_found', entry);
    });
    await new Promise((resolve) => this.socket.bind(this.listenPort, this.host, resolve));
    this.listenPort = this.socket.address().port;

    this.sweepTimer = setInterval(() => this._expireOld(), Math.max(40, Math.floor(this.ttlMs / 3)));
    return { host: this.host, port: this.listenPort };
  }

  _expireOld() {
    const now = Date.now();
    for (const [id, entry] of this.lobbies.entries()) {
      if (now - entry.last_seen_ms > this.ttlMs) {
        this.lobbies.delete(id);
        this.emit('lobby_expired', entry);
      }
    }
  }

  listLobbies() {
    this._expireOld();
    return [...this.lobbies.values()];
  }

  async joinDirect({ host, port, buildHash, timeoutMs = 400 }) {
    const sock = dgram.createSocket('udp4');
    try {
      await new Promise((resolve) => sock.bind(0, resolve));
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new MultiplayerError(ErrorCode.LAN_UNREACHABLE, `LAN host unreachable at ${host}:${port}`));
        }, timeoutMs);

        sock.on('message', (buf) => {
          clearTimeout(timer);
          let msg;
          try {
            msg = decodeUdpMessage(buf);
          } catch {
            reject(new MultiplayerError(ErrorCode.LAN_UNREACHABLE, 'Malformed LAN handshake response'));
            return;
          }
          if (msg.type === 'lan.join_rejected') {
            reject(new MultiplayerError(
              ErrorCode.LAN_VERSION_MISMATCH,
              `LAN build mismatch: expected ${msg.expected_build_hash}, got ${msg.received_build_hash}`,
              msg,
            ));
            return;
          }
          if (msg.type === 'lan.join_accepted') {
            resolve(msg);
          }
        });

        const req = encodeUdpMessage({ type: 'lan.join', build_hash: buildHash });
        sock.send(req, port, host);
      });
    } finally {
      await new Promise((resolve) => sock.close(() => resolve()));
    }
  }

  async stop() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    await new Promise((resolve) => sock.close(() => resolve()));
    this.lobbies.clear();
  }
}
