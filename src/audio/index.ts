// audio/: FeatureSource implementations: offline whole-song pre-pass and live causal analyzer.
// Contracts live in src/core (read-only for module owners).
export { FFT } from './fft';
export { BAND_EDGES_HZ, FrameAnalyzer, RAW_FEATURE_COUNT, fftSizeFor } from './dsp';
export { AUTO_GAIN_WINDOW_SEC, NORM_SPECS, RollingAutoGain, normalizeTrack } from './normalize';
export {
  OfflineFeatureSource,
  analyzeAudioBuffer,
  analyzeOffline,
  computeRawFeatures,
  decodeAudioFile,
  deserializeOfflineFeatures,
  downmix,
  serializeOfflineFeatures,
} from './offline';
export type { OfflineFeatureData } from './offline';
export { LIVE_HOP_RATE, LiveFeaturePipeline } from './pipeline';
export { LiveAudioAnalyzer, LiveFeatureSource } from './live';
export type { LiveAnalyzerOptions } from './live';
