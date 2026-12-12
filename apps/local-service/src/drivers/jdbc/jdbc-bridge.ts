
import { Logger } from '@nestjs/common';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';

export interface JdbcQueryResult {
  columns: string[];
  /** Column type names from ResultSetMetaData (null when unknown). */
  columnTypes?: Array<string | null>;
  rows: Record<string, unknown>[];
  truncated: boolean;
  affected: number;
  statementCount: number;
}

/**
 * If the peer does not answer like an IBM i host server during the jt400
 * handshake (wrong port, intercepting proxy), meaningless internal errors occur.
 */
const HANDSHAKE_FAILURE = /AS400X?ChgRandSeedReplyDS|AS400StrSvrReplyDS|AS400XChgRandSeed/;

export function explainBridgeError(message: string): string {
  if (HANDSHAKE_FAILURE.test(message)) {
    return (
      'The server did not answer like an IBM i host server (connection handshake failed). ' +
      'Check the host and port: the database host server uses 8471 (9471 with TLS); ' +
      '23 and 992 are Telnet ports. ' +
      `Details: ${message.split('\n')[0]}`
    );
  }

  // IBM i: writing to a non-journaled file under commitment control.
  if (/\bSQL7008\b/.test(message)) {
    return (
      'This file is not journaled, so it cannot be changed inside a transaction (commitment control). ' +
      'Switch the tab to auto-commit, or start journaling the file (STRJRNPF). ' +
      message
    );
  }

  // IBM i: a multi-member or source physical file has no members.
  if (/\bSQL0204\b.*\btype \*MEM not found/i.test(message)) {
    return (
      'This file has no members, so there is no data to read ' +
      '(common for source physical files such as QDDSSRC or QRPGLESRC). ' +
      message
    );
  }

  return message;
}

