import { memo, useId, useMemo, type KeyboardEvent } from 'react';
import { followTimeline, type FollowScore } from '../engine/followScore';
import { pianoPlayer } from '../engine/instances';
import { getLiveSession, useStudioStore } from '../store/useStudioStore';
import { t, useLocale } from '../i18n';

export function atTime(events: { start: number }[], time: number) {
  let left = 0,
    right = events.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (events[middle].start <= time) left = middle + 1;
    else right = middle;
  }
  return left - 1;
}

export function useScoreTimeline(score: FollowScore | undefined) {
  const midi = useStudioStore((s) => s.scoreMidi);
  const track = useStudioStore((s) => s.activeTrack);
  const take = useStudioStore((s) => s.takes.find((item) => item.id === s.activeTakeId));
  const duration = useStudioStore((s) => s.scoreDuration);
  const liveActive = useStudioStore(s => s.liveActive);
  const liveStatus = useStudioStore(s => s.liveStatus);
  const timeline = useMemo(() => {
    if (!score || !midi) return [];
    const live = liveActive && getLiveSession();
    if (live) return followTimeline(score, midi, live.committedNotes, live.getBufferHeadTime());
    if (!take || track === 'score') return followTimeline(score, midi, [], duration);
    return track === 'pianoflow_raw'
      ? followTimeline(score, midi, take.rawNotes, take.rawDuration)
      : followTimeline(score, midi, take.scoreClock ?? take.restoredNotes, take.restoredDuration);
  }, [score, midi, take, track, duration, liveActive, liveStatus]);
  return useMemo(() => {
    // Each printed bar has one set of hit areas, but can have several performed occurrences.
    const rows = new Map<number, Map<FollowScore['measures'][number], number[]>>();
    if (!liveActive) {
      timeline.forEach(({ bar, cues }, index) => {
        if (!cues.some((cue, i) => cue.right > cue.left && !bar.anchors?.[i]?.rest)) return;
        let row = rows.get(bar.row);
        if (!row) {
          row = new Map();
          rows.set(bar.row, row);
        }
        const occurrences = row.get(bar);
        if (occurrences) occurrences.push(index);
        else row.set(bar, [index]);
      });
    }
    return { timeline, rows };
  }, [timeline, liveActive]);
}

function noteKey(event: KeyboardEvent<SVGRectElement>, seek: () => void) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) seek();
    return;
  }
  const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
  if (!step) return;
  event.preventDefault();
  const node =
    step > 0 ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling;
  if (node instanceof SVGElement) node.focus();
}

export const ScoreNoteTargets = memo(function ScoreNoteTargets({
  score,
  rowIndex,
  playback,
  index,
}: {
  score: FollowScore;
  rowIndex: number;
  playback: ReturnType<typeof useScoreTimeline>;
  index?: number;
}) {
  useLocale();
  const keyboardMark = useId();
  const bars = playback.rows.get(rowIndex);
  if (!bars) return null;
  const { top, bottom } = score.rows[rowIndex];
  const { timeline } = playback;
  let first = true;
  return (
    <g role="group" aria-label={t('第 {0} 行钢琴谱', rowIndex + 1)}>
      <defs>
        <linearGradient id={keyboardMark} x2="0%" y2="100%">
          <stop offset="98%" stopOpacity="0" />
          <stop offset="98%" className="score-keyboard-ink" />
        </linearGradient>
      </defs>
      {Array.from(bars, ([bar, occurrences]) => {
        const { cues } = timeline[occurrences[0]];
        let noteNumber = 0;
        return cues.map((cue, i) => {
          if (bar.anchors?.[i]?.rest || cue.right <= cue.left) return null;
          const left = Math.max(bar.left, cue.x - 3, i ? (cues[i - 1].x + cue.x) / 2 : bar.left);
          const right = Math.min(
            bar.right,
            cue.x + 4,
            i + 1 < cues.length ? (cue.x + cues[i + 1].x) / 2 : bar.right,
          );
          if (right <= left) return null;
          noteNumber++;
          const tabIndex = first ? 0 : -1;
          first = false;
          function seek() {
            const pivot = index ?? Math.max(0, atTime(timeline, pianoPlayer.getCurrentTime()));
            // Prefer this pass in either direction. For a skipped ending, use its next
            // occurrence, or its last occurrence if all have already played.
            const target =
              occurrences.find((n) => timeline[n].pass === timeline[pivot].pass) ??
              occurrences.find((n) => n >= pivot) ??
              occurrences[occurrences.length - 1];
            useStudioStore.getState().seekTo(timeline[target].cues[i].start);
          }
          return (
            <rect
              key={cue.moment}
              className="score-note-hit"
              fill={`url(#${keyboardMark})`}
              data-seek-bar={bar.number}
              x={left}
              y={top}
              width={right - left}
              height={bottom - top}
              role="button"
              tabIndex={tabIndex}
              aria-label={t('跳到第 {0} 小节的第 {1} 个音符', bar.number, noteNumber)}
              onClick={seek}
              onKeyDown={(event) => noteKey(event, seek)}
            />
          );
        });
      })}
    </g>
  );
});
