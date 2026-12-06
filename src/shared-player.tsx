import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { Button } from './components/ui/button';
import { GlassFilters } from './components/ui/glass-filters';
import { Select, SelectOption } from './components/ui/select';
import { Slider } from './components/ui/slider';
import './index.css';
import './glass.css';

const en = document.documentElement.lang === 'en';
const clock = (s: number) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

function Recording({ src }: { src: string }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState('1');
  const [failed, setFailed] = useState(false);
  return <div className="recording-player">
    <audio ref={audio} src={src} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
      onTimeUpdate={e => setPosition(e.currentTarget.currentTime)}
      onDurationChange={e => setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
      onError={() => setFailed(true)} />
    <Button aria-label={playing ? (en ? 'Pause' : '暂停') : (en ? 'Play' : '播放')} onClick={() => {
      const player = audio.current!;
      if (player.paused) {
        setFailed(false);
        void player.play().catch(() => setFailed(true));
      } else player.pause();
    }}>{playing ? <Pause /> : <Play />}</Button>
    <Slider aria-label={en ? 'Playback position' : '播放位置'} min={0} max={duration} step={0.1} value={position}
      disabled={!duration} onChange={e => {
        const seconds = e.currentTarget.valueAsNumber;
        audio.current!.currentTime = seconds;
        setPosition(seconds);
      }} />
    <span className="tn">{clock(position)} / {clock(duration)}</span>
    <div className="recording-options">
      <Button variant="secondary" size="icon" aria-label={en ? 'Mute' : '静音'} aria-pressed={muted}
        onClick={() => { audio.current!.muted = !muted; setMuted(!muted); }}>
        {muted ? <VolumeX /> : <Volume2 />}
      </Button>
      <Slider aria-label={en ? 'Volume' : '音量'} min={0} max={1} step={0.05} value={muted ? 0 : volume}
        onChange={e => {
          const next = e.currentTarget.valueAsNumber;
          audio.current!.volume = next;
          audio.current!.muted = false;
          setMuted(false);
          setVolume(next);
        }} />
      <Select value={rate} aria-label={en ? 'Playback speed' : '播放速度'} onValueChange={next => {
        audio.current!.playbackRate = Number(next);
        setRate(next);
      }}>
        {[0.5, 0.75, 1, 1.25, 1.5, 2].map(speed => <SelectOption key={speed} value={speed}>{speed}×</SelectOption>)}
      </Select>
    </div>
    {failed && <p role="alert">{en ? 'Unable to play this recording.' : '暂时无法播放此录音。'}</p>}
  </div>;
}

const link = document.querySelector<HTMLAnchorElement>('#recording[href]');
createRoot(document.getElementById('shared-controls')!).render(<><GlassFilters />{link && <Recording src={link.href} />}</>);
