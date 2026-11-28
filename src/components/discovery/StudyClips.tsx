import { useEffect, useRef, useState } from 'react';
import { Play, Square } from 'lucide-react';
import studies from '../../../catalog/studies.json';
import { t } from '../../i18n';
import type { MessageKey } from '../../i18n/catalog';
import { Button } from '../ui/button';

const clips = import.meta.glob<string>('../../assets/studies/*.mp3', {
  eager: true,
  import: 'default',
  query: '?url',
});
export function useStudyAudio() {
  const ref = useRef<HTMLAudioElement>(null);
  const [active, setActive] = useState('');
  const [error, setError] = useState(false);
  useEffect(() => {
    const audio = ref.current;
    return () => audio?.pause();
  }, []);
  function stop() {
    ref.current?.pause();
    setActive('');
    setError(false);
  }
  async function play(id: string) {
    const audio = ref.current;
    if (!audio) return;
    if (active === id) {
      stop();
      return;
    }
    stop();
    audio.src = clips['../../assets/studies/' + id + '.mp3'];
    setActive(id);
    try {
      await audio.play();
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      setActive('');
      setError(true);
    }
  }
  const player = (
    <>
      <audio
        ref={ref}
        preload="none"
        onEnded={() => setActive('')}
        onError={() => {
          setError(true);
          setActive('');
        }}
      />
      {error && <p role="alert">{t('片段未能播放，请再试一次。')}</p>}
    </>
  );
  return { active, play, stop, player };
}
const takes = { steady: '保持原速', lastbeat: '末拍放慢', rit: '两小节渐慢' } as const;
export function StudyClips({
  score,
  goal,
  compare,
  audio,
}: {
  score: string;
  goal?: string;
  compare: boolean;
  audio: ReturnType<typeof useStudyAudio>;
}) {
  return studies
    .filter((s) => s.score === score && (!goal || s.goals.includes(goal)) && (!compare || s.comparison))
    .map((study) => {
      const prefix = [score, study.first, study.last].join('-');
      const engraver =
        score === 'bach_invention_01'
          ? 'Jeff Covey'
          : score === 'mozart_sonata_k545_1'
            ? 'Alejandro Sierra'
            : '';
      return (
        <article className="study-clip" key={prefix}>
          <div>
            <b>{t('第 {0}–{1} 小节', study.first, study.last)}</b>
            <p>{t(study.task as MessageKey)}</p>
          </div>
          <div className="study-actions">
            {(compare ? (['steady', 'lastbeat', 'rit'] as const) : (['steady'] as const)).map((take) => {
              const id = prefix + '-' + take;
              const active = audio.active === id;
              const Icon = active ? Square : Play;
              return (
                <Button
                  variant="toggle"
                  size="sm"
                  key={id}
                  aria-pressed={active}
                  onClick={() => audio.play(id)}
                >
                  <Icon />
                  {compare ? t(takes[take]) : active ? t('停止试听') : t('试听片段')}
                </Button>
              );
            })}
          </div>
          {engraver && (
            <small className="study-credit">
              Mutopia · {engraver} ·{' '}
              <a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noreferrer">
                CC BY-SA 3.0
              </a>
            </small>
          )}
        </article>
      );
    });
}
