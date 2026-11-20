/**
 * Uploaded song + video shared by offline and preview: the playback elements,
 * the A/V offset (scrub-and-play), the end mode, and the decoded project
 * (PCM, video hash, per-fps audio pre-pass) built lazily once per upload.
 *
 * Offset convention (same as src/offline/timing.ts): offsetMs > 0 delays the
 * video; video time = song time - offset. Before the video starts there is no
 * body; after it ends the last frame holds (or it loops).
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
  private readonly urls: string[] = [];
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

  private url(blob: Blob): string {
    const u = URL.createObjectURL(blob);
    this.urls.push(u);
    return u;
  }

  setSong(file: Blob, name = 'song'): void {
    this.pause();
    this.songFile = file;
    this.songName = name;
    this.audio.src = this.url(file);
    this.projectPromise = null;
    this.emit();
  }

  setVideo(file: Blob | null, name = 'video'): void {
    this.pause();
    this.videoFile = file;
    this.videoName = file ? name : '';
    if (file) this.video.src = this.url(file);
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

  get songTime(): number {
    return this.audio.currentTime;
  }

  async play(): Promise<void> {
    if (!this.songFile) return;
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
    const vt = this.videoTimeFor(this.audio.currentTime);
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
