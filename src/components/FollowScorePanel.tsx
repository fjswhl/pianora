import { HarmonyLabels, useHarmonyLayout, type Harmony } from './HarmonyAnalysis';
import { t } from '../i18n';
import { useEffect, useMemo, useState } from 'react';
import { followTimeline, readFollowScore, type FollowScore } from '../engine/followScore';
import { pianoPlayer } from '../engine/instances';
import { getLiveSession, useStudioStore } from '../store/useStudioStore';

type HarmonyProps = { harmony: Harmony; degrees: boolean };
type Bar = ReturnType<typeof followTimeline>[number]['bar'];
type PageImage = { original: string; highlighted: string };

function atTime(events: { start: number }[], time: number) {
  let left = 0, right = events.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (events[middle].start <= time) left = middle + 1;
    else right = middle;
  }
  return left - 1;
}

function ScoreWindow({ score, images, harmony, degrees }: { score: FollowScore; images: PageImage[] } & HarmonyProps) {
  const labels = useHarmonyLayout(score, harmony);
  const isPlaying = useStudioStore(s => s.isPlaying);
  const midi = useStudioStore(s => s.scoreMidi);
  const track = useStudioStore(s => s.activeTrack);
  const take = useStudioStore(s => s.takes.find(item => item.id === s.activeTakeId));
  const scoreDuration = useStudioStore(s => s.scoreDuration);
  const liveStatus = useStudioStore(s => s.liveActive ? s.liveStatus : null);
  const timeline = useMemo(() => {
    if (!midi) return [];
    const live = liveStatus !== null && getLiveSession();
    if (live) return followTimeline(score, midi, live.committedNotes, live.getBufferHeadTime());
    if (!take || track === 'score') return followTimeline(score, midi, [], scoreDuration);
    return track === 'pianoflow_raw'
      ? followTimeline(score, midi, take.rawNotes, take.rawDuration)
      : followTimeline(score, midi, take.scoreClock ?? take.restoredNotes, take.restoredDuration);
  }, [score, midi, take, track, scoreDuration, liveStatus]);
  // Red pencil: bars where the AI pianist noticeably slows down or presses on against the score.
  const pencil = useMemo(() => {
    const marks = new Map<Bar, string>();
    if (!midi || track === 'score' || liveStatus !== null) return marks;
    const written = followTimeline(score, midi, [], scoreDuration, false);
    const span = (list: typeof timeline) => (list.at(-1)?.end ?? 0) - (list[0]?.start ?? 0);
    // Compare each bar with the take's own average pace, so the pencil shows rubato, not overall tempo.
    const pace = span(written) / Math.max(1e-3, span(timeline));
    timeline.forEach((entry, i) => {
      const plain = written[i];
      if (!plain || marks.has(entry.bar) || !pace) return;
      const ratio = (plain.end - plain.start) / Math.max(1e-3, entry.end - entry.start) / pace;
      const change = Math.round((ratio - 1) * 100);
      if (Math.abs(change) >= 15) marks.set(entry.bar, change < 0 ? `rit. ${change}%` : `accel. +${change}%`);
    });
    return marks;
  }, [score, midi, timeline, track, scoreDuration, liveStatus]);
  const [position, setPosition] = useState({ index: 0, cueIndex: -1 });
  useEffect(() => {
    let frame = 0, lastBar = -1, lastCue = -1;
    function tick() {
      const now = pianoPlayer.getCurrentTime();
      const index = Math.max(0, atTime(timeline, now));
      const cues = timeline[index]?.cues ?? [];
      const candidate = atTime(cues, now);
      const cueIndex = candidate >= 0 && now < cues[candidate].end ? candidate : -1;
      if (index !== lastBar || cueIndex !== lastCue) {
        lastBar = index;
        lastCue = cueIndex;
        setPosition({ index, cueIndex });
      }
      frame = requestAnimationFrame(tick);
    }
    tick();
    return () => cancelAnimationFrame(frame);
  }, [timeline]);
  const entry = timeline[position.index] ?? timeline[0];
  if (!entry) return <p>{t("这份乐谱没有可跟随的小节。")}</p>;
  const active = entry.bar;
  const cue = entry.cues[position.cueIndex];
  const visibleRows = entry.nextRow < 0 ? [active.row] : [active.row, entry.nextRow];
  return <>
    <p className="follow-measure">{t("第 {0} 小节", active.number)}</p>
    <div className="follow-systems" data-playing={isPlaying}>
      {visibleRows.map((rowIndex, i) => {
        const row = score.rows[rowIndex];
        const page = score.pages[row.page];
        const here = i === 0;
        const height = row.bottom - row.top;
        const width = row.right - row.left + 4;
        const harmonyBand = labels[rowIndex]?.length ? (degrees ? 4.8 : 3) : 0;
        const rowMarks = [...pencil].filter(([bar]) => bar.row === rowIndex);
        const pencilBand = rowMarks.length ? 2.8 : 0;
        const band = harmonyBand + pencilBand;
        return <svg className="follow-system" key={rowIndex} role="img"
          aria-label={t("第 {0} 行钢琴谱", rowIndex + 1)} data-row={rowIndex + 1} data-current={here}
          viewBox={`${row.left - 3} ${row.top - 0.7 - band} ${width} ${height + 1.4 + band}`}>
          <svg x={row.left-3} y={row.top-0.7} width={width} height={height+1.4}
            viewBox={`${row.left-3} ${row.top-0.7} ${width} ${height+1.4}`} overflow="hidden">
            <image href={images[row.page].original} x={page.box[0]} y={page.box[1]}
            width={page.box[2]} height={page.box[3]} />
          </svg>
          {band > 0 && <rect x={row.left-3} y={row.top-band-0.7} width={width} height={band} fill="white" />}
          {harmonyBand > 0 && <HarmonyLabels labels={labels[rowIndex]} y={row.top-1.1} right={row.right} current={here ? harmony.current : undefined} degrees={degrees} />}
          {rowMarks.length > 0 && <g className="pencil" aria-hidden="true">
            {rowMarks.map(([bar, text]) => <g key={bar.left}>
              <rect x={bar.left + 0.3} y={row.top - harmonyBand - 0.9} width={Math.max(1, bar.right - bar.left - 0.6)} height=".16" fill="var(--red)" />
              <text x={bar.left + 0.4} y={row.top - harmonyBand - 1.4}>{text}</text>
            </g>)}
          </g>}
          {here && <g className="follow-highlight" data-bar={active.number} aria-hidden="true">
            {cue && cue.right > cue.left && <g key={cue.moment} className="follow-note" data-onset={cue.moment}>
              <svg x={cue.left} y={row.top} width={cue.right - cue.left} height={height}
                viewBox={`${cue.left} ${row.top} ${cue.right - cue.left} ${height}`} overflow="hidden">
                <image href={images[row.page].highlighted} x={page.box[0]} y={page.box[1]}
                  width={page.box[2]} height={page.box[3]} />
              </svg>
            </g>}
            {cue && cue.right > cue.left && <rect className="follow-cue" x="-.9" y={row.bottom + .05}
              width="1.8" height=".44" rx=".22" fill="var(--red)" style={{ transform: `translateX(${cue.x + .45}px)` }} />}
          </g>}
        </svg>;
      })}
    </div>
  </>;
}

