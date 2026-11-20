/**
 * Web MIDI wiring for the live MusicalTimeSource. Thin boundary around the
 * pure MidiClockTracker: forwards 0xF8 event timestamps, and reads
 * performance.now() (same time domain as MIDIMessageEvent.timeStamp) when a
 * frame queries it. MIDI transport, notes and CC are ignored (out of scope).
 */
import type { FrameClock } from '../core/clock';
import type { MusicalTime, MusicalTimeSource } from '../core/musical';
import { MidiClockTracker } from './midiTracker';
import type { MidiTrackerOptions, MidiTrackerState } from './midiTracker';

export const MIDI_CLOCK_BYTE = 0xf8;

export interface MidiInputInfo {
  readonly id: string;
  readonly name: string;
  readonly manufacturer: string;
}

/** Ask for Web MIDI (no sysex). Rejects if unsupported or denied. */
export async function requestMidiAccess(): Promise<MIDIAccess> {
  if (!navigator.requestMIDIAccess) throw new Error('Web MIDI is not supported in this browser');
  return navigator.requestMIDIAccess({ sysex: false });
}

export function listMidiInputs(access: MIDIAccess): MidiInputInfo[] {
  const out: MidiInputInfo[] = [];
  access.inputs.forEach((i) => out.push({ id: i.id, name: i.name ?? i.id, manufacturer: i.manufacturer ?? '' }));
  return out;
}

export class MidiClockSource implements MusicalTimeSource {
  readonly tracker: MidiClockTracker;
  private input: MIDIInput | null = null;
  private readonly now: () => number;
  private readonly onMessage = (e: MIDIMessageEvent) => {
    if (e.data && e.data[0] === MIDI_CLOCK_BYTE) this.tracker.tick(e.timeStamp);
  };

  /** `now` must share the MIDI event timestamp domain; injectable for tests. */
  constructor(opts: MidiTrackerOptions & { now?: () => number } = {}) {
    this.tracker = new MidiClockTracker(opts);
    this.now = opts.now ?? (() => performance.now());
  }

  /** Listen to one input (detaches the previous one). Pass null to detach. */
  attach(input: MIDIInput | null): void {
    if (this.input) this.input.removeEventListener('midimessage', this.onMessage);
    this.input = input;
    if (input) {
      input.addEventListener('midimessage', this.onMessage);
      void input.open();
    }
  }

  get inputId(): string | null {
    return this.input?.id ?? null;
  }

  /** Downbeat key: the next frame gets barPhase 0. */
  resetDownbeat(): void {
    this.tracker.resetDownbeat();
  }

  state(): MidiTrackerState {
    return this.tracker.state(this.now());
  }

  /** Live: the clock is ignored; musical time is taken at the current MIDI-domain time. */
  at(_clock?: FrameClock): MusicalTime {
    return this.tracker.query(this.now());
  }

  dispose(): void {
    this.attach(null);
  }
}
