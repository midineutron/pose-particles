// live/: Live mode: device pickers, getUserMedia, Web MIDI, fullscreen, recovery, preview mode.
// Contracts live in src/core (read-only for module owners).

export { RealtimeEngine, SampleRing, type EngineConfig, type EngineOptions, type EngineState, type EngineTick, type RealtimeInputs } from './engine';
export {
  LivePoseTracker,
  LIVE_MODEL_ID,
  LIVE_MODEL_URL,
  LIVE_MODEL_SHA256,
  livePoseConfig,
  type LivePoseModel,
  type LivePoseTrackerOptions,
  type PoseTrackerStats,
  type TimestampMode,
  type TrackerPoseProvider,
} from './poseTracker';
export { CameraInput, type CameraStatus } from './camera';
export { LiveAudioInput } from './audioInput';
export * from './devices';
