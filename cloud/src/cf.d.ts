// Minimal Cloudflare Workers runtime declarations for `bunx tsc -p cloud/tsconfig.json --noEmit`
// without adding @cloudflare/workers-types as an npm dependency.

declare module "cloudflare:workers" {
  export class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}

declare module "cloudflare:email" {
  export class EmailMessage {
    constructor(from: string, to: string, raw: string);
  }
}

declare module "cloudflare:sockets" {
  export interface SocketReader {
    read(): Promise<{ value?: Uint8Array; done: boolean }>;
    releaseLock(): void;
  }
  export interface SocketWriter {
    write(chunk: Uint8Array): Promise<void>;
    releaseLock(): void;
  }
  export interface Socket {
    readable: { getReader(): SocketReader };
    writable: { getWriter(): SocketWriter };
    close(): Promise<void> | void;
    startTls(): Socket;
  }
  export function connect(
    address: { hostname: string; port: number },
    options?: { secureTransport?: "on" | "off" | "starttls"; allowHalfOpen?: boolean },
  ): Socket;
}

type SqlStorageValue = ArrayBuffer | ArrayBufferView | string | number | null;

interface SqlStorageCursor<T = Record<string, SqlStorageValue>> {
  toArray(): T[];
  one(): T;
  rowsRead: number;
  rowsWritten: number;
}

interface SqlStorage {
  exec<T = Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): SqlStorageCursor<T>;
  readonly databaseSize: number;
}

interface DurableObjectStorage {
  readonly sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
}

interface WebSocketRequestResponsePair {
  readonly request: string;
  readonly response: string;
}

declare var WebSocketRequestResponsePair: {
  new (request: string, response: string): WebSocketRequestResponsePair;
};

declare var WebSocketPair: {
  new (): { 0: WebSocket; 1: WebSocket };
};

interface DurableObjectId {}

interface DurableObjectNamespace<T> {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): T;
}

interface DurableObjectState {
  readonly storage: DurableObjectStorage;
  setWebSocketAutoResponse(pair: WebSocketRequestResponsePair): void;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  getTags(ws: WebSocket): string[];
  waitUntil(promise: Promise<unknown>): void;
}

interface Fetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface SendEmail {
  send(message: import("cloudflare:email").EmailMessage): Promise<void>;
}

interface ResponseInit {
  webSocket?: WebSocket;
}

interface WebSocket {
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): any;
}
