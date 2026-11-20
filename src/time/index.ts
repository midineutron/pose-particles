// time/: FrameClock helpers, MusicalTimeSource implementations (offline manual BPM, live MIDI clock).
// Contracts live in src/core (read-only for module owners).
export { OfflineMusicalTimeSource } from './offline';
export { MIDI_PPQN, MidiClockTracker } from './midiTracker';
export type { MidiTrackerOptions, MidiTrackerState } from './midiTracker';
export { MIDI_CLOCK_BYTE, MidiClockSource, listMidiInputs, requestMidiAccess } from './midiInput';
export type { MidiInputInfo } from './midiInput';
