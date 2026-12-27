import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { DEFAULT_CONFIG, ErrorCode, NatType } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';

/**
 * Inspect local network adapters without elevated privileges.
 */
export function inspectLocalInterfaces() {
  const map = os.networkInterfaces();
  const result = [];
  for (const [name, list] of Object.entries(map)) {
    for (const entry of list ?? []) {
      result.push({
        name,
        ip: entry.address,
        family: entry.family,
        internal: Boolean(entry.internal),
        up: true,
        mtu: entry.mtu ?? null,
      });
    }
  }
  return result;
}

/**
 * Bind a UDP socket starting at preferredPort, incrementing on EADDRINUSE when enabled.
 */
export async function bindUdpPortWithRetry({
  preferredPort = 0,
  host = '127.0.0.1',
  autoIncrement = true,
  maxRetries = DEFAULT_CONFIG.portBindMaxRetries,
} = {}) {
  const attempts = preferredPort === 0 || !autoIncrement ? 1 : maxRetries + 1;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const port = preferredPort === 0 ? 0 : preferredPort + i;
    const socket = dgram.createSocket('udp4');
    try {
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, host, () => {
          socket.removeListener('error', reject);
          resolve();
        });
      });
      return { socket, boundPort: socket.address().port, attempts: i + 1 };
    } catch (err) {
      socket.close();
      lastErr = err;
      if (err.code !== 'EADDRINUSE' || !autoIncrement) break;
    }
  }
  throw new MultiplayerError(
    ErrorCode.PORT_BIND_FAILED,
    `Failed to bind UDP port starting at ${preferredPort}: ${lastErr?.message ?? 'unknown error'}`,
    { preferredPort, code: lastErr?.code },
  );
}

/**
 * Send SSDP discovery query and invoke SOAP AddPortMapping on discovered gateway.
 */
export async function discoverAndMapUpnp({
  localPort,
  ssdpAddress = '239.255.255.250',
  ssdpPort = 1900,
  timeoutMs = 350,
  protocol = 'UDP',
  description = 'MultiplayerSessionPort',
} = {}) {
  const socket = dgram.createSocket('udp4');
  let packetsSent = 0;

  try {
    const locationUrl = await new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(val);
      };

      const timer = setTimeout(() => finish(null), timeoutMs);

      socket.on('message', (msg) => {
        const text = msg.toString('utf8');
        const match = /^LOCATION:\s*(.+)$/im.exec(text);
        if (match) finish(match[1].trim());
      });

      socket.on('error', () => finish(null));

      socket.bind(0, () => {
        const query = Buffer.from(
          [
            'M-SEARCH * HTTP/1.1',
            `HOST: ${ssdpAddress}:${ssdpPort}`,
            'MAN: "ssdp:discover"',
            'MX: 1',
            'ST: urn:schemas-upnp-org:device:WANConnectionDevice:1',
            '',
            '',
          ].join('\r\n'),
          'utf8',
        );
        socket.send(query, ssdpPort, ssdpAddress, (err) => {
          if (!err) packetsSent += 1;
        });
      });
    });

    if (!locationUrl) {
      return {
        status: 'not_found',
        external_ip: null,
        external_port: null,
        local_port: localPort,
        packets_sent: packetsSent,
      };
    }

    const mappingResult = await sendUpnpPortMapping({
      controlUrl: locationUrl,
      localPort,
      externalPort: localPort,
      protocol,
      description,
      timeoutMs,
    });

    return { ...mappingResult, packets_sent: packetsSent };
  } finally {
    try {
      socket.close();
    } catch {
      // ignore close errors
    }
  }
}

function sendUpnpPortMapping({ controlUrl, localPort, externalPort, protocol, description, timeoutMs }) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(controlUrl);
    } catch {
      resolve({ status: 'failed', external_ip: null, external_port: null, local_port: localPort });
      return;
    }

    const soap = JSON.stringify({
      action: 'AddPortMapping',
      external_port: externalPort,
      internal_port: localPort,
      protocol,
      description,
    });

    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(soap),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(body);
              resolve({
                status: 'mapped',
                external_ip: parsed.external_ip ?? null,
                external_port: parsed.external_port ?? externalPort,
                local_port: localPort,
              });
              return;
            } catch {
              // fall through to failed
            }
          }
          resolve({ status: 'failed', external_ip: null, external_port: null, local_port: localPort });
        });
      },
    );

    req.on('error', () => resolve({ status: 'failed', external_ip: null, external_port: null, local_port: localPort }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 'failed', external_ip: null, external_port: null, local_port: localPort });
    });
    req.write(soap);
    req.end();
  });
}

