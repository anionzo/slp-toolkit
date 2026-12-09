// Minimal ambient declarations so `tsc --noEmit -p bridge/agentd/tsconfig.json`
// passes cleanly on a zero-dependency checkout without installed @types/bun or @types/node.

declare namespace NodeJS {
  type Platform =
    | "aix"
    | "android"
    | "darwin"
    | "freebsd"
    | "haiku"
    | "linux"
    | "openbsd"
    | "sunos"
    | "win32"
    | "cygwin"
    | "netbsd";

  interface ErrnoException extends Error {
    code?: string;
    errno?: number;
    path?: string;
    syscall?: string;
  }

  interface MemoryUsage {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
  }

  interface Timeout {
    unref?(): void;
  }
}

declare function setTimeout(handler: (...args: unknown[]) => void, timeout?: number): NodeJS.Timeout;
declare function setInterval(handler: (...args: unknown[]) => void, timeout?: number): NodeJS.Timeout;
declare function clearTimeout(id: NodeJS.Timeout | number | undefined): void;
declare function clearInterval(id: NodeJS.Timeout | number | undefined): void;

interface Buffer extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  subarray(start?: number, end?: number): Buffer;
  includes(value: string | number | Uint8Array, byteOffset?: number): boolean;
}

interface BufferConstructor {
  byteLength(string: string | Uint8Array, encoding?: string): number;
  alloc(size: number): Buffer;
  allocUnsafe(size: number): Buffer;
  from(data: string | Uint8Array, encoding?: string): Buffer;
}

declare var Buffer: BufferConstructor;

interface Process {
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  readonly argv: string[];
  readonly env: Record<string, string | undefined>;
  exitCode?: number;
  memoryUsage(): NodeJS.MemoryUsage;
  once(event: string, listener: (...args: unknown[]) => void): this;
  off(event: string, listener: (...args: unknown[]) => void): this;
}

declare var process: Process;

interface ImportMeta {
  readonly url: string;
  readonly dir: string;
  readonly main: boolean;
}

declare namespace Bun {
  interface Subprocess {
    readonly stdout: ReadableStream<Uint8Array> | null;
    readonly stderr: ReadableStream<Uint8Array> | null;
    readonly exited: Promise<number>;
    kill(signal?: string | number): void;
  }

  function spawn(
    cmd: string[],
    options?: {
      env?: Record<string, string | undefined>;
      cwd?: string;
      stdin?: "ignore" | "pipe" | "inherit";
      stdout?: "ignore" | "pipe" | "inherit";
      stderr?: "ignore" | "pipe" | "inherit";
    },
  ): Subprocess;

  interface ServerWebSocket<T = unknown> {
    data: T;
    send(data: string | Uint8Array): number;
    close(code?: number, reason?: string): void;
  }

  interface Server<T = unknown> {
    readonly port: number;
    stop(closeActiveConnections?: boolean): void;
    upgrade(req: Request, options?: { data?: T }): boolean;
  }

  function serve<T = undefined>(options: {
    port?: number;
    hostname?: string;
    fetch(req: Request, server: Server<T>): Response | Promise<Response> | undefined | Promise<Response | undefined>;
    websocket?: {
      open?(ws: ServerWebSocket<T>): void;
      message?(ws: ServerWebSocket<T>, message: string | Uint8Array): void;
      close?(ws: ServerWebSocket<T>, code?: number, reason?: string): void;
    };
  }): Server<T>;

  function sleep(ms: number): Promise<void>;
}

declare module "bun:sqlite" {
  export interface StatementResult {
    changes: number;
    lastInsertRowid: number | bigint;
  }
  export interface Statement {
    run(...params: unknown[]): StatementResult;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  }
  export class Database {
    constructor(filename: string, options?: { create?: boolean; strict?: boolean; readonly?: boolean });
    exec(sql: string): void;
    query(sql: string): Statement;
    transaction<T extends (...args: never[]) => unknown>(fn: T): T;
    close(throwOnError?: boolean): void;
  }
}

