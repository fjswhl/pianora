import { Button } from './ui/button';
import { useScoreRangeSelection } from './scoreRangeSelection';
import { atTime, useScoreTimeline, ScoreNoteTargets } from './ScoreNoteSeek';
import { HarmonyLabels, useHarmonyLayout, type Harmony } from './HarmonyAnalysis';
import { t } from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { followTimeline, readFollowScore, type FollowScore } from '../engine/followScore';
import { pianoPlayer } from '../engine/instances';
import { useStudioStore } from '../store/useStudioStore';

type HarmonyProps = { harmony: Harmony; degrees: boolean };
type Bar = ReturnType<typeof followTimeline>[number]['bar'];
type PageImage = { original: string; highlighted: string };

function ScoreWindow({ score, images, harmony, degrees }: { score: FollowScore; images: PageImage[] } & HarmonyProps) {
  const labels = useHarmonyLayout(score, harmony);
  const isPlaying = useStudioStore(s => s.isPlaying);
  const midi = useStudioStore(s => s.scoreMidi);
  const track = useStudioStore(s => s.activeTrack);
  const scoreDuration = useStudioStore(s => s.scoreDuration);
  const liveStatus = useStudioStore(s => s.liveActive ? s.liveStatus : null);
  const playback = useScoreTimeline(score);
  const { timeline } = playback;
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
  const editable = useStudioStore(s => !s.liveActive && s.activeTrack !== 'score' &&
    !!s.takes.find(take => take.id === s.activeTakeId && take.model === 'pianoflow')?.perfState);
  const busy = useStudioStore(s => s.busy);
  const index = timeline[position.index] ? position.index : 0;
  const selection = useScoreRangeSelection(editable && !busy, index);
  const panel = useRef<HTMLDivElement>(null);
  const selectButton = useRef<HTMLButtonElement>(null);
  function clearSelection() {
    selection.clear();
    requestAnimationFrame(() => selectButton.current?.focus({ preventScroll: true }));
  }
  useEffect(() => {
    if (selection.tapMode) panel.current?.querySelector<SVGElement>('[data-occurrence]')?.focus({ preventScroll: true });
  }, [selection.tapMode]);
  const viewIndex = selection.pinned ?? index;
  const view = timeline[viewIndex];
  const entry = timeline[index];
  // A repeated printed bar can name several different model spans.
  const rowOccurrences = useMemo(() => {
    const rows = new Map<string, number[]>();
    if (editable) timeline.forEach(({bar, pass}, offset) => {
      const key = `${bar.row}/${pass}`;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key)!.push(offset);
    });
    return rows;
  }, [editable, timeline]);
  if (!entry || !view) return <p>{t("这份乐谱没有可跟随的小节。")}</p>;
  const active = entry.bar;
  const cue = entry.cues[position.cueIndex];
  const visible = view.nextRowIndex < 0 ? [viewIndex] : [viewIndex, view.nextRowIndex];
  const range = selection.range;
  const first = range ? Math.min(range.anchor, range.end) : -1;
  const last = range ? Math.max(range.anchor, range.end) : -1;
  function regenerate() {
    if (!range || busy || !editable) return;
    const start = timeline[first], end = timeline[last];
    const seed = crypto.getRandomValues(new Uint32Array(1))[0];
    void useStudioStore.getState().runMode3Inpainting(start.bar.number, end.bar.number, seed, {
      start: Number(start.scoreStart.toFixed(4)), end: Number(end.scoreEnd.toFixed(4)),
    });
  }
  return <div ref={panel} onKeyDown={event => {
    if (event.key === 'Escape' && selection.pinned !== null && !busy) {
      event.preventDefault();
      clearSelection();
    }
  }}>
    <p className="follow-measure">{editable
      ? <small>{selection.tapMode ? t('点选起止小节，也可跨行拖选') : t('点击音符定位，拖选小节可重新生成')}</small>
      : playback.rows.has(active.row) && <small>{t('点击音符可定位播放')}</small>}{t("第 {0} 小节", active.number)}</p>
    <div className="follow-systems" data-playing={isPlaying} data-editable={editable} data-picking={selection.tapMode}
      {...selection.handlers}>
      {visible.map((barIndex) => {
        const rowIndex = timeline[barIndex].bar.row;
        const row = score.rows[rowIndex];
        const page = score.pages[row.page];
        const pass = timeline[barIndex].pass;
        const here = active.row === rowIndex && entry.pass === pass;
        const height = row.bottom - row.top;
        const width = row.right - row.left + 4;
        const harmonyBand = labels[rowIndex]?.length ? (degrees ? 4.8 : 3) : 0;
        const rowMarks = [...pencil].filter(([bar]) => bar.row === rowIndex);
        const pencilBand = rowMarks.length ? 2.8 : 0;
        const band = harmonyBand + pencilBand;
        return <svg className="follow-system" key={`${rowIndex}/${pass}`} role="group"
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
          {rowOccurrences.get(`${rowIndex}/${pass}`)?.map(n => {
            const bar = timeline[n].bar;
            return <rect key={n} className="score-range-hit" data-occurrence={n}
              data-selected={n >= first && n <= last} x={bar.left} y={row.top}
              width={bar.right - bar.left} height={height}
              role={selection.tapMode ? 'button' : undefined} tabIndex={selection.tapMode ? 0 : undefined}
              aria-pressed={selection.tapMode ? n >= first && n <= last : undefined}
              aria-label={selection.tapMode ? t('第 {0} 小节', bar.number) : undefined}
              onClick={selection.tapMode && !busy ? () => selection.pick(n) : undefined}
              onKeyDown={event => {
                if (!selection.tapMode || busy || !['Enter', ' '].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) selection.pick(n);
              }} />;
          })}
          {!selection.tapMode && <ScoreNoteTargets score={score} rowIndex={rowIndex} playback={playback} index={barIndex}/>}
        </svg>;
      })}
    </div>
    {editable && <div className="range-tools">
      {range && <span className="range-summary" role="status">{t('已选第 {0}–{1} 小节（共 {2} 小节）',
        timeline[first].bar.number, timeline[last].bar.number, last-first+1)}</span>}
      {!range && !selection.tapMode && <Button ref={selectButton} size="sm" variant="secondary" disabled={busy}
        onClick={selection.begin}>{t('选择小节')}</Button>}
      {range && <Button size="sm" disabled={busy} onClick={regenerate}>{t('重新生成选区')}</Button>}
      {(range || selection.tapMode) && <Button size="sm" variant="ghost" disabled={busy}
        onClick={clearSelection}>{t('取消选择')}</Button>}
    </div>}
  </div>;
}

export function FollowScorePanel(props: HarmonyProps) {
  const takeId = useStudioStore(s => s.activeTakeId);
  const track = useStudioStore(s => s.activeTrack);
  const live = useStudioStore(s => s.liveActive);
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
    {loaded?.load === load ? <ScoreWindow key={`${takeId}/${track}/${live}`} {...loaded} {...props} /> : failed
      ? <p role="alert">{t("随奏谱加载失败。")} <button onClick={() => retry(n => n + 1)}>{t("重试")}</button></p>
      : <p role="status">{t("正在准备随奏谱…")}</p>}
  </div>;
}
