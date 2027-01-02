// A new ticket is durable before the first provider call. A provider must
// be able to reconcile a lost create response using this ticket alone.
export interface Lease {
  provider: string;
  ticket: string;
  prebuildCommit?: string;
  size?: "full-stack";
  unprivileged?: boolean;
  claudeSecret?: string;
  id?: string;
  expires: number;
}
// The provider found no machine for a ticket, but its index may lag.
// Only used before a machine is handed to a session. Keep reconciling.
export class PendingCreate extends Error {}

export interface Run {
  argv: string[];
  seconds: number;
  signal?: AbortSignal;
  cwd?: string;
  env?: Record<string, string>;
}
export interface Result {
  exit: number;
  output: string;
}
// A private subprocess channel. Only the broker writes stdin. Never
// include its contents in a task, command arguments, or diagnostic logs.
export interface Channel {
  output(signal: AbortSignal): AsyncIterable<string>;
  write(data: string): Promise<void>;
  close(): Promise<void>;
}
export interface Machine {
  channel?(argv: string[], seconds: number): Promise<Channel>;
  id: string;
  expires: number;
  renew?(seconds: number): Promise<number>;
  prepare?(): Promise<void>;
  // Only for fresh machines, after checkout or checkpoint restoration.
  prepareRepository?(): Promise<void>;
  // A private endpoint for the trusted gateway. Never serialize into sessions.
  preview?(port: number): Promise<{ url: string; token: string; expiresAt?: string }>;
  run(command: Run): Promise<Result>;
  put(path: string, bytes: Uint8Array): Promise<void>;
  get(path: string, limit: number): Promise<Uint8Array>;
}
export interface Provider {
  // attach() is passive and the development image supports the read-only inspection command.
  readonly inspection?: boolean;
  // The provider supports private subprocess channels on a Node image.
  readonly channels?: boolean;
  readonly name: string;
  readonly renewable?: boolean;
  readonly compose?: boolean;
  readonly projectSecrets?: boolean;
  readonly resources?: { cpu: number; memoryMib: number; diskMib: number };
  readonly fullStackResources?: Provider["resources"];
  create(lease: Lease, repository?: string): Promise<Machine>;
  // Return null only for a confirmed absence. A transient error must not
  // cause Fleet to start a second sandbox for the same session.
  attach(lease: Lease): Promise<Machine | null>;
  // Resolve only after deleting the owned machine or confirming it is gone.
  destroy(lease: Lease): Promise<void>;
}
