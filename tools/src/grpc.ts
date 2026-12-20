import { ChildProcess, spawn } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

import { LocalExtensionAuthentication } from './auth.js';

const PROTO_PATH = fileURLToPath(new URL('../proto/extension.proto', import.meta.url));

/** Response shape of the `GetTypeFiles` RPC. */
export interface TypeFilesResponse {
  indexFile: string;
  typeFiles: Record<string, string>;
}

interface BicepExtensionClient extends grpc.Client {
  Ping(
    request: object,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: object) => void,
  ): void;
  GetTypeFiles(
    request: object,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: TypeFilesResponse) => void,
  ): void;
}

function loadClientConstructor(): grpc.ServiceClientConstructor {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const proto = grpc.loadPackageDefinition(definition) as unknown as {
    extension: { BicepExtension: grpc.ServiceClientConstructor };
  };
  return proto.extension.BicepExtension;
}

/**
 * Wraps a unary call, applying a deadline. gRPC defaults to no deadline, so
 * without this a extension that accepts a connection but never replies would
 * block the caller indefinitely.
 */
function callWithDeadline<T>(
  fn: (
    request: object,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: T) => void,
  ) => void,
  thisArg: unknown,
  timeoutMs: number,
): () => Promise<T> {
  return () =>
    new Promise<T>((resolve, reject) => {
      fn.call(thisArg, {}, { deadline: Date.now() + timeoutMs }, (error, response) =>
        error ? reject(error) : resolve(response),
      );
    });
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// grpc-js reports TLS handshake failures as UNAVAILABLE, so they are
// recognised by their message. Retrying them cannot succeed. The patterns are
// specific enough not to match the random socket path in connection errors.
const TLS_FAILURE = /SSL routines|certificate|handshake/i;

const AUTHENTICATION_HINT =
  'Bicep 0.50 and later require an authenticated extension host. Extensions built with an older ' +
  'SDK must be rebuilt and republished with an extension SDK that supports authenticated launches.';

/**
 * Waits for the extension's gRPC server to accept connections. The extension
 * process creates its socket asynchronously after start-up, so `Ping` is
 * retried until it succeeds, mirroring how the Bicep CLI connects.
 */
async function waitForConnection(
  client: BicepExtensionClient,
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  // Each attempt is bounded so a stalled server cannot block the loop forever.
  const ping = callWithDeadline(client.Ping, client, 5_000);
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Extension process exited before it became ready (code ${child.exitCode ?? child.signalCode}).`,
      );
    }
    try {
      await ping();
      return;
    } catch (error) {
      const details = (error as grpc.ServiceError).details ?? String(error);
      if (TLS_FAILURE.test(details)) {
        throw new Error(`Failed to authenticate the extension: ${details}\n${AUTHENTICATION_HINT}`);
      }
      lastError = error;
      await delay(100);
    }
  }

  throw new Error(`Timed out waiting for the extension to become ready: ${String(lastError)}`);
}

export interface ExtractOptions {
  /** Raw bytes of the platform-specific extension binary. */
  binary: Buffer;
  /** Milliseconds to wait for the extension to start listening. */
  startupTimeoutMs?: number;
  /** Milliseconds to wait for the `GetTypeFiles` response. */
  requestTimeoutMs?: number;
}

/**
 * Runs an extension binary and retrieves its type definitions over gRPC.
 *
 * The extension is started with `--socket`, which makes it host its gRPC server
 * on a Unix domain socket. This avoids binding a TCP port, so several
 * extensions can be inspected concurrently without port collisions.
 *
 * The launch follows the authenticated contract used by Bicep 0.50 and later:
 * the extension receives a per-launch server identity over stdin and serves
 * gRPC over mutual TLS, with both sides pinning the other's certificate.
 */
export async function extractTypeFiles({
  binary,
  startupTimeoutMs = 60_000,
  requestTimeoutMs = 120_000,
}: ExtractOptions): Promise<TypeFilesResponse> {
  if (process.platform === 'win32') {
    throw new Error('Type extraction requires Unix domain sockets and does not support Windows.');
  }

  // mkdtemp creates the directory accessible only to the current user (0700),
  // which keeps other users away from the socket.
  const workingDirectory = await mkdtemp(path.join(tmpdir(), 'bicep-ext-'));
  const binaryPath = path.join(workingDirectory, 'extension.bin');
  // Socket paths are limited to ~104 characters, so keep the name short.
  const socketPath = path.join(workingDirectory, 'ext.sock');

  let child: ChildProcess | undefined;
  let client: BicepExtensionClient | undefined;

  try {
    await writeFile(binaryPath, binary);
    await chmod(binaryPath, 0o755);

    const authentication = await LocalExtensionAuthentication.create();

    child = spawn(binaryPath, ['--socket', socketPath], {
      cwd: workingDirectory,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // An extension that exits early closes stdin; that is reported through `exited`.
    child.stdin?.on('error', () => {});

    const output: string[] = [];
    child.stdout?.on('data', chunk => output.push(String(chunk)));
    child.stderr?.on('data', chunk => output.push(String(chunk)));

    const spawnFailure = new Promise<never>((_, reject) => {
      child!.once('error', error => reject(new Error(`Failed to start extension: ${error.message}`)));
    });
    // Fail as soon as the process exits rather than waiting for the startup timeout.
    const exited = new Promise<never>((_, reject) => {
      child!.once('exit', (code, signal) =>
        reject(new Error(`Extension process exited before it became ready (code ${code ?? signal}).`)),
      );
    });
    exited.catch(() => {});

    const ClientConstructor = loadClientConstructor();
    client = new ClientConstructor(
      `unix://${socketPath}`,
      grpc.credentials.createSsl(
        authentication.serverCertificatePem,
        authentication.clientPrivateKeyPem,
        authentication.clientCertificatePem,
        {
          // The certificates are self-signed and generated per launch, so the
          // peer must present exactly the server certificate handed to it.
          checkServerIdentity: (_host, certificate) =>
            authentication.matchesServerCertificate(certificate.raw)
              ? undefined
              : new Error('The extension presented an unexpected server certificate.'),
        },
      ),
      {
        'grpc.ssl_target_name_override': 'localhost',
        'grpc.default_authority': 'localhost',
      },
    ) as unknown as BicepExtensionClient;

    try {
      await Promise.race([authentication.writeBootstrap(child.stdin!), spawnFailure, exited]);
      await Promise.race([waitForConnection(client, child, startupTimeoutMs), spawnFailure, exited]);
    } catch (error) {
      const details = output.join('').trim();
      throw new Error(details ? `${(error as Error).message}\nExtension output:\n${details}` : String(error));
    }

    return await callWithDeadline<TypeFilesResponse>(
      client.GetTypeFiles,
      client,
      requestTimeoutMs,
    )();
  } finally {
    client?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      // Give the process a moment to shut down before forcing it.
      await Promise.race([new Promise(resolve => child!.once('exit', resolve)), delay(5_000)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    await rm(workingDirectory, { recursive: true, force: true });
  }
}
