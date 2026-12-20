import { createPrivateKey, randomBytes, timingSafeEqual, webcrypto } from 'node:crypto';
import type { Writable } from 'node:stream';

import { BitString, Integer, OctetString, Utf8String } from 'asn1js';
import * as pkijs from 'pkijs';

// Implements the client side of the authenticated launch used by Bicep 0.50 and
// later. Bicep generates a server and a client identity for each launch, hands
// the server identity to the extension over stdin, and then connects with
// mutual TLS, pinning both certificates. See:
// https://github.com/Azure/bicep/blob/v0.50.24/src/Bicep.Local.Rpc/LocalExtensionAuthentication.cs

const BOOTSTRAP_VERSION = 1;

// TLS authentication key purposes: https://www.rfc-editor.org/rfc/rfc5280.html#section-4.2.1.12
const SERVER_AUTHENTICATION_OID = '1.3.6.1.5.5.7.3.1';
const CLIENT_AUTHENTICATION_OID = '1.3.6.1.5.5.7.3.2';

const KEY_BAG_OID = '1.2.840.113549.1.12.10.1.1';
const CERT_BAG_OID = '1.2.840.113549.1.12.10.1.3';
const X509_CERTIFICATE_OID = '1.2.840.113549.1.9.22.1';
const LOCAL_KEY_ID_OID = '1.2.840.113549.1.9.21';

const COMMON_NAME_OID = '2.5.4.3';
const BASIC_CONSTRAINTS_OID = '2.5.29.19';
const KEY_USAGE_OID = '2.5.29.15';
const EXTENDED_KEY_USAGE_OID = '2.5.29.37';
const SUBJECT_ALTERNATIVE_NAME_OID = '2.5.29.17';

const crypto = webcrypto as Crypto;
pkijs.setEngine('node', new pkijs.CryptoEngine({ name: 'node', crypto }));

interface Identity {
  /** DER-encoded certificate. */
  certificate: Buffer;
  /** DER-encoded PKCS#8 private key. */
  privateKey: Buffer;
}

const commonName = (name: string) =>
  new pkijs.RelativeDistinguishedNames({
    typesAndValues: [
      new pkijs.AttributeTypeAndValue({ type: COMMON_NAME_OID, value: new Utf8String({ value: name }) }),
    ],
  });

/** Creates a self-signed P-256 certificate with the same profile as Bicep's. */
async function createIdentity(name: string, usage: string): Promise<Identity> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);

  const serialNumber = randomBytes(8);
  // Serial numbers are positive integers.
  serialNumber[0] &= 0x7f;
  const now = Date.now();

  const certificate = new pkijs.Certificate({
    version: 2,
    serialNumber: new Integer({ valueHex: new Uint8Array(serialNumber) }),
    issuer: commonName(name),
    subject: commonName(name),
    notBefore: new pkijs.Time({ type: 0, value: new Date(now - 5 * 60_000) }),
    notAfter: new pkijs.Time({ type: 0, value: new Date(now + 24 * 60 * 60_000) }),
    extensions: [
      new pkijs.Extension({
        extnID: BASIC_CONSTRAINTS_OID,
        critical: true,
        extnValue: new pkijs.BasicConstraints({ cA: false }).toSchema().toBER(false),
      }),
      new pkijs.Extension({
        extnID: KEY_USAGE_OID,
        critical: true,
        // digitalSignature is the first bit of the KeyUsage bit string.
        extnValue: new BitString({ valueHex: new Uint8Array([0x80]), unusedBits: 7 }).toBER(false),
      }),
      new pkijs.Extension({
        extnID: EXTENDED_KEY_USAGE_OID,
        critical: true,
        extnValue: new pkijs.ExtKeyUsage({ keyPurposes: [usage] }).toSchema().toBER(false),
      }),
      new pkijs.Extension({
        extnID: SUBJECT_ALTERNATIVE_NAME_OID,
        extnValue: new pkijs.GeneralNames({
          names: [new pkijs.GeneralName({ type: 2, value: 'localhost' })],
        })
          .toSchema()
          .toBER(false),
      }),
    ],
  });
  await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
  await certificate.sign(keys.privateKey, 'SHA-256');

  return {
    certificate: Buffer.from(certificate.toSchema(true).toBER(false)),
    privateKey: Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey)),
  };
}

