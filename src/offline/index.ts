// offline/: Offline render: A/V offset, frame-stepped decode, WebCodecs encode, MP4 mux streamed to disk.
// Contracts live in src/core (read-only for module owners).
export { OUTPUT_PRESETS, avcCodecString, avcLevelFor, defaultVideoBitrate, type OutputPreset } from './codec';
export { FrameStepper, type StepperSource } from './frameStepper';
export { Mp4EncoderSink, type Mp4SinkOptions } from './mp4Sink';
export { decodeSong, pcmFromChannels, planarSlice, type SongPcm } from './pcm';
export { renderOffline, type OfflineRenderOptions, type RenderProgress, type RenderResult } from './render';
export { fileHandleTarget, memoryTarget, opfsFile, pickSaveFile, type RenderTarget } from './targets';
export { loopPosition, offsetMsToUs, secToUs, sourceTimeUs, type LoopPosition, type VideoEndMode } from './timing';
export { VideoFrameSource, videoFrameStats, type SourceFrame } from './videoSource';
