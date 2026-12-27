import dgram from 'node:dgram';
import http from 'node:http';

/**
 * Loopback mock UPnP gateway:
 * - UDP SSDP responder replying with LOCATION pointing to a local HTTP control server
 * - HTTP control server recording AddPortMapping requests
 */
export class MockUpnpGateway {
  constructor({ externalIp = '203.0.113.42' } = {}) {
    this.externalIp = externalIp;
    this.ssdpSocket = null;
    this.httpServer = null;
    this.ssdpPort = 0;
    this.httpPort = 0;
    this.ssdpQueriesReceived = 0;
    this.mappings = [];
  }

  async start() {
    this.httpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          this.mappings.push(parsed);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            status: 'ok',
            external_ip: this.externalIp,
            external_port: parsed.external_port,
          }));
        } catch {
          res.writeHead(400);
          res.end('{}');
        }
      });
    });

    await new Promise((resolve) => this.httpServer.listen(0, '127.0.0.1', resolve));
    this.httpPort = this.httpServer.address().port;

    this.ssdpSocket = dgram.createSocket('udp4');
    this.ssdpSocket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (text.includes('ssdp:discover')) {
        this.ssdpQueriesReceived += 1;
        const reply = Buffer.from(
          [
            'HTTP/1.1 200 OK',
            `LOCATION: http://127.0.0.1:${this.httpPort}/ctl/IPConn`,
            'ST: urn:schemas-upnp-org:device:WANConnectionDevice:1',
            '',
            '',
          ].join('\r\n'),
          'utf8',
        );
        this.ssdpSocket.send(reply, rinfo.port, rinfo.address);
      }
    });

    await new Promise((resolve) => this.ssdpSocket.bind(0, '127.0.0.1', resolve));
    this.ssdpPort = this.ssdpSocket.address().port;
    return { ssdpAddress: '127.0.0.1', ssdpPort: this.ssdpPort, httpPort: this.httpPort };
  }

  async stop() {
    if (this.ssdpSocket) {
      await new Promise((resolve) => this.ssdpSocket.close(() => resolve()));
      this.ssdpSocket = null;
    }
    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(() => resolve()));
      this.httpServer = null;
    }
  }
}