/**
 * Packages an identity as a PKCS#12 file with an empty password, matching
 * `X509Certificate2.Export(X509ContentType.Pfx)` with no password. The file is
 * only ever written to the extension's stdin, never to disk.
 */
async function exportPkcs12({ certificate, privateKey }: Identity): Promise<Buffer> {
  const localKeyId = () =>
    new pkijs.Attribute({
      type: LOCAL_KEY_ID_OID,
      values: [new OctetString({ valueHex: new Uint8Array([1]) })],
    });

  const pfx = new pkijs.PFX({
    parsedValue: {
      integrityMode: 0,
      authenticatedSafe: new pkijs.AuthenticatedSafe({
        parsedValue: {
          safeContents: [
            {
              privacyMode: 0,
              value: new pkijs.SafeContents({
                safeBags: [
                  new pkijs.SafeBag({
                    bagId: KEY_BAG_OID,
                    bagValue: pkijs.PrivateKeyInfo.fromBER(new Uint8Array(privateKey)),
                    bagAttributes: [localKeyId()],
                  }),
                  new pkijs.SafeBag({
                    bagId: CERT_BAG_OID,
                    bagValue: new pkijs.CertBag({
                      certId: X509_CERTIFICATE_OID,
                      parsedValue: pkijs.Certificate.fromBER(new Uint8Array(certificate)),
                    }),
                    bagAttributes: [localKeyId()],
                  }),
                ],
              }),
            },
          ],
        },
      }),
    },
  });

  await pfx.parsedValue!.authenticatedSafe!.makeInternalValues({ safeContents: [{}] });
  await pfx.makeInternalValues({
    password: new ArrayBuffer(0),
    iterations: 2048,
    pbkdf2HashAlgorithm: 'SHA-256',
    hmacHashAlgorithm: 'SHA-256',
  });

  return Buffer.from(pfx.toSchema().toBER(false));
}

const toPem = (label: string, der: Buffer) =>
  `-----BEGIN ${label}-----\n${der.toString('base64').replace(/.{1,64}/g, '$&\n')}-----END ${label}-----\n`;

/** The ephemeral identities for one extension launch. */
export class LocalExtensionAuthentication {
  private constructor(
    private readonly server: Identity,
    private readonly client: Identity,
  ) {}

  static async create(): Promise<LocalExtensionAuthentication> {
    const [server, client] = await Promise.all([
      createIdentity('Bicep local extension', SERVER_AUTHENTICATION_OID),
      createIdentity('Bicep local client', CLIENT_AUTHENTICATION_OID),
    ]);
    return new LocalExtensionAuthentication(server, client);
  }

  /** PEM-encoded server certificate, used as the only trusted root. */
  get serverCertificatePem(): Buffer {
    return Buffer.from(toPem('CERTIFICATE', this.server.certificate));
  }

  /** PEM-encoded client certificate presented to the extension. */
  get clientCertificatePem(): Buffer {
    return Buffer.from(toPem('CERTIFICATE', this.client.certificate));
  }

  /** PEM-encoded private key for the client certificate. */
  get clientPrivateKeyPem(): Buffer {
    return Buffer.from(
      createPrivateKey({ key: this.client.privateKey, format: 'der', type: 'pkcs8' })
        .export({ format: 'pem', type: 'pkcs8' }),
    );
  }

  /** Whether a peer certificate is exactly the server certificate for this launch. */
  matchesServerCertificate(raw: Buffer | undefined): boolean {
    const expected = this.server.certificate;
    return raw !== undefined && raw.length === expected.length && timingSafeEqual(raw, expected);
  }

  /**
   * Writes the bootstrap frame and closes the stream. The frame carries the
   * server identity, including its private key, and only the public client
   * certificate.
   */
  async writeBootstrap(output: Writable): Promise<void> {
    const server = await exportPkcs12(this.server);
    const client = this.client.certificate;
    const header = Buffer.alloc(16);
    header.writeInt32BE(BOOTSTRAP_VERSION, 0);
    header.writeInt32BE(server.length, 4);
    header.writeInt32BE(client.length, 8);
    // Only Windows hosts receive a named CNG key reference.
    header.writeInt32BE(0, 12);

    const frame = Buffer.concat([header, server, client]);
    server.fill(0);
    try {
      await new Promise<void>((resolve, reject) => {
        output.once('error', reject);
        output.end(frame, () => {
          output.off('error', reject);
          resolve();
        });
      });
    } finally {
      frame.fill(0);
    }
  }
}