export class JdbcBridgeError extends Error {
  constructor(
    message: string,
    readonly sqlState: string | null = null,
    readonly code: number | null = null,
  ) {
    super(message);
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export interface JdbcBridgeLocation {
  java: string;
  classpath: string[];
}

const BRIDGE_JAR = 'tiger-jdbc-bridge.jar';
const MAIN_CLASS = 'com.tigerdatabasestudio.bridge.JdbcBridge';

/**
 * Locates Java and the bridge jars.
 *
 * - Java: TIGER_JAVA_HOME (bundled JRE in the packaged app), then `jre/` in the
 *   jar folder (the bundled JRE unpacked by build:java in development), and only
 *   then JAVA_HOME and `java` on PATH.
 * - Jars: TIGER_JAVA_DIR (packaged app), otherwise `java/` in the service folder
 *   (development). `dist/` holds the bridge, `lib/` the JDBC drivers.
 *   TIGER_JDBC_CLASSPATH adds extra drivers (e.g. sqlite-jdbc in tests).
 */
export function locateBridge(env: NodeJS.ProcessEnv = process.env): JdbcBridgeLocation {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';

  const javaDir = env.TIGER_JAVA_DIR
    ? path.resolve(env.TIGER_JAVA_DIR)
    : path.resolve(process.cwd(), 'java');

  const bundledJre = path.join(javaDir, 'jre');
  const javaHome =
    env.TIGER_JAVA_HOME ||
    (existsSync(path.join(bundledJre, 'bin', exe)) ? bundledJre : undefined) ||
    env.JAVA_HOME;
  const java = javaHome ? path.join(javaHome, 'bin', exe) : exe;

  const bridgeJar = [path.join(javaDir, 'dist', BRIDGE_JAR), path.join(javaDir, BRIDGE_JAR)].find(
    (candidate) => existsSync(candidate),
  );

  if (!bridgeJar) {
    throw new JdbcBridgeError(
      'JDBC support is not installed: the JDBC bridge was not found. ' +
        'Run "pnpm --filter local-service build:java" (requires a JDK).',
    );
  }

  const libDir = path.join(javaDir, 'lib');
  const drivers = existsSync(libDir)
    ? readdirSync(libDir)
        .filter((file) => file.endsWith('.jar'))
        .map((file) => path.join(libDir, file))
    : [];

  const extra = (env.TIGER_JDBC_CLASSPATH ?? '')
    .split(path.delimiter)
    .filter(Boolean);

  return { java, classpath: [bridgeJar, ...drivers, ...extra] };
}

/**
 * Client for the Java JDBC bridge process (one JSON message per line).
 * The process starts on the first request and restarts on the next request if it crashes.
 */
export class JdbcBridge {
  /** Running bridges (the memory indicator sums all Java processes). */
  private static readonly instances = new Set<JdbcBridge>();

  /** Process ids of running bridges (Java processes), for the RAM indicator. */
  static runningPids(): number[] {
    return [...JdbcBridge.instances]
      .map((bridge) => bridge.child?.pid)
      .filter((pid): pid is number => typeof pid === 'number');
  }

  private readonly logger = new Logger(JdbcBridge.name);

  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;

  constructor(private readonly locate: () => JdbcBridgeLocation = () => locateBridge()) {}

  private start(): Promise<void> {
    if (this.ready) return this.ready;

    const { java, classpath } = this.locate();

    this.ready = new Promise<void>((resolve, reject) => {
      const child = spawn(
        java,
        [
          '-Xmx512m',
          // One client and short requests: the serial collector uses the least
          // memory and threads, and gives freed heap back to the system
          // (G1 keeps it committed after a large result).
          '-XX:+UseSerialGC',
          '-XX:MinHeapFreeRatio=10',
          '-XX:MaxHeapFreeRatio=30',
          '-Dfile.encoding=UTF-8',
          '-Djava.awt.headless=true',
          // In a Turkish locale "i".toUpperCase() → "İ" breaks driver SQL.
          '-Duser.language=en',
          '-Duser.country=US',
          '-cp',
          classpath.join(path.delimiter),
          MAIN_CLASS,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );

      this.child = child;
      JdbcBridge.instances.add(this);
      let started = false;

      // Keep late events from an old (stopped) process from affecting the new one.
      const isCurrent = () => this.child === child;

      child.on('error', (error: NodeJS.ErrnoException) => {
        const message =
          error.code === 'ENOENT'
            ? 'Java runtime not found. The app bundles Java 21; in development run "pnpm --filter local-service build:java" to prepare it (or set JAVA_HOME).'
            : `JDBC bridge could not start: ${error.message}`;

        if (isCurrent()) this.fail(new JdbcBridgeError(message));
        if (!started) reject(new JdbcBridgeError(message));
      });

      child.on('exit', (code) => {
        if (isCurrent()) {
          this.fail(new JdbcBridgeError(`JDBC bridge exited unexpectedly (code ${code}).`));
        }
        if (!started) reject(new JdbcBridgeError(`JDBC bridge exited during startup (code ${code}).`));
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (data: string) => {
        for (const line of data.split('\n').filter(Boolean)) {
          // The bridge writes only error details and driver warnings to stderr.
          this.logger.warn(`[java] ${line.trimEnd()}`);
        }
      });

      createInterface({ input: child.stdout }).on('line', (line) => {
        let message: {
          id?: number;
          event?: string;
          ok?: boolean;
          result?: unknown;
          error?: { message: string; sqlState?: string | null; code?: number | null };
        };

        try {
          message = JSON.parse(line);
        } catch {
          this.logger.warn(`Unexpected output from JDBC bridge: ${line.slice(0, 200)}`);
          return;
        }

        if (message.event === 'ready') {
          started = true;
          resolve();
          return;
        }

        const pending = message.id !== undefined ? this.pending.get(message.id) : undefined;
        if (!pending) return;

        this.pending.delete(message.id!);

        if (message.ok) {
          pending.resolve(message.result);
        } else {
          pending.reject(
            new JdbcBridgeError(
              explainBridgeError(message.error?.message ?? 'Unknown JDBC error.'),
              message.error?.sqlState ?? null,
              message.error?.code ?? null,
            ),
          );
        }
      });
    });

    // If startup fails, retry on the next request.
    const current = this.ready;
    current.catch(() => {
      if (this.ready === current) {
        this.ready = null;
        this.child = null;
      }
    });

    return this.ready;
  }

  /** Fails all pending requests when the process stops. */
  private fail(error: Error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.child = null;
    this.ready = null;
  }

  async request<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    await this.start();

    const child = this.child;
    if (!child) throw new JdbcBridgeError('JDBC bridge is not running.');

    const id = ++this.nextId;

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`);
    });
  }

  open(options: {
    url: string;
    user?: string | null;
    password?: string | null;
    properties?: Record<string, string>;
    driverClass?: string;
    /** Jars of a user driver; when set, the driver is loaded from a separate class loader. */
    jars?: string[];
    poolSize?: number;
  }) {
    return this.request<{ handle: string }>('open', options);
  }

  query(options: {
    handle: string;
    sql: string;
    params?: unknown[];
    maxRows?: number;
    timeoutSeconds?: number;
    queryId?: string;
    /** Default schema (JDBC setSchema); restored after the query. */
    schema?: string;
    /** Manual transaction session (opened with begin); when set, its connection is used. */
    session?: string;
  }) {
    return this.request<JdbcQueryResult>('query', options);
  }

  /** Opens a dedicated connection with auto-commit off (manual transaction). */
  begin(handle: string) {
    return this.request<{ session: string }>('begin', { handle });
  }

  commit(session: string) {
    return this.request<Record<string, never>>('commit', { session });
  }

  rollback(session: string) {
    return this.request<Record<string, never>>('rollback', { session });
  }

  /** Closes the session; uncommitted changes are rolled back. */
  end(session: string) {
    return this.request<Record<string, never>>('end', { session });
  }

  batch(options: {
    handle: string;
    statements: Array<{ sql: string; params: unknown[]; expectedRows?: number }>;
  }) {
    return this.request<{ affected: number[] }>('batch', options);
  }

  cancel(queryId: string) {
    return this.request<{ cancelled: boolean }>('cancel', { queryId });
  }

  close(handle: string) {
    return this.request<Record<string, never>>('close', { handle });
  }

  /** Stops the bridge process (on service shutdown). */
  stop(): void {
    const child = this.child;
    this.fail(new JdbcBridgeError('JDBC bridge stopped.'));

    if (child) {
      child.stdin.end();
      child.kill();
    }
  }
}
