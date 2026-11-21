/**
 * Uploaded song + video shared by offline and preview: the playback elements,
 * the A/V offset (scrub-and-play), the end mode, and the decoded project
 * (PCM, video hash, per-fps audio pre-pass) built lazily once per upload.
 *
 * Offset convention (same as src/offline/timing.ts): offsetMs > 0 delays the
 * video; video time = song time - offset. Before the video starts there is no
 * body; after it ends the last frame holds (or it loops).
 *
 * Latency: while playing, `songTime` is the position being HEARD, i.e. the
 * element's currentTime minus the output latency. The song plays through an
 * AudioContext (created on the first play, a user gesture) so that latency is
 * known (outputLatency + baseLatency; Bluetooth can exceed 150 ms).
 */
import { decodeSong, type VideoEndMode } from '../offline';
import { hashVideo } from '../pose';
import { OfflineProject } from './offlineProject';

export class MediaController {
  readonly audio: HTMLAudioElement;
  readonly video: HTMLVideoElement;
  songFile: Blob | null = null;
  videoFile: Blob | null = null;
  songName = '';
  videoName = '';
  offsetMs = 0;
  endMode: VideoEndMode = 'hold';
  private projectPromise: Promise<OfflineProject> | null = null;
  private songUrl: string | null = null;
  private videoUrl: string | null = null;
  private ctx: AudioContext | null = null;
  /** Seconds between the element's currentTime and what is heard (overridable for tests). */
  outputLatency: () => number = () => (this.ctx ? (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0) : 0);
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.audio = document.createElement('audio');
    this.audio.preload = 'auto';
    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.preload = 'auto';
    this.audio.addEventListener('ended', () => this.emit());
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  setSong(file: Blob, name = 'song'): void {
    this.pause();
    this.songFile = file;
    this.songName = name;
    // Revoke the previous upload's URL so its Blob can be collected.
    if (this.songUrl) URL.revokeObjectURL(this.songUrl);
    this.songUrl = URL.createObjectURL(file);
    this.audio.src = this.songUrl;
    this.projectPromise = null;
    this.emit();
  }

  setVideo(file: Blob | null, name = 'video'): void {
    this.pause();
    this.videoFile = file;
    this.videoName = file ? name : '';
    if (this.videoUrl) URL.revokeObjectURL(this.videoUrl);
    this.videoUrl = file ? URL.createObjectURL(file) : null;
    if (this.videoUrl) this.video.src = this.videoUrl;
    else this.video.removeAttribute('src');
    this.projectPromise = null;
    this.emit();
  }

  get ready(): boolean {
    return this.songFile !== null;
  }

  /** Decoded song + video hash (+ pre-pass cache). Rebuilt after a new upload. */
  project(): Promise<OfflineProject> {
    if (!this.songFile) return Promise.reject(new Error('Pick a song first (the song sets the length).'));
    if (!this.projectPromise) {
      const song = this.songFile;
      const video = this.videoFile;
      this.projectPromise = (async () => new OfflineProject(await decodeSong(song), video, video ? await hashVideo(video) : null))();
      this.projectPromise.catch(() => (this.projectPromise = null));
    }
    return this.projectPromise;
  }

  get playing(): boolean {
    return !this.audio.paused;
  }

  get duration(): number {
    return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
  }

  /** Song position being heard: currentTime minus the output latency while playing. */
  get songTime(): number {
    const t = this.audio.currentTime;
    return this.audio.paused ? t : Math.max(0, t - this.outputLatency());
  }

  /** Route the element through an AudioContext so its output latency is known. */
  private ensureOutput(): void {
    if (this.ctx || typeof AudioContext === 'undefined') return;
    try {
      const ctx = new AudioContext({ latencyHint: 'playback' });
      ctx.createMediaElementSource(this.audio).connect(ctx.destination);
      this.ctx = ctx;
    } catch {
      /* no Web Audio: plays directly, uncompensated */
    }
  }

  async play(): Promise<void> {
    if (!this.songFile) return;
    this.ensureOutput();
    // Not awaited: outside a user gesture resume() can stay pending (the element still plays, just silent).
    if (this.ctx?.state === 'suspended') void this.ctx.resume().catch(() => {});
    await this.audio.play();
    this.sync(true);
    this.emit();
  }

  pause(): void {
    this.audio.pause();
    this.video.pause();
    this.emit();
  }

  async toggle(): Promise<void> {
    if (this.playing) this.pause();
    else await this.play();
  }

  seek(sec: number): void {
    this.audio.currentTime = Math.max(0, Math.min(sec, this.duration || sec));
    this.sync(true);
  }

  setOffset(ms: number): void {
    this.offsetMs = Math.round(ms);
    this.sync(true);
    this.emit();
  }

  /** Video time for a song time, or null before the video starts / without a video. */
  videoTimeFor(songSec: number): number | null {
    if (!this.videoFile) return null;
    const vt = songSec - this.offsetMs / 1000;
    if (vt < 0) return null;
    const d = Number.isFinite(this.video.duration) ? this.video.duration : 0;
    if (d <= 0) return vt;
    if (this.endMode === 'loop') return vt % d;
    return Math.min(vt, d);
  }

  /** Keep the video where the song says it should be. Call every display frame. */
  sync(force = false): void {
    if (!this.videoFile) return;
    const vt = this.videoTimeFor(this.songTime);
    const v = this.video;
    if (vt === null) {
      if (!v.paused) v.pause();
      if (force && v.currentTime !== 0) v.currentTime = 0;
      return;
    }
    const d = Number.isFinite(v.duration) ? v.duration : Infinity;
    const holding = this.endMode === 'hold' && vt >= d;
    if (force || Math.abs(v.currentTime - vt) > 0.08) v.currentTime = holding ? Math.max(0, d - 0.001) : vt;
    const shouldPlay = this.playing && !holding;
    if (shouldPlay && v.paused) void v.play().catch(() => {});
    if (!shouldPlay && !v.paused) v.pause();
  }
}
