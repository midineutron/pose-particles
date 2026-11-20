/** Dev page: pick a MIDI input, show smoothed BPM, phase, status; space = downbeat reset. */
import { makeFrameClock } from '../src/core/clock';
import { MidiClockSource, listMidiInputs, requestMidiAccess } from '../src/time/midiInput';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const source = new MidiClockSource();
let frame = 0;

async function init(): Promise<void> {
  let access: MIDIAccess;
  try {
    access = await requestMidiAccess();
  } catch (e) {
    $('err').textContent = String(e);
    return;
  }
  const sel = $<HTMLSelectElement>('inputs');
  const refresh = () => {
    const cur = sel.value;
    sel.innerHTML = '<option value="">(none)</option>' +
      listMidiInputs(access).map((i) => `<option value="${i.id}">${i.name}${i.manufacturer ? ` (${i.manufacturer})` : ''}</option>`).join('');
    sel.value = cur;
  };
  refresh();
  access.onstatechange = refresh;
  sel.onchange = () => source.attach(access.inputs.get(sel.value) ?? null);
}

function loop(): void {
  const m = source.at(makeFrameClock(frame++, 60));
  const st = source.state();
  $('bpm').textContent = st.status === 'none' ? '---' : m.bpm.toFixed(2);
  const s = $('status');
  s.textContent = m.status;
  s.className = m.status;
  $('warn').textContent = st.warning ? 'WARNING: clock lost, holding last BPM' : '';
  $('drifts').textContent = String(st.drifts);
  $('ticks').textContent = String(st.ticks);
  $('beatPhase').style.width = `${m.beatPhase * 100}%`;
  $('barPhase').style.width = `${m.barPhase * 100}%`;
  const beatInBar = Math.floor(m.barPhase * m.beatsPerBar);
  $('beats').querySelectorAll('span').forEach((el, i) => el.classList.toggle('on', i === beatInBar && m.status !== 'none'));
  requestAnimationFrame(loop);
}

window.addEventListener('keydown', (e) => {
  if (e.code === 'Space') {
    e.preventDefault();
    source.resetDownbeat();
  }
});
$('reset').onclick = () => source.resetDownbeat();
void init();
loop();
