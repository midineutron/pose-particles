/** App controller: mode switching, panels, engine, offline renders; test hooks in ./testHooks (see src/main.ts). */
import { makeFrameClock, sampleToFrame, type ParamRegistry, type PoseFrame } from '../core';
import { OfflineFeatureSource } from '../audio';
import {
  CameraInput,
  LiveAudioInput,
  LivePoseTracker,
  RealtimeEngine,
  livePoseConfig,
  listMediaDevices,
  loadCount,
  loadDeviceChoices,
  pickDevice,
  saveCount,
  midiPortChange,
  saveDeviceChoices,
  type CountMode,
  type EngineConfig,
  type EngineState,
  type EngineTick,
  type LivePoseModel,
  type RealtimeInputs,
} from '../live';
import {
  OUTPUT_PRESETS,
  fileHandleTarget,
  pickSaveFile,
  type OutputPreset,
  type RenderProgress,
  type RenderTarget,
  type VideoEndMode,
} from '../offline';
import { IdbPoseCacheStore, MediaPipePoseProvider, smoothingFromParams, type PoseCacheStore } from '../pose';
import { MidiClockSource, OfflineMusicalTimeSource, listMidiInputs, requestMidiAccess } from '../time';
import { AppShell, type AppMode } from '../ui';
import { MediaController } from './media';
import { renderProject, type ProjectRenderOptions, type ProjectRenderResult } from './offlineProject';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as T;
};

const MODE_KEY = 'pose-particles.mode.v1';
const LIVE_OPTS_KEY = 'pose-particles.live.options.v1';
const OSC_ID = '__oscillator';
const NO_AUDIO_ID = '__none';

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec)) return '--';
  const m = Math.floor(sec / 60);
  return `${m}:${(sec - m * 60).toFixed(1).padStart(4, '0')}`;
}

