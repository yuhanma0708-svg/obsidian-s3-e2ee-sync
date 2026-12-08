export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface PluginSettings extends S3Config {
  encryptionKey: string;
  syncMode: 'bidirectional' | 'pull-only';
  skipDesktopOnlyPlugins: boolean;
  startupAutoSync: boolean;
  autoSyncOnChange: boolean;
  autoSyncInterval: boolean;
  notifyOnAutoSync: boolean;
  intervalMinutes: number;
  debounceSeconds: number;
  concurrency: number;
  maxFileSizeMB: number;
  customIgnorePaths: string;
}

export interface VaultAdapter {
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<{ type: 'file' | 'folder'; mtime: number; size: number } | null>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
}

export interface FileEntry {
  hash: string;
  mtime: number;
  size: number;
  deleted?: boolean;
  objectKey?: string;
  verifyNextScan?: boolean;
}

export interface SyncManifest {
  version: 1;
  revision: number;
  files: Record<string, FileEntry>;
  gc?: Array<{ key: string; queuedAt: number; owner?: string }>;
  pluginMeta?: Record<string, { manifestHash: string; isDesktopOnly: boolean }>;
}
export type Manifest = SyncManifest;

export interface LocalSyncState {
  version: 1;
  remoteEtag: string | null;
  remoteRevision?: number;
  files: Record<string, FileEntry>;
  scope?: string;
}

export interface SyncResult {
  status: 'synced' | 'up-to-date' | 'busy';
  uploaded: number;
  downloaded: number;
  deleted: number;
  conflicts: number;
  needsReload: boolean;
  skippedUnsafePaths: string[];
  skippedOversizedPaths: string[];
}

export interface Logger {
  warn(message: string): void;
  info(message: string): void;
}
