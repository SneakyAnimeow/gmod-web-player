import { EventEmitter } from 'node:events';
import type {
  AppSettings,
  BinaryStatus,
  DaemonState,
  DeviceAuthInfo,
  EnvConfig,
  InteractiveAuthInfo,
  PlaybackState,
  SpotifyBackendType,
} from '../types.js';
import { LibrespotManager } from './librespotManager.js';
import { SoloistManager } from './soloistManager.js';

type LogLevel = 'info' | 'warn' | 'error';

export class SpotifyController extends EventEmitter {
  private readonly env: EnvConfig;
  private settings: AppSettings;
  private activeBackend: SpotifyBackendType;
  private readonly librespot: LibrespotManager;
  private readonly soloist: SoloistManager;

  private librespotBinaryStatus: BinaryStatus;
  private soloistBinaryStatus: BinaryStatus;
  private running = false;

  constructor(env: EnvConfig, initialSettings: AppSettings) {
    super();
    this.env = env;
    this.settings = { ...initialSettings };
    this.activeBackend = initialSettings.spotifyBackend;

    this.librespot = new LibrespotManager(env, initialSettings);
    this.soloist = new SoloistManager(env, initialSettings);

    this.librespotBinaryStatus = {
      available: false,
      path: env.librespotPath,
      version: null,
      error: null,
    };
    this.soloistBinaryStatus = {
      available: false,
      path: env.soloistPath,
      version: null,
      error: null,
    };

    this.librespot.on('state', () => {
      if (this.activeBackend !== 'librespot') return;
      this.emit('state');
    });
    this.librespot.on('playbackEvent', (eventType: string) => {
      if (this.activeBackend !== 'librespot') return;
      this.emit('playbackEvent', eventType);
    });
    this.librespot.on('log', (level: LogLevel, message: string) => {
      this.emit('log', 'librespot', level, message);
    });

    this.soloist.on('state', () => {
      if (this.activeBackend !== 'soloist') return;
      this.emit('state');
    });
    this.soloist.on('playbackEvent', (eventType: string) => {
      if (this.activeBackend !== 'soloist') return;
      this.emit('playbackEvent', eventType);
    });
    this.soloist.on('log', (level: LogLevel, message: string) => {
      this.emit('log', 'soloist', level, message);
    });
  }

  async start(): Promise<void> {
    this.running = true;

    const [librespotStatus, soloistStatus] = await Promise.all([
      this.refreshLibrespotBinaryStatus(),
      this.refreshSoloistBinaryStatus(),
    ]);
    this.librespotBinaryStatus = librespotStatus;
    this.soloistBinaryStatus = soloistStatus;

    await this.getActiveManager().start();
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.all([this.librespot.stop(), this.soloist.stop()]);
  }

  async restart(): Promise<void> {
    await this.getActiveManager().restart();
  }

  async resetCredentials(): Promise<void> {
    await this.getActiveManager().resetCredentials();
  }

  async applySettings(settings: AppSettings): Promise<void> {
    const next: AppSettings = { ...settings };
    this.settings = next;

    if (next.spotifyBackend !== this.activeBackend) {
      const previous = this.getActiveManager();
      await previous.stop();

      this.activeBackend = next.spotifyBackend;
      const active = this.getActiveManager();
      await active.applySettings(next);
      await active.start();
      this.running = true;
      this.emit('state');
      return;
    }

    await this.getActiveManager().applySettings(next);
    this.emit('state');
  }

  async submitInteractiveCallback(callbackUrlOrCode: string): Promise<void> {
    if (this.activeBackend === 'soloist') {
      throw new Error(
        'Interactive login is only available with the Librespot backend. Spotify Soloist authenticates with an API key and plays via Spotify Connect.',
      );
    }
    await this.librespot.submitInteractiveCallback(callbackUrlOrCode);
  }

  getActiveBackend(): SpotifyBackendType {
    return this.activeBackend;
  }

  getDaemonState(): DaemonState {
    return this.getActiveManager().getDaemonState();
  }

  getPlaybackState(): PlaybackState {
    return this.getActiveManager().getPlaybackState();
  }

  getDeviceAuth(): DeviceAuthInfo | null {
    if (this.activeBackend === 'soloist') return null;
    return this.librespot.getDeviceAuth();
  }

  getInteractiveAuth(): InteractiveAuthInfo | null {
    if (this.activeBackend === 'soloist') return null;
    return this.librespot.getInteractiveAuth();
  }

  getLastError(): string | null {
    return this.getActiveManager().getLastError();
  }

  getLibrespotBinaryStatus(): BinaryStatus {
    return this.librespotBinaryStatus;
  }

  getSoloistBinaryStatus(): BinaryStatus {
    return this.soloistBinaryStatus;
  }

  hasStoredCredentials(): boolean {
    return this.getActiveManager().hasStoredCredentials();
  }

  // ---------------------------------------------------------------------------
  // Player controls
  // ---------------------------------------------------------------------------

  async playUri(uriOrUrl: string, skipToUri?: string): Promise<void> {
    if (this.activeBackend === 'soloist') {
      await this.soloist.getClient().playUri(uriOrUrl);
      return;
    }
    await this.librespot.getClient().playUri(uriOrUrl, skipToUri);
  }

  async resume(): Promise<void> {
    await this.getActiveManager().getClient().resume();
  }

  async pause(): Promise<void> {
    await this.getActiveManager().getClient().pause();
  }

  async playPause(): Promise<void> {
    await this.getActiveManager().getClient().playPause();
  }

  async next(): Promise<void> {
    await this.getActiveManager().getClient().next();
  }

  async prev(): Promise<void> {
    await this.getActiveManager().getClient().prev();
  }

  async seek(positionMs: number): Promise<void> {
    await this.getActiveManager().getClient().seek(positionMs);
  }

  async setVolume(volume: number): Promise<void> {
    await this.getActiveManager().getClient().setVolume(volume);
  }

  async setShuffle(enabled: boolean): Promise<void> {
    await this.getActiveManager().getClient().setShuffle(enabled);
  }

  async setRepeatContext(enabled: boolean): Promise<void> {
    await this.getActiveManager().getClient().setRepeatContext(enabled);
  }

  async setRepeatTrack(enabled: boolean): Promise<void> {
    await this.getActiveManager().getClient().setRepeatTrack(enabled);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private getActiveManager(): LibrespotManager | SoloistManager {
    return this.activeBackend === 'soloist' ? this.soloist : this.librespot;
  }

  private async refreshLibrespotBinaryStatus(): Promise<BinaryStatus> {
    if (this.env.librespotExternal) {
      return {
        available: true,
        path: this.env.librespotPath,
        version: 'external',
        error: null,
      };
    }
    return LibrespotManager.checkBinary(this.env.librespotPath);
  }

  private async refreshSoloistBinaryStatus(): Promise<BinaryStatus> {
    if (this.env.soloistExternal) {
      return {
        available: true,
        path: this.env.soloistPath,
        version: 'external',
        error: null,
      };
    }
    return SoloistManager.checkBinary(this.env.soloistPath);
  }
}