function httpsGetJson(urlString, { ca, servername, timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'GET',
        ca,
        servername: servername ?? url.hostname,
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new MultiplayerError(ErrorCode.QOS_FAILED, `QoS HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(new MultiplayerError(ErrorCode.QOS_FAILED, `Invalid QoS JSON: ${err.message}`));
          }
        });
      },
    );
    req.on('error', (err) => reject(new MultiplayerError(ErrorCode.QOS_FAILED, err.message)));
    req.on('timeout', () => {
      req.destroy();
      reject(new MultiplayerError(ErrorCode.QOS_FAILED, 'QoS request timed out'));
    });
    req.end();
  });
}

/**
 * Full network prober tracking UPnP state, NAT classification, ping-site selection,
 * temporary overrides, and bounded QoS refreshes.
 */
export class NetworkProber {
  constructor({
    qosBaseUrl = null,
    ca = null,
    servername = null,
    disableUpnp = false,
    ssdpAddress = '239.255.255.250',
    ssdpPort = 1900,
    refreshFrequencyMs = DEFAULT_CONFIG.qosRefreshFrequencyMs,
    refreshLimit = DEFAULT_CONFIG.qosRefreshLimit,
    latencyThresholdMs = DEFAULT_CONFIG.qosLatencyThresholdMs,
    onTelemetry = null,
  } = {}) {
    this.qosBaseUrl = qosBaseUrl;
    this.ca = ca;
    this.servername = servername;
    this.disableUpnp = disableUpnp;
    this.ssdpAddress = ssdpAddress;
    this.ssdpPort = ssdpPort;
    this.refreshFrequencyMs = refreshFrequencyMs;
    this.refreshLimit = refreshLimit;
    this.latencyThresholdMs = latencyThresholdMs;
    this.onTelemetry = onTelemetry;

    this.profile = null;
    this.savedLatencies = null;
    this.overrideSite = null;
    this.refreshCount = 0;
    this.lastProbeAt = 0;
  }

  async probe({ localPort = 0, allowlist = null, force = false } = {}) {
    const now = Date.now();
    if (!force && this.profile && this.refreshCount >= this.refreshLimit) {
      return this.profile;
    }
    if (!force && this.profile && now - this.lastProbeAt < this.refreshFrequencyMs) {
      return this.profile;
    }

    const interfaces = inspectLocalInterfaces();
    const hasActiveInterface = interfaces.length > 0;
    if (!hasActiveInterface) {
      throw new MultiplayerError(ErrorCode.NO_NETWORK_ADAPTER, 'No active network adapter found');
    }

    let upnpStatus;
    if (this.disableUpnp) {
      upnpStatus = {
        status: 'disabled',
        external_ip: null,
        external_port: null,
        local_port: localPort,
        packets_sent: 0,
      };
    } else {
      upnpStatus = await discoverAndMapUpnp({
        localPort,
        ssdpAddress: this.ssdpAddress,
        ssdpPort: this.ssdpPort,
      });
    }

    let natType = NatType.UNKNOWN;
    let pingSites = [];
    let selectedPingSite = null;
    let degraded = false;

    if (this.qosBaseUrl) {
      try {
        const fw = await httpsGetJson(`${this.qosBaseUrl}/qos/firewall`, {
          ca: this.ca,
          servername: this.servername,
        });
        natType = fw.nat_type ?? NatType.UNKNOWN;

        const catalog = await httpsGetJson(`${this.qosBaseUrl}/qos/qos`, {
          ca: this.ca,
          servername: this.servername,
        });

        for (const entry of catalog.ping_sites ?? []) {
          const started = Date.now();
          const sample = await httpsGetJson(`${this.qosBaseUrl}/qos/qos?site=${encodeURIComponent(entry.alias)}`, {
            ca: this.ca,
            servername: this.servername,
          });
          const elapsed = Date.now() - started;
          pingSites.push({
            alias: sample.alias,
            region: sample.region,
            latency_ms: elapsed,
            packet_loss_pct: sample.packet_loss_pct ?? 0,
            measured_at_utc: sample.measured_at_utc ?? Date.now(),
          });
        }

        selectedPingSite = this._selectBestSite(pingSites, allowlist);
      } catch (err) {
        degraded = true;
        this.onTelemetry?.({
          type: 'qos_error',
          error_code: err.code ?? ErrorCode.QOS_FAILED,
          message: err.message,
          timestamp_utc: Date.now(),
        });
      }
    }

    this.lastProbeAt = Date.now();
    this.refreshCount += 1;
    this.profile = {
      local_interfaces: interfaces,
      upnp_status: upnpStatus,
      nat_type: natType,
      ping_sites: pingSites,
      selected_ping_site: this.overrideSite ?? selectedPingSite,
      selection_method: this.overrideSite ? 'override' : (selectedPingSite ? 'lowest_latency' : 'default'),
      override_ping_site: this.overrideSite,
      degraded,
    };
    this.savedLatencies = pingSites.map((s) => ({ ...s }));
    return this.profile;
  }

  _selectBestSite(sites, allowlist) {
    const eligible = allowlist?.length
      ? sites.filter((s) => allowlist.includes(s.alias))
      : sites;
    if (!eligible.length) return null;
    eligible.sort((a, b) => a.latency_ms - b.latency_ms);
    return eligible[0].alias;
  }

  applyPingSiteOverride(alias) {
    if (!this.profile) return null;
    if (!this.savedLatencies) {
      this.savedLatencies = this.profile.ping_sites.map((s) => ({ ...s }));
    }
    this.overrideSite = alias;
    this.profile.override_ping_site = alias;
    this.profile.selected_ping_site = alias;
    this.profile.selection_method = 'override';
    return this.profile;
  }

  restorePingSiteLatencies() {
    if (!this.profile) return null;
    this.overrideSite = null;
    this.profile.override_ping_site = null;
    if (this.savedLatencies) {
      this.profile.ping_sites = this.savedLatencies.map((s) => ({ ...s }));
    }
    this.profile.selected_ping_site = this._selectBestSite(this.profile.ping_sites, null);
    this.profile.selection_method = this.profile.selected_ping_site ? 'lowest_latency' : 'default';
    return this.profile;
  }
}
