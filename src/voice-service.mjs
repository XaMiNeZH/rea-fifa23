import { EventEmitter } from 'node:events';
import { VoipTopology } from './constants.mjs';

/**
 * Isolated voice chat subsystem (spec §4.8).
 * Voice faults or unplugged headsets emit status events and never disrupt gameplay.
 */
export class VoiceService extends EventEmitter {
  constructor({ topology = VoipTopology.DISABLED } = {}) {
    super();
    this.state = {
      voip_topology: topology,
      local_mute: false,
      output_volume: 1.0,
      headset_connected: true,
      degraded: false,
      remote_peers: [],
    };
  }

  configure(topology) {
    this.state.voip_topology = topology;
    this.state.degraded = false;
    this.emit('status', this.getState());
  }

  setMute(muted) {
    this.state.local_mute = Boolean(muted);
    this.emit('status', this.getState());
  }

  setVolume(volume) {
    this.state.output_volume = Math.max(0, Math.min(1, volume));
    this.emit('status', this.getState());
  }

  setHeadsetConnected(connected) {
    this.state.headset_connected = Boolean(connected);
    this.state.degraded = !this.state.headset_connected;
    this.emit('status', this.getState());
  }

  handleFault(reason) {
    this.state.degraded = true;
    this.state.voip_topology = VoipTopology.DISABLED;
    this.emit('fault', { reason, state: this.getState() });
    this.emit('status', this.getState());
  }

  getState() {
    return { ...this.state, remote_peers: this.state.remote_peers.map((p) => ({ ...p })) };
  }
}
