import { Radio, Square } from 'lucide-react';
import { display, t } from '../i18n';
import { useStudioStore } from '../store/useStudioStore';
import { Button } from './ui/button';
import { Slider } from './ui/slider';

export function LiveConductorControls({ playback = false }: { playback?: boolean }) {
  const active = useStudioStore(s => s.liveActive);
  const ready = useStudioStore(s => s.pianoReady && (!s.busy || s.liveActive) && !!s.scoreMidi);
  const playing = useStudioStore(s => s.isPlaying);
  const tempo = useStudioStore(s => s.liveTempo);
  const velocity = useStudioStore(s => s.liveVel);
  const status = useStudioStore(s => s.liveStatus);
  const update = useStudioStore(s => s.updateLiveControls);
  const stop = useStudioStore(s => s.stopLiveConductor);
  const prefix = playback ? 'playback-' : '';
  const tempoText = `${tempo.toFixed(2)}× · ${tempo < .9 ? t('慢板') : tempo > 1.1 ? t('急板') : t('原速')}`;
  const velText = `${velocity >= 0 ? '+' : ''}${velocity} · ${velocity < -10 ? t('柔和 pp') : velocity > 10 ? t('激昂 ff') : t('自然')}`;
  return <div className={playback ? 'live-controls playback-conductor' : 'live-controls'}
    role="group" aria-label={t('实时指挥')}>
    <div className="conductor-heading">
      <strong><Radio size={16} aria-hidden="true" />{t('实时指挥')}</strong>
      {active && <Button id={prefix+'m6StopBtn'} variant="secondary" size="sm" disabled={!playing}
        onClick={() => stop(true)}><Square size={14}/>{t('停止并保存为版本')}</Button>}
    </div>
    <div className="live-grid">
      <div>
        <div className="field-row"><label htmlFor={prefix+'liveTempoSlider'}>{t('实时速度倍率')}</label>
          <output>{tempoText}</output></div>
        <Slider id={prefix+'liveTempoSlider'} min={0.65} max={1.45} step={0.05} value={tempo}
          aria-valuetext={tempoText} disabled={!ready} className="w-full"
          onChange={event => void update(Number(event.target.value), useStudioStore.getState().liveVel)} />
      </div>
      <div>
        <div className="field-row"><label htmlFor={prefix+'liveVelSlider'}>{t('实时强弱情绪')}</label>
          <output>{velText}</output></div>
        <Slider id={prefix+'liveVelSlider'} min={-40} max={40} step={2} value={velocity}
          aria-valuetext={velText} disabled={!ready} className="w-full"
          onChange={event => void update(useStudioStore.getState().liveTempo, Number(event.target.value))} />
      </div>
    </div>
    <small aria-live={active ? 'off' : 'polite'} id={prefix+'liveStatus'} className={active ? 'status-text live' : 'status-text'}>{display(status)}</small>
  </div>;
}