declare module "bun:test" {
  export function describe(label: string, fn: () => void): void;
  export function test(label: string, fn: () => void | Promise<void>, timeoutMs?: number): void;
  export interface ExpectMatchers {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeGreaterThan(n: number): void;
    toBeGreaterThanOrEqual(n: number): void;
    toBeLessThanOrEqual(n: number): void;
    toContain(item: unknown): void;
    toThrow(expected?: string | RegExp): void;
    readonly not: ExpectMatchers;
  }
  export interface ExpectStatic {
    (actual: unknown): ExpectMatchers;
    objectContaining(obj: Record<string, unknown>): unknown;
  }
  export const expect: ExpectStatic;
}

declare module "node:crypto" {
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: "hex" | "base64"): string;
  }
  export interface Hmac {
    update(data: string | Uint8Array): Hmac;
    digest(encoding: "hex" | "base64"): string;
  }
  export function createHash(algorithm: string): Hash;
  export function createHmac(algorithm: string, key: string | Uint8Array): Hmac;
  export function randomBytes(size: number): Buffer;
  export function randomUUID(): string;
  const cryptoDefault: {
    createHash: typeof createHash;
    createHmac: typeof createHmac;
    randomBytes: typeof randomBytes;
    randomUUID: typeof randomUUID;
  };
  export default cryptoDefault;
}

declare module "node:fs" {
  namespace fs {
    export interface Stats {
      readonly size: number;
      isFile(): boolean;
      isDirectory(): boolean;
      isSymbolicLink(): boolean;
    }
    export interface Dirent {
      readonly name: string;
      isFile(): boolean;
      isDirectory(): boolean;
      isSymbolicLink(): boolean;
    }
    export interface FSWatcher {
      close(): void;
      on(event: "error", listener: (err: Error) => void): this;
    }
    export function existsSync(p: string): boolean;
    export function mkdirSync(p: string, options?: { recursive?: boolean }): string | undefined;
    export function readFileSync(p: string, encoding: "utf8"): string;
    export function readFileSync(p: string): Buffer;
    export function writeFileSync(p: string, data: string | Uint8Array, options?: string | { encoding?: string; mode?: number; flag?: string }): void;
    export function appendFileSync(p: string, data: string | Uint8Array, encoding?: string): void;
    export function renameSync(oldPath: string, newPath: string): void;
    export function unlinkSync(p: string): void;
    export function rmSync(p: string, options?: { recursive?: boolean; force?: boolean }): void;
    export function chmodSync(p: string, mode: number): void;
    export function symlinkSync(target: string, p: string, type?: string): void;
    export function lstatSync(p: string): Stats;
    export function statSync(p: string): Stats;
    export function realpathSync(p: string): string;
    export function openSync(p: string, flags: string): number;
    export function fstatSync(fd: number): Stats;
    export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
    export function closeSync(fd: number): void;
    export function mkdtempSync(prefix: string): string;
    export function readdirSync(p: string): string[];
    export function readdirSync(p: string, options: { withFileTypes: true }): Dirent[];
    export function watch(p: string, listener: (eventType: string, filename: string | null) => void): FSWatcher;
  }
  export = fs;
}

declare module "node:os" {
  export function homedir(): string;
  export function tmpdir(): string;
  const osDefault: {
    homedir: typeof homedir;
    tmpdir: typeof tmpdir;
  };
  export default osDefault;
}

declare module "node:path" {
  export const sep: string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string): string;
  export const posix: {
    join(...paths: string[]): string;
  };
  const pathDefault: {
    sep: typeof sep;
    join: typeof join;
    resolve: typeof resolve;
    dirname: typeof dirname;
    basename: typeof basename;
    posix: typeof posix;
  };
  export default pathDefault;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
  const urlDefault: { fileURLToPath: typeof fileURLToPath };
  export default urlDefault;
}
