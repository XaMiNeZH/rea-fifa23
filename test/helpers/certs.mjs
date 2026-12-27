import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Generate a temporary CA, a valid localhost server cert, and a wrong-hostname cert using openssl.
 */
export function createTestCertificates() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpn-certs-'));

  const caKey = path.join(dir, 'ca.key');
  const caCert = path.join(dir, 'ca.crt');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', caKey, '-out', caCert, '-days', '1',
    '-subj', '/CN=Test-Multiplayer-CA',
  ], { stdio: 'ignore' });

  const makeSignedCert = (prefix, cn, san) => {
    const keyPath = path.join(dir, `${prefix}.key`);
    const csrPath = path.join(dir, `${prefix}.csr`);
    const certPath = path.join(dir, `${prefix}.crt`);
    const extPath = path.join(dir, `${prefix}.ext`);

    fs.writeFileSync(extPath, `subjectAltName=${san}\n`);
    execFileSync('openssl', [
      'req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', csrPath,
      '-subj', `/CN=${cn}`,
    ], { stdio: 'ignore' });
    execFileSync('openssl', [
      'x509', '-req', '-in', csrPath, '-CA', caCert, '-CAkey', caKey,
      '-CAcreateserial', '-out', certPath, '-days', '1', '-extfile', extPath,
    ], { stdio: 'ignore' });

    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    };
  };

  const valid = makeSignedCert('valid', 'localhost', 'DNS:localhost,IP:127.0.0.1');
  const mismatched = makeSignedCert('wrong', 'wrong.example.invalid', 'DNS:wrong.example.invalid');

  return {
    ca: fs.readFileSync(caCert),
    valid,
    mismatched,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