export function FollowScorePanel(props: HarmonyProps) {
  const load = useStudioStore(s => s.loadSheetPages);
  const [loaded, setLoaded] = useState<{ score: FollowScore; images: PageImage[]; load: typeof load }>();
  const [attempt, retry] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!load) return;
    let mounted = true;
    const images: PageImage[] = [];
    setFailed(false);
    load().then(sources => {
      if (!mounted) return;
      const score = readFollowScore(sources);
      const imageUrl = (parts: string[]) => URL.createObjectURL(new Blob(parts, { type: 'image/svg+xml' }));
      // Keep imported SVGs isolated as images. Repaint only the original engraver's noteheads,
      // preserving open noteheads, beams, fingering and both staves at every zoom.
      const ink = '<style>path,line,rect,text,polygon,polyline,ellipse,circle,use{visibility:hidden}' +
        '[data-onset] path,.vf-notehead,.vf-notehead path{visibility:visible;fill:#c8361f!important;color:#c8361f!important}</style>';
      for (const source of sources) {
        const end = source.lastIndexOf('</svg>');
        images.push({ original: imageUrl([source]), highlighted: imageUrl([source.slice(0,end), ink, source.slice(end)]) });
      }
      setLoaded({ score, images, load });
    }).catch(() => { if (mounted) setFailed(true); });
    return () => {
      mounted = false;
      for (const image of images) {
        URL.revokeObjectURL(image.original);
        URL.revokeObjectURL(image.highlighted);
      }
    };
  }, [load, attempt]);
  if (!load) return null;
  return <div className="follow-score" role="group" aria-label={t("随奏谱")}>
    {loaded?.load === load ? <ScoreWindow {...loaded} {...props} /> : failed
      ? <p role="alert">{t("随奏谱加载失败。")} <button onClick={() => retry(n => n + 1)}>{t("重试")}</button></p>
      : <p role="status">{t("正在准备随奏谱…")}</p>}
  </div>;
}