export async function createApp(registry: ParamRegistry) {
  const storedMode = localStorage.getItem(MODE_KEY) as AppMode | null;
  const shell = new AppShell({ registry, initialMode: storedMode ?? 'offline' });

  const stage = $('stage');
  const hint = $('stage-hint');
  const statusLine = $('status');
  const media = new MediaController();
  media.video.classList.add('behind');
  stage.append(media.video);

  let poseStorePromise: Promise<PoseCacheStore> | null = null;
  const poseStore = () => (poseStorePromise ??= IdbPoseCacheStore.open());

  const counts: Record<CountMode, number> = { offline: loadCount('offline'), live: loadCount('live'), preview: loadCount('preview') };
  const bindCount = (mode: CountMode, id: string) => {
    const input = $<HTMLInputElement>(id);
    input.value = String(counts[mode]);
    input.addEventListener('change', () => {
      saveCount(mode, Number(input.value) || counts[mode]);
      counts[mode] = loadCount(mode);
      input.value = String(counts[mode]);
      if (shell.mode === mode && mode !== 'offline') void applyMode(mode);
    });
  };
  bindCount('offline', 'offline-count');
  bindCount('live', 'live-count');
  bindCount('preview', 'preview-count');

  const liveOpts = (() => {
    try {
      return { model: 'full' as LivePoseModel, output: '1920x1080', ...(JSON.parse(localStorage.getItem(LIVE_OPTS_KEY) ?? '{}') as object) };
    } catch {
      return { model: 'full' as LivePoseModel, output: '1920x1080' };
    }
  })();
  const saveLiveOpts = () => localStorage.setItem(LIVE_OPTS_KEY, JSON.stringify(liveOpts));

  // ---------- Engine (live + preview) ----------
  let tickCount = 0;
  let engineState: EngineState = 'stopped';
  const tickListeners = new Set<(t: EngineTick) => void>();
  const engine = new RealtimeEngine({
    stage,
    resolve: (inputs) => shell.resolve(inputs),
    onTick: (t) => {
      if ((tickCount++ & 1) === 0) shell.updateMeters(t);
      for (const fn of tickListeners) fn(t);
    },
    onState: (s, detail) => {
      if (s === 'recovering') console.warn(`engine: GPU device lost (${detail ?? ''}), rebuilding`);
      // A GPU reset usually takes MediaPipe's GL context in the pose worker down too: rebuild it.
      if (s === 'running' && engineState === 'recovering') tracker.restart();
      engineState = s;
    },
  });

  const smoothing = () => smoothingFromParams({ ...registry.defaults(), ...shell.store.preset.params });
  let tracker = new LivePoseTracker(livePoseConfig(liveOpts.model), smoothing);
  const setModel = (m: LivePoseModel) => {
    liveOpts.model = m;
    saveLiveOpts();
    const video = trackerVideo;
    tracker.dispose();
    tracker = new LivePoseTracker(livePoseConfig(m), smoothing);
    if (video) tracker.attach(video.el, video.mode);
  };
  let trackerVideo: { el: HTMLVideoElement; mode: 'media' | 'wallclock' } | null = null;
  const attachTracker = (el: HTMLVideoElement | null, mode: 'media' | 'wallclock') => {
    if (trackerVideo?.el !== el) tracker.clear();
    trackerVideo = el ? { el, mode } : null;
    tracker.attach(el, mode);
  };

  const engineConfig = (mode: 'live' | 'preview', out: { width: number; height: number }): EngineConfig => ({
    width: out.width,
    height: out.height,
    count: counts[mode],
    seed: shell.store.preset.seed,
  });

  shell.store.onChange((kind) => {
    // A preset with another seed needs a fresh sim (the seed is fixed at init).
    if (kind === 'preset' && engine.running && engine.currentConfig?.seed !== shell.store.preset.seed) void applyMode(shell.mode);
  });

  // ---------- Live inputs ----------
  const camera = new CameraInput((s, d) => {
    if (s === 'ok' && shell.mode === 'live') attachTracker(camera.video, 'wallclock');
    liveStatus.camera = d ? `${s} (${d})` : s;
  });
  $('sources').append(camera.video);
  const audioIn = new LiveAudioInput();
  audioIn.onChange = () => (liveStatus.audio = `${audioIn.label} (${audioIn.mode})${audioIn.reconnects ? `  reconnects ${audioIn.reconnects}` : ''}`);
  const midi = new MidiClockSource();
  let midiAccess: MIDIAccess | null = null;
  /** Name of the last attached MIDI input (ports can return under a new id). */
  let midiName: string | null = null;
  const liveStatus = { camera: 'off', audio: 'off', midi: 'off', started: false, error: '' };
  const liveInputs: RealtimeInputs = {
    features: audioIn.features,
    musical: midi,
    pose: () => tracker.pose(),
    // The camera <video> the pose tracker reads (same orientation; not mirrored). It holds its last
    // frame while the camera is muted / lost; once the stream is released it has no frame (black).
    video: () => (camera.status === 'off' ? null : camera.video),
  };

  const cameraSel = $<HTMLSelectElement>('live-camera');
  const audioSel = $<HTMLSelectElement>('live-audio');
  const midiSel = $<HTMLSelectElement>('live-midi');
  const fillSelect = (sel: HTMLSelectElement, opts: { id: string; label: string }[], value: string | null) => {
    sel.replaceChildren(...opts.map((o) => new Option(o.label, o.id)));
    if (value !== null) sel.value = value;
  };
  const refreshDevices = async () => {
    const c = loadDeviceChoices();
    const cams = await listMediaDevices('videoinput');
    fillSelect(cameraSel, cams, camera.activeDeviceId ?? pickDevice(cams, c.camera));
    const mics = await listMediaDevices('audioinput');
    fillSelect(audioSel, [...mics, { id: OSC_ID, label: 'Test oscillator' }, { id: NO_AUDIO_ID, label: '(none)' }], c.audio ?? pickDevice(mics, null));
    if (midiAccess) {
      const ins = listMidiInputs(midiAccess);
      fillSelect(midiSel, [{ id: '', label: '(none)' }, ...ins.map((i) => ({ id: i.id, label: i.name }))], midi.inputId ?? c.midi ?? '');
    }
  };
  navigator.mediaDevices?.addEventListener('devicechange', () => void refreshDevices());

  const startAudio = async (id: string | null) => {
    try {
      if (id === NO_AUDIO_ID) {
        audioIn.stop();
        liveStatus.audio = 'off';
      } else if (id === OSC_ID) {
        await audioIn.startOscillator();
        liveStatus.audio = `${audioIn.label} (${audioIn.mode})`;
      } else {
        const actual = await audioIn.startDevice(id);
        liveStatus.audio = `${audioIn.label} (${audioIn.mode})`;
        if (actual) saveDeviceChoices({ ...loadDeviceChoices(), audio: actual });
        return;
      }
      saveDeviceChoices({ ...loadDeviceChoices(), audio: id });
    } catch (e) {
      liveStatus.audio = `error: ${String(e)}`;
    }
  };

  const enableMidi = async () => {
    try {
      midiAccess ??= await requestMidiAccess();
      midiAccess.onstatechange = (e) => {
        void refreshDevices();
        // Detach the input when it is unplugged; reattach it (same id or name) when it comes back.
        const port = (e as MIDIConnectionEvent).port;
        const action = midiPortChange(port, midi.inputId, { id: loadDeviceChoices().midi, name: midiName });
        if (action === 'detach') {
          midi.attach(null);
          liveStatus.midi = `disconnected: ${midiName ?? port!.id} (waiting)`;
        } else if (action === 'attach') attachMidi(port!.id);
      };
      await refreshDevices();
      const want = loadDeviceChoices().midi;
      if (want) attachMidi(want);
      liveStatus.midi = midi.inputId ? 'attached' : 'enabled (no input selected)';
    } catch (e) {
      liveStatus.midi = `unavailable: ${String(e)}`;
    }
  };
  const attachMidi = (id: string) => {
    const input = id && midiAccess ? midiAccess.inputs.get(id) ?? null : null;
    midi.attach(input);
    if (input) midiName = input.name ?? null;
    if (input) saveDeviceChoices({ ...loadDeviceChoices(), midi: id });
    midiSel.value = input ? id : '';
    liveStatus.midi = input ? `listening: ${input.name ?? id}` : 'no input';
  };

  const startLive = async (opts: { audio?: 'device' | 'oscillator' | 'none' } = {}) => {
    liveStatus.started = true;
    liveStatus.error = '';
    $<HTMLButtonElement>('live-start').disabled = true;
    $<HTMLButtonElement>('live-stop').disabled = false;
    const c = loadDeviceChoices();
    const outSize = liveOutput();
    // Engine first (does not need devices), then inputs as they come up.
    if (shell.mode === 'live') hint.textContent = '';
    if (shell.mode === 'live') await engine.start(engineConfig('live', outSize), liveInputs);
    void tracker.init();
    await camera.start(c.camera).catch((e: unknown) => (liveStatus.camera = `error: ${String(e)}`));
    if (camera.activeDeviceId) saveDeviceChoices({ ...loadDeviceChoices(), camera: camera.activeDeviceId });
    await startAudio(opts.audio === 'oscillator' ? OSC_ID : opts.audio === 'none' ? NO_AUDIO_ID : c.audio);
    await refreshDevices();
    if (c.midi && 'requestMIDIAccess' in navigator) void enableMidi();
  };
  const stopLive = () => {
    liveStatus.started = false;
    camera.stop();
    audioIn.stop();
    if (shell.mode === 'live') {
      attachTracker(null, 'wallclock');
      tracker.clear();
      engine.stop();
    }
    $<HTMLButtonElement>('live-start').disabled = false;
    $<HTMLButtonElement>('live-stop').disabled = true;
  };
  const liveOutput = () => {
    const [w, h] = liveOpts.output.split('x').map(Number);
    return { width: w!, height: h! };
  };

  $('live-start').addEventListener('click', () => void startLive());
  $('live-stop').addEventListener('click', stopLive);
  cameraSel.addEventListener('change', async () => {
    saveDeviceChoices({ ...loadDeviceChoices(), camera: cameraSel.value });
    if (liveStatus.started) await camera.start(cameraSel.value);
  });
  audioSel.addEventListener('change', () => {
    if (liveStatus.started) void startAudio(audioSel.value);
    else saveDeviceChoices({ ...loadDeviceChoices(), audio: audioSel.value });
  });
  midiSel.addEventListener('change', () => attachMidi(midiSel.value));
  $('live-midi-enable').addEventListener('click', () => void enableMidi());
  const modelSel = $<HTMLSelectElement>('live-model');
  modelSel.value = liveOpts.model;
  modelSel.addEventListener('change', () => setModel(modelSel.value as LivePoseModel));
  const outSel = $<HTMLSelectElement>('live-output');
  outSel.value = liveOpts.output;
  outSel.addEventListener('change', () => {
    liveOpts.output = outSel.value;
    saveLiveOpts();
    if (shell.mode === 'live' && liveStatus.started) void applyMode('live');
  });
  void refreshDevices().catch(() => {});

  // ---------- Preview inputs ----------
  let previewFeatures: OfflineFeatureSource | null = null;
  let previewSr = 48_000;
  const previewSample = () => Math.floor(media.songTime * previewSr);
  const previewInputs: RealtimeInputs = {
    features: { at: (c) => previewFeatures?.atSample(previewSample()) ?? audioIn.features.at(c) },
    musical: {
      at: () => {
        const m = shell.store.musical;
        const f = sampleToFrame(previewSample(), engine.fps, previewSr);
        return new OfflineMusicalTimeSource(m.bpm, m.downbeatOffsetMs, m.beatsPerBar).at(makeFrameClock(f, engine.fps));
      },
    },
    pose: () => (media.videoTimeFor(media.songTime) === null ? EMPTY_POSE : tracker.pose()),
    // The playing <video> the pose comes from; black before it starts (A/V offset), like offline.
    video: () => (media.videoFile && media.videoTimeFor(media.songTime) !== null ? media.video : null),
  };
  const preparePreview = async () => {
    const project = await media.project();
    previewFeatures = new OfflineFeatureSource(project.featuresAt(engine.fps));
    previewSr = project.song.sampleRate;
  };

  // ---------- Media panel ----------
  const scrub = $<HTMLInputElement>('scrub');
  const offsetInput = $<HTMLInputElement>('offset');
  const playBtn = $<HTMLButtonElement>('play');
  const mediaStatus = $('media-status');
  let mediaInfo = '';
  const describeMedia = async () => {
    mediaInfo = `song: ${media.songName || '-'}\nvideo: ${media.videoName || '-'}`;
    if (!media.ready) return;
    try {
      const p = await media.project();
      mediaInfo += `\n${(p.song.sampleCount / p.song.sampleRate).toFixed(2)} s @ ${p.song.sampleRate} Hz x${p.song.channels.length}`;
      void refreshCacheStatus();
    } catch (e) {
      mediaInfo += `\nerror: ${String(e)}`;
    }
  };
  media.onChange(() => (playBtn.textContent = media.playing ? 'Pause' : 'Play'));
  $<HTMLInputElement>('song-file').addEventListener('change', async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    media.setSong(f, f.name);
    previewFeatures = null;
    await describeMedia();
    if (shell.mode === 'preview') void applyMode('preview');
  });
  $<HTMLInputElement>('video-file').addEventListener('change', async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0] ?? null;
    media.setVideo(f, f?.name);
    tracker.clear();
    await describeMedia();
  });
  const endSel = $<HTMLSelectElement>('end-mode');
  endSel.addEventListener('change', () => {
    media.endMode = endSel.value as VideoEndMode;
    media.sync(true);
  });
  playBtn.addEventListener('click', () => void media.toggle());
  scrub.addEventListener('input', () => media.seek(Number(scrub.value) * media.duration));
  offsetInput.addEventListener('input', () => media.setOffset(Number(offsetInput.value) || 0));
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-nudge]')) {
    b.addEventListener('click', () => {
      media.setOffset(media.offsetMs + Number(b.dataset.nudge));
      offsetInput.value = String(media.offsetMs);
    });
  }
  const mediaLoop = () => {
    if (media.duration > 0) scrub.value = String(media.songTime / media.duration);
    $('time').textContent = `${media.songTime.toFixed(3)} s`;
    media.sync(false);
    // Offline: the raw video is the stage (hidden before the video starts, per the offset).
    const showVideo = shell.mode === 'offline' && !rendering && media.videoTimeFor(media.songTime) !== null;
    media.video.classList.toggle('behind', !showVideo);
    requestAnimationFrame(mediaLoop);
  };
  requestAnimationFrame(mediaLoop);

  // ---------- Offline render ----------
  const presetSel = $<HTMLSelectElement>('out-preset');
  for (const p of OUTPUT_PRESETS) presetSel.add(new Option(`${p.width}x${p.height} @ ${p.fps} fps`, p.id));
  presetSel.value = localStorage.getItem('pose-particles.output.v1') ?? '1080p60';
  presetSel.addEventListener('change', () => localStorage.setItem('pose-particles.output.v1', presetSel.value));
  const outputPreset = (): OutputPreset => OUTPUT_PRESETS.find((p) => p.id === presetSel.value) ?? OUTPUT_PRESETS[1]!;
  const renderBtn = $<HTMLButtonElement>('render');
  const cancelBtn = $<HTMLButtonElement>('cancel');
  const progressBar = $<HTMLProgressElement>('render-progress');
  const renderStatus = $('render-status');
  let controller: AbortController | null = null;
  let rendering = false;

  const refreshCacheStatus = async () => {
    const el = $('cache-status');
    if (!media.videoFile) return void (el.textContent = 'pose cache: no video');
    const p = await media.project();
    const s = await (await poseStore()).stats(p.videoHash!, new MediaPipePoseProvider().modelId);
    el.textContent = `pose cache: ${s.frames} frames, ${(s.bytes / 1e6).toFixed(1)} MB`;
  };
  $('cache-clear').addEventListener('click', async () => {
    if (!media.videoFile) return;
    const p = await media.project();
    await (await poseStore()).clear(p.videoHash!, new MediaPipePoseProvider().modelId);
    await refreshCacheStatus();
  });

  const progressText = (label: string, unit: string, p: RenderProgress) => {
    progressBar.value = p.totalFrames > 0 ? p.framesDone / p.totalFrames : 0;
    const eta = Number.isFinite(p.etaSec) ? `ETA ${fmtTime(p.etaSec)}` : 'ETA --';
    renderStatus.textContent = `${label}${p.framesDone} / ${p.totalFrames} ${unit}  ${p.renderFps.toFixed(1)} fps\nelapsed ${fmtTime(p.elapsedSec)}  ${eta}`;
  };
  const showProgress = (p: RenderProgress) => progressText('', 'frames', p);
  const showPoseProgress = (p: RenderProgress) => progressText('Pose pre-pass ', 'source frames', p);

  interface RunRenderOptions {
    target: RenderTarget;
    output?: OutputPreset;
    count?: number;
    hashFrames?: boolean;
    profile?: boolean;
    probeRandom?: boolean;
    onFrame?: (f: number, pose: PoseFrame) => void;
    poseInner?: ProjectRenderOptions['poseInner'];
  }
  const runRender = async (o: RunRenderOptions): Promise<ProjectRenderResult> => {
    if (rendering) throw new Error('a render is already running');
    rendering = true;
    // A second WebGPU device, rAF loop and pose worker would only slow the render down.
    shell.setModesLocked(true);
    controller = new AbortController();
    renderBtn.disabled = true;
    cancelBtn.disabled = false;
    media.pause();
    engine.stop();
    const canvas = document.createElement('canvas');
    stage.prepend(canvas);
    hint.textContent = '';
    try {
      renderStatus.textContent = 'Decoding song + audio pre-pass...';
      const project = await media.project();
      const output = o.output ?? outputPreset();
      renderStatus.textContent = 'Loading pose model / cache...';
      const r = await renderProject({
        project,
        preset: shell.store.snapshot(),
        registry,
        musical: { ...shell.store.musical },
        output,
        count: o.count ?? counts.offline,
        endMode: media.endMode,
        offsetMs: media.offsetMs,
        target: o.target,
        poseStore: await poseStore(),
        canvas,
        signal: controller.signal,
        onProgress: showProgress,
        onPoseProgress: showPoseProgress,
        hashFrames: o.hashFrames,
        profile: o.profile,
        probeRandom: o.probeRandom,
        onFrame: o.onFrame,
        poseInner: o.poseInner,
      });
      renderStatus.textContent =
        `Done: ${r.frames} frames in ${fmtTime(r.elapsedSec)} (${r.renderFps.toFixed(1)} fps)\n` +
        `pose: ${r.inferenceCalls} inferences, ${r.cacheHits} cache hits`;
      void refreshCacheStatus();
      return r;
    } catch (e) {
      renderStatus.textContent = controller.signal.aborted ? 'Cancelled; partial file removed.' : `Failed: ${String(e)}`;
      throw e;
    } finally {
      canvas.remove();
      rendering = false;
      shell.setModesLocked(false);
      controller = null;
      renderBtn.disabled = false;
      cancelBtn.disabled = true;
      // A render started from preview / live (test hooks) stopped the engine; bring it back.
      if (shell.mode !== 'offline') void applyMode(shell.mode).catch(() => {});
    }
  };
  renderBtn.addEventListener('click', async () => {
    if (!media.ready) return void (renderStatus.textContent = 'Pick a song first (the song sets the length).');
    const out = outputPreset();
    let handle: FileSystemFileHandle;
    try {
      handle = await pickSaveFile(`pose-particles-${out.id}.mp4`);
    } catch (e) {
      if ((e as DOMException)?.name !== 'AbortError') renderStatus.textContent = String(e);
      return;
    }
    await runRender({ target: await fileHandleTarget(handle) }).catch(() => {});
  });
  cancelBtn.addEventListener('click', () => controller?.abort());

  // ---------- Modes ----------
  let modeSeq = 0;
  const applyMode = async (mode: AppMode): Promise<void> => {
    // The render owns the GPU and the pose model; nothing real-time may start until it ends.
    if (rendering) return;
    const seq = ++modeSeq;
    localStorage.setItem(MODE_KEY, mode);
    $('media').hidden = mode === 'live';
    hint.textContent = '';
    if (mode === 'offline') {
      // Nothing real-time runs here: the GPU and the pose model belong to the render.
      engine.stop();
      attachTracker(null, 'media');
      if (!media.ready) hint.textContent = 'Offline: pick a song and a video in Media.';
      return;
    }
    if (mode === 'live') {
      media.pause();
      if (!liveStatus.started) {
        engine.stop();
        hint.textContent = 'Live: choose devices and press Start live.';
        return;
      }
      attachTracker(camera.status === 'ok' || camera.status === 'muted' ? camera.video : null, 'wallclock');
      await engine.start(engineConfig('live', liveOutput()), liveInputs);
      return;
    }
    // preview
    if (!media.ready) {
      engine.stop();
      hint.textContent = 'Preview: pick a song (and a video) in Media, then Play.';
      return;
    }
    hint.textContent = 'Preparing preview (decode + pre-pass)...';
    await preparePreview();
    if (seq !== modeSeq) return;
    hint.textContent = '';
    attachTracker(media.videoFile ? media.video : null, 'media');
    await engine.start(engineConfig('preview', outputPreset()), previewInputs);
  };
  shell.onModeChange((m) => void applyMode(m).catch((e: unknown) => (hint.textContent = `error: ${String(e)}`)));

  // ---------- Keys ----------
  // Live video background: [ / ] step post.videoOpacity by 0.1, V toggles 0 <-> the last non-zero value.
  let lastVideoOpacity = 1;
  const videoOpacityKey = (key: '[' | ']' | 'v') => {
    const params = shell.store.preset.params;
    const cur = params['post.videoOpacity'] ?? registry.defaults()['post.videoOpacity'] ?? 0;
    let next: number;
    if (key === 'v') next = cur > 0 ? 0 : lastVideoOpacity;
    else next = Math.round((cur + (key === ']' ? 0.1 : -0.1)) * 10) / 10;
    next = registry.clamp('post.videoOpacity', next);
    if (cur > 0) lastVideoOpacity = cur;
    if (next > 0) lastVideoOpacity = next;
    params['post.videoOpacity'] = next;
    shell.store.emit('params');
    shell.paramsPanel.refresh();
  };
  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
    if (shell.mode === 'live' && (e.key === ' ' || e.key === 'b' || e.key === 'B')) {
      midi.resetDownbeat();
      e.preventDefault();
    } else if (shell.mode === 'live' && (e.key === '[' || e.key === ']' || e.key === 'v' || e.key === 'V')) {
      videoOpacityKey(e.key.toLowerCase() as '[' | ']' | 'v');
      e.preventDefault();
    } else if (shell.mode !== 'live' && e.key === ' ') {
      void media.toggle();
      e.preventDefault();
    }
  });

  // ---------- Readouts ----------
  const liveReadout = $('live-readout');
  const previewReadout = $('preview-readout');
  const perf = () =>
    `frame p50 ${engine.frameMs.percentile(50).toFixed(1)} ms  p99 ${engine.frameMs.percentile(99).toFixed(1)} ms  skipped ${engine.skippedTicks}`;
  setInterval(() => {
    mediaStatus.textContent = mediaInfo;
    const ls = tracker.stats.loadingSince;
    const pose =
      ls !== null
        ? `pose: loading model ${((performance.now() - ls) / 1000).toFixed(0)} s (first load downloads ~10-30 MB)`
        : `pose ${tracker.stats.rate}/s  ${tracker.stats.inferenceMs.toFixed(0)} ms${tracker.stats.error ? `  error: ${tracker.stats.error}` : ''}`;
    if (shell.mode === 'live') {
      const s = midi.state();
      const clock = s.status === 'none' ? 'no clock' : `${s.bpm.toFixed(2)} BPM  ${s.status}`;
      const warn = s.warning ? '  WARNING: clock dropout, holding last BPM' : '';
      liveReadout.textContent =
        `camera: ${liveStatus.camera}${camera.reconnects ? `  reconnects ${camera.reconnects}` : ''}\naudio: ${liveStatus.audio}\nmidi: ${liveStatus.midi}\n` +
        `clock: ${clock}${warn}\n${pose}\nengine: ${engine.state}  recoveries ${engine.recoveries}\n${perf()}`;
      liveReadout.classList.toggle('warn', s.warning || camera.status === 'lost' || engine.state === 'recovering');
    } else if (shell.mode === 'preview') {
      previewReadout.textContent = `${pose}\nengine: ${engine.state}\n${perf()}`;
    }
    statusLine.textContent = `mode: ${shell.mode}  engine: ${engine.state}  frame: ${engine.frameIndex}`;
  }, 250);

  await applyMode(shell.mode);
  void describeMedia();

  // ---------- Test hooks ----------
  // Dev server and test builds only (VITE_TEST_HOOKS=1): statically false in a production build,
  // so the hooks module (synthetic songs / poses, fetch helpers) is not bundled.
  if (!(import.meta.env.DEV || import.meta.env.VITE_TEST_HOOKS === '1')) return;
  (window as unknown as { __app?: AppShell }).__app = shell;
  const { createTestHooks } = await import('./testHooks');
  const hooks = createTestHooks({
    shell,
    media,
    engine,
    camera,
    audioIn,
    midi,
    tickListeners,
    runRender,
    startLive,
    stopLive,
    applyMode,
    get tracker() {
      return tracker;
    },
  });
  (window as unknown as { __pp?: unknown }).__pp = hooks;
}

const EMPTY_POSE: PoseFrame = { present: false, personCount: 0, landmarks: new Float32Array(0), mask: null, sourceTimestampUs: 0, sourceWidth: 0, sourceHeight: 0 };
