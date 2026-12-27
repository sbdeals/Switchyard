import type { Platform, SwitchyardConfig } from "../core/config.js";
import type { SwarmCheck } from "./desktop-swarm.js";

export interface EnsureDokployOptions {
  force: boolean;
  /** Docker Desktop engine and membership observed before adopting an install. */
  swarm?: SwarmCheck;
  /** `--dokploy-port` was given, so open Dokploy's port if it's closed (Linux). */
  openPort?: boolean;
}

export interface DownOptions {
  purge: boolean;
}

/**
 * Per-OS provisioning strategy. Linux drives the repo's canonical bash
 * scripts; Docker Desktop (Windows/macOS) replays the documented Path B
 * steps programmatically. Everything else in `up` is shared.
 */
export interface PlatformModule {
  name: Platform;
  ensureDokploy(
    cfg: SwitchyardConfig,
    opts: EnsureDokployOptions,
    log: (msg: string) => void,
  ): Promise<void>;
  downDokploy(opts: DownOptions, log: (msg: string) => void): Promise<void>;
  /**
   * Opt-in local ingress (best-effort): start/stop a demo Traefik on alternate
   * host ports so domains route locally over HTTP. Linux drives the bundled
   * scripts/local-ingress.sh; Docker Desktop uses docker primitives directly.
   * Throws on failure so the caller can decide whether to surface or warn.
   */
  localIngress(
    action: "up" | "down",
    cfg: SwitchyardConfig,
    log: (msg: string) => void,
  ): Promise<void>;
}
