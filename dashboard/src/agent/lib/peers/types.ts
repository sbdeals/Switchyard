/** Only current, verified readings count. Offline and paused workers offer no capacity. */
export interface Peer {
  id: string;
  name: string;
  paused: boolean;
  online: boolean;
  cpus: number;
  memoryBytes: number;
  freeBytes: number;
  diskFreeBytes: number | null;
  slots: number;
  busy: number;
  model: string | null;
  modelListening?: boolean;
}

export interface PeerCheck {
  count: number;
  shards: number;
  retries: number;
  workers: { id: string; name: string; shards: number }[];
  elapsedMs: number;
}

export interface PeerResponse {
  peers: Peer[];
  activePeerId?: string;
  check?: PeerCheck;
  warning?: string;
}
