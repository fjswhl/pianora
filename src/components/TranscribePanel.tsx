import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Download,
  FileAudio,
  FileMusic,
  Loader2,
  Mic,
  MonitorSpeaker,
  Music2,
  Play,
  Sparkles,
  Square,
  Upload,
  X,
} from 'lucide-react';
import { t } from '../i18n';
import { useScoreStore } from '../store/useScoreStore';
import { useStudioStore } from '../store/useStudioStore';
import { buildMidiBytes } from '../engine/transcription/midiWriter';
import { renderMusicXmlToSvgPages } from '../engine/musicXmlSheet';
import {
  abortTranscription,
  preloadTranscriberModel,
  startLiveRecordingTranscription,
  subscribeTranscriberStatus,
  supportsSystemAudioCapture,
  transcribeAudioFile,
  TRANSCRIBER_MODELS,
  type CaptureSource,
  type LiveNoteEvent,
  type LiveSessionController,
  type TranscriberModelStatus,
  type TranscriberVariant,
  type TranscriptionDoneResult,
  type TranscriptionTrackMode,
} from '../engine/transcription/client';
import { Alert, AlertDescription } from './ui/alert';
import { Badge } from './ui/badge';
import { Button, buttonVariants } from './ui/button';
import { Card } from './ui/card';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Progress } from './ui/progress';
import { Select, SelectOption } from './ui/select';

type Mode = 'upload' | 'mic';
type PreviewTab = 'sheet' | 'roll';
type RunPhase = 'idle' | 'running' | 'finishing' | 'done';

interface PreviewNote {
  index: number;
  pitch: number;
  start: number;
  end: number;
  instrument: string;
}

const LiveSvgPage = memo(function LiveSvgPage({ svg }: { svg: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const object = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    setUrl(object);
    return () => URL.revokeObjectURL(object);
  }, [svg]);
  return url ? <img src={url} alt="" className="block h-auto w-full" /> : null;
});

function fmtSec(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export default function TranscribePanel({
  onOpenStudio,
  onImported,
}: {
  onOpenStudio: () => void;
  onImported: () => void;
}) {
  const importFile = useScoreStore((s) => s.importFile);
  const openPerformanceMidi = useStudioStore((s) => s.openPerformanceMidi);

  const [mode, setMode] = useState<Mode>('upload');
  const [previewTab, setPreviewTab] = useState<PreviewTab>('sheet');
  const [phase, setPhase] = useState<RunPhase>('idle');
  const [variant, setVariant] = useState<TranscriberVariant>('small');
  const [modelStatus, setModelStatus] = useState<TranscriberModelStatus>({
    variant: 'small',
    phase: 'idle',
    progress: 0,
    message: '',
  });

  // Shared transcription settings
  const [trackMode, setTrackMode] = useState<TranscriptionTrackMode>('piano_only');
  const [autoOpenStudio, setAutoOpenStudio] = useState(true);
  const [bpmInput, setBpmInput] = useState('');
  const [timeSig, setTimeSig] = useState('4/4');
  const [metronome, setMetronome] = useState(false);

  // Upload state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [chunkProgress, setChunkProgress] = useState<{ completed: number; total: number } | null>(null);

  // Live mic / system audio state
  const [micLevel, setMicLevel] = useState(0);
  const [micElapsed, setMicElapsed] = useState(0);
  const [activeSource, setActiveSource] = useState<CaptureSource>('mic');
  const [liveStats, setLiveStats] = useState<{ processed: number; queued: number }>({
    processed: 0,
    queued: 0,
  });
  const liveCtrlRef = useRef<LiveSessionController | null>(null);
  const canSystemAudio = supportsSystemAudioCapture();

  // Results & errors
  const [result, setResult] = useState<TranscriptionDoneResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noteCountLive, setNoteCountLive] = useState(0);

  // Live piano roll canvas & incremental five-line staff state
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sheetScrollRef = useRef<HTMLDivElement | null>(null);
  const notesRef = useRef<PreviewNote[]>([]);
  const openMapRef = useRef<Map<number, PreviewNote>>(new Map());
  const frontierRef = useRef(0);
  const [liveSheetPages, setLiveSheetPages] = useState<string[]>([]);
  const [sheetRendering, setSheetRendering] = useState(false);
  const sheetBusyRef = useRef(false);
  const sheetDirtyRef = useRef(false);
  const sheetTimerRef = useRef<number | null>(null);
  const sheetGenRef = useRef(0);
  const lastRenderedCountRef = useRef(0);
  const mountedRef = useRef(true);
  const settingsRef = useRef({ trackMode, bpmInput, timeSig, previewTab, phase });
  settingsRef.current = { trackMode, bpmInput, timeSig, previewTab, phase };

  useEffect(() => {
    mountedRef.current = true;
    const unsub = subscribeTranscriberStatus(setModelStatus);
    return () => {
      mountedRef.current = false;
      if (sheetTimerRef.current !== null) {
        window.clearTimeout(sheetTimerRef.current);
        sheetTimerRef.current = null;
      }
      unsub();
    };
  }, []);

  // Abort any in-flight job on unmount
  useEffect(() => {
    return () => {
      if (liveCtrlRef.current) {
        void liveCtrlRef.current.cancel();
        liveCtrlRef.current = null;
      }
      abortTranscription();
    };
  }, []);

  const drawPreview = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Editorial paper background
    ctx.fillStyle = '#f5f4f0';
    ctx.fillRect(0, 0, w, h);

    const minPitch = 28;
    const maxPitch = 100;
    const pitchSpan = maxPitch - minPitch;
    const notes = notesRef.current;
    const maxTime = Math.max(10, frontierRef.current + 1.5);
    const viewSpan = Math.min(maxTime, 30);
    const viewStart = Math.max(0, maxTime - viewSpan);

    // Subtle horizontal C-octave grid lines
    ctx.strokeStyle = '#e7e4dd';
    ctx.lineWidth = 1;
    for (let p = 36; p <= 96; p += 12) {
      const y = h - ((p - minPitch) / pitchSpan) * h;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(w, Math.round(y) + 0.5);
      ctx.stroke();
    }

    // Vertical 5-second chunk grid lines
    const firstTick = Math.ceil(viewStart / 5) * 5;
    ctx.fillStyle = '#75726b';
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let sec = firstTick; sec < viewStart + viewSpan; sec += 5) {
      const x = ((sec - viewStart) / viewSpan) * w;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, 0);
      ctx.lineTo(Math.round(x) + 0.5, h);
      ctx.stroke();
      ctx.fillText(`${sec}s`, x + 4, 12);
    }

    // Notes (ink for piano, softer ink for secondary instruments)
    const noteH = Math.max(2.5, (h / pitchSpan) * 0.85);
    for (const n of notes) {
      if (n.end < viewStart || n.start > viewStart + viewSpan) continue;
      const x0 = ((Math.max(n.start, viewStart) - viewStart) / viewSpan) * w;
      const x1 = ((Math.min(Math.max(n.end, n.start + 0.06), viewStart + viewSpan) - viewStart) / viewSpan) * w;
      const clampedPitch = Math.max(minPitch, Math.min(maxPitch - 1, n.pitch));
      const y = h - ((clampedPitch - minPitch + 0.5) / pitchSpan) * h - noteH / 2;
      ctx.fillStyle = n.instrument === 'acoustic_piano' ? '#111111' : '#75726b';
      ctx.fillRect(x0, y, Math.max(2, x1 - x0), noteH);
    }

    // Red pencil live frontier line
    if (frontierRef.current > 0) {
      const fx = ((frontierRef.current - viewStart) / viewSpan) * w;
      ctx.strokeStyle = '#c8361f';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(fx, 0);
      ctx.lineTo(fx, h);
      ctx.stroke();
    }
  }, []);

  useEffect(() => {
    drawPreview();
    const onResize = () => drawPreview();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [drawPreview]);

  const parseSettingsFrom = (bpmStr: string, tsStr: string) => {
    const parsedBpm = bpmStr.trim() ? Number(bpmStr.trim()) : null;
    const bpm =
      parsedBpm !== null && Number.isFinite(parsedBpm) && parsedBpm >= 30 && parsedBpm <= 260
        ? Math.round(parsedBpm)
        : null;
    const [numStr, denStr] = tsStr.split('/');
    return {
      bpm,
      timeSigNum: Number(numStr) || 4,
      timeSigDen: Number(denStr) || 4,
    };
  };

  const runLiveSheetRender = useCallback(async () => {
    if (sheetBusyRef.current) {
      sheetDirtyRef.current = true;
      return;
    }
    const snapshot = notesRef.current.map((n) => ({
      instrument: n.instrument,
      pitch: n.pitch,
      start: n.start,
      end: n.end,
    }));
    if (snapshot.length < 2) return;
    if (snapshot.length === lastRenderedCountRef.current && liveSheetPages.length > 0) return;

    const gen = sheetGenRef.current;
    sheetBusyRef.current = true;
    sheetDirtyRef.current = false;
    setSheetRendering(true);
    try {
      const { trackMode: tm, bpmInput: bi, timeSig: ts } = settingsRef.current;
      const { bpm, timeSigNum, timeSigDen } = parseSettingsFrom(bi, ts);
      const { bytes } = buildMidiBytes(snapshot, {
        bpm,
        timeSigNum,
        timeSigDen,
        pianoOnly: tm !== 'multi_instrument',
      });
      const { default: MidiToMusicXML } = await import('../vendor/planetscore/MidiToMusicXML.js');
      if (!mountedRef.current || gen !== sheetGenRef.current) return;
      const xml = new MidiToMusicXML().convert(bytes.buffer, {
        title: '',
        creator: '',
        normalize: false,
        muteChannels: [9],
        autoSplit: true,
        divisions: 12,
      });
      const pages = await renderMusicXmlToSvgPages(xml);
      if (!mountedRef.current || gen !== sheetGenRef.current) return;
      lastRenderedCountRef.current = snapshot.length;
      setLiveSheetPages(pages);
      requestAnimationFrame(() => {
        const el = sheetScrollRef.current;
        if (el && settingsRef.current.phase === 'running') {
          el.scrollTop = el.scrollHeight;
        }
      });
    } catch {
      // Ignore transient engraving errors on incomplete live fragments
    } finally {
      sheetBusyRef.current = false;
      if (mountedRef.current) setSheetRendering(false);
      if (mountedRef.current && sheetDirtyRef.current && gen === sheetGenRef.current) {
        sheetDirtyRef.current = false;
        void runLiveSheetRender();
      }
    }
  }, [liveSheetPages.length]);

  const scheduleLiveSheetRender = useCallback(
    (immediate = false) => {
      if (settingsRef.current.previewTab !== 'sheet') return;
      if (notesRef.current.length < 2) return;
      if (immediate) {
        if (sheetTimerRef.current !== null) {
          window.clearTimeout(sheetTimerRef.current);
          sheetTimerRef.current = null;
        }
        void runLiveSheetRender();
        return;
      }
      if (sheetTimerRef.current !== null) return;
      sheetTimerRef.current = window.setTimeout(() => {
        sheetTimerRef.current = null;
        void runLiveSheetRender();
      }, 1200);
    },
    [runLiveSheetRender],
  );

  useEffect(() => {
    if (previewTab === 'roll') {
      drawPreview();
    } else if (notesRef.current.length >= 2) {
      scheduleLiveSheetRender(true);
    }
  }, [previewTab, drawPreview, scheduleLiveSheetRender]);

  const resetPreview = () => {
    sheetGenRef.current++;
    sheetDirtyRef.current = false;
    lastRenderedCountRef.current = 0;
    if (sheetTimerRef.current !== null) {
      window.clearTimeout(sheetTimerRef.current);
      sheetTimerRef.current = null;
    }
    notesRef.current = [];
    openMapRef.current.clear();
    frontierRef.current = 0;
    setLiveSheetPages([]);
    setSheetRendering(false);
    setNoteCountLive(0);
    setResult(null);
    setErrorMsg(null);
    drawPreview();
  };

  const handleNoteBatch = useCallback(
    (events: LiveNoteEvent[]) => {
      let added = 0;
      for (const ev of events) {
        if (ev.type === 'start' && ev.pitch !== undefined && ev.start !== undefined) {
          const note: PreviewNote = {
            index: ev.index,
            pitch: ev.pitch,
            start: ev.start,
            end: ev.start + 0.08,
            instrument: ev.instrument ?? 'acoustic_piano',
          };
          notesRef.current.push(note);
          openMapRef.current.set(ev.index, note);
          if (ev.start > frontierRef.current) frontierRef.current = ev.start;
          added++;
        } else if (ev.type === 'end' && ev.end !== undefined) {
          const open = openMapRef.current.get(ev.index);
          if (open) {
            open.end = Math.max(open.start + 0.04, ev.end);
            openMapRef.current.delete(ev.index);
          }
          if (ev.end > frontierRef.current) frontierRef.current = ev.end;
        }
      }
      if (added > 0) {
        setNoteCountLive(notesRef.current.length);
        scheduleLiveSheetRender(false);
      }
      drawPreview();
    },
    [drawPreview, scheduleLiveSheetRender],
  );

  const parseSettings = () => parseSettingsFrom(bpmInput, timeSig);

  const openResultInStudio = useCallback(
    (res: TranscriptionDoneResult) => {
      if (res.noteCount <= 0) {
        setErrorMsg(t('未识别到有效音符，请尝试切换「任意曲子转纯钢琴谱」模式或检查音频音量。'));
        return;
      }
      const cleanTitle =
        res.midiFile.name.replace(/\.mid$/i, '').replace(/[_-]+/g, ' ').trim() || t('在线扒谱');
      const takeLabel = t('{0} 扒谱', TRANSCRIBER_MODELS[res.variant].shortLabel);
      openPerformanceMidi(res.midiBytes, cleanTitle, takeLabel, undefined, {
        autoShowSheet: true,
        isTranscribed: true,
      });
      onOpenStudio();
    },
    [openPerformanceMidi, onOpenStudio],
  );

  const finishTranscription = useCallback(
    (res: TranscriptionDoneResult) => {
      setResult(res);
      setPhase('done');
      if (autoOpenStudio && res.noteCount > 0) {
        openResultInStudio(res);
      } else {
        scheduleLiveSheetRender(true);
      }
    },
    [autoOpenStudio, openResultInStudio, scheduleLiveSheetRender],
  );

  const handleStartUploadTranscribe = async () => {
    if (!selectedFile) return;
    resetPreview();
    setPhase('running');
    setChunkProgress({ completed: 0, total: 1 });
    const { bpm, timeSigNum, timeSigDen } = parseSettings();

    try {
      const res = await transcribeAudioFile(selectedFile, {
        variant,
        trackMode,
        bpm,
        timeSigNum,
        timeSigDen,
        onNotes: handleNoteBatch,
        onProgress: (completed, total) => {
          setChunkProgress({ completed, total });
          if (completed > 0) scheduleLiveSheetRender(true);
        },
      });
      finishTranscription(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('音频扒谱失败，请检查文件格式或浏览器 WebGPU 支持。'));
      setPhase('idle');
    }
  };

  const handleStartCapture = async (source: CaptureSource) => {
    resetPreview();
    setActiveSource(source);
    setMicLevel(0);
    setMicElapsed(0);
    setLiveStats({ processed: 0, queued: 0 });
    setPhase('running');
    const { bpm, timeSigNum, timeSigDen } = parseSettings();

    try {
      const ctrl = await startLiveRecordingTranscription({
        variant,
        source,
        trackMode,
        bpm,
        timeSigNum,
        timeSigDen,
        metronomeEnabled: source === 'mic' && metronome,
        onLevel: setMicLevel,
        onElapsed: setMicElapsed,
        onExternalStop: () => {
          void handleStopMic();
        },
        onNotes: handleNoteBatch,
        onLiveProgress: (processed, queued) => {
          setLiveStats({ processed, queued });
          if (processed > 0) scheduleLiveSheetRender(true);
        },
      });
      liveCtrlRef.current = ctrl;
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : source === 'system'
            ? t('无法内录标签页/系统声音，请确认已勾选「共享音频」。')
            : t('无法启动麦克风录音，请确认已授予麦克风权限。'),
      );
      setPhase('idle');
    }
  };

  const handleStopMic = async () => {
    const ctrl = liveCtrlRef.current;
    if (!ctrl) return;
    liveCtrlRef.current = null;
    setPhase('finishing');
    setMicLevel(0);
    try {
      const res = await ctrl.stopAndFinish();
      finishTranscription(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('实时录音扒谱失败。'));
      setPhase('idle');
    }
  };

  const handleCancel = async () => {
    if (liveCtrlRef.current) {
      await liveCtrlRef.current.cancel();
      liveCtrlRef.current = null;
    } else {
      abortTranscription();
    }
    setPhase('idle');
    setMicLevel(0);
    setChunkProgress(null);
  };

  const handleOpenInStudio = () => {
    if (!result) return;
    openResultInStudio(result);
  };

  const handleImportToPianora = async () => {
    if (!result) return;
    const ok = await importFile(result.midiFile);
    if (ok) onImported();
  };

  const handleDownloadMidi = () => {
    if (!result) return;
    const blob = new Blob([result.midiBytes], { type: 'audio/midi' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = result.midiFile.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const busy = phase === 'running' || phase === 'finishing';
  const selectedModel = TRANSCRIBER_MODELS[variant];
  const selectedModelReady = modelStatus.phase === 'ready' && modelStatus.variant === variant;
  const selectedModelLoading = modelStatus.phase === 'loading' && modelStatus.variant === variant;
  const selectedModelError = modelStatus.phase === 'error' && modelStatus.variant === variant;
  const progressPct =
    modelStatus.phase === 'loading'
      ? Math.round(modelStatus.progress * 100)
      : chunkProgress && chunkProgress.total > 0
        ? Math.round((chunkProgress.completed / chunkProgress.total) * 100)
        : 0;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-5 pb-10">
      <div className="page-title">
        <div>
          <h1>{t('在线扒谱')}</h1>
          <p>{t('上传钢琴录音或实时麦克风录音，100% 本地 WebGPU 离线转 MIDI，并一键生成五线谱与 AI 演奏。')}</p>
        </div>
        <div className="seg seg-sm" role="tablist" aria-label={t('扒谱方式')}>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'upload'}
            aria-pressed={mode === 'upload'}
            disabled={busy}
            onClick={() => setMode('upload')}
          >
            <Upload size={14} className="mr-1.5 inline" />
            {t('上传音频 / 录屏')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'mic'}
            aria-pressed={mode === 'mic'}
            disabled={busy}
            onClick={() => setMode('mic')}
          >
            <Mic size={14} className="mr-1.5 inline" />
            {t('实时录音')}
          </button>
        </div>
      </div>

      {/* Model readiness & preload strip */}
      <Card className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 text-sm">
          <span
            className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
            style={{
              backgroundColor: selectedModelReady
                ? '#111111'
                : selectedModelError
                  ? '#c8361f'
                  : '#75726b',
            }}
          />
          <span className="min-w-0 break-words leading-snug text-ink-2">
            {selectedModelReady
              ? t(
                  '离线扒谱模型已就绪（{0} · {1} · {2} MB）',
                  modelStatus.adapter ?? 'WebGPU',
                  selectedModel.shortLabel,
                  selectedModel.sizeMb,
                )
              : modelStatus.phase === 'loading'
                ? modelStatus.message
                : selectedModelError
                  ? modelStatus.message
                  : t(
                      '{0}（{1} MB）· 首次使用自动下载并缓存到本地',
                      selectedModel.label,
                      selectedModel.sizeMb,
                    )}
          </span>
        </div>
        {!selectedModelReady && modelStatus.phase !== 'loading' && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => preloadTranscriberModel(variant)}
          >
            <Sparkles size={14} />
            {t('提前预载模型')}
          </Button>
        )}
        {(selectedModelLoading || modelStatus.phase === 'loading') && (
          <div className="w-40">
            <Progress value={Math.round(modelStatus.progress * 100)} />
          </div>
        )}
        {selectedModelReady && (
          <Badge variant="secondary">{t('100% 本地离线')}</Badge>
        )}
      </Card>

      {errorMsg && (
        <Alert variant="destructive">
          <AlertDescription>{errorMsg}</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* Left: Input & Live Piano Roll Preview */}
        <Card className="flex flex-col gap-4 p-5">
          {mode === 'upload' ? (
            <div
              className={`flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-8 text-center transition-colors ${
                dragging ? 'border-foreground bg-secondary/70' : 'border-border bg-background/60'
              }`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const f = e.dataTransfer.files?.[0];
                if (f) {
                  setSelectedFile(f);
                  resetPreview();
                  setPhase('idle');
                }
              }}
            >
              <FileAudio size={28} className="text-ink-3" />
              {selectedFile ? (
                <div className="flex flex-col items-center gap-1">
                  <p className="m-0 font-medium text-foreground">{selectedFile.name}</p>
                  <p className="m-0 text-xs text-muted-foreground">
                    {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB
                  </p>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-1">
                  <p className="m-0 text-sm font-medium text-foreground">
                    {t('拖入钢琴录音或手机录屏视频，点击选择文件')}
                  </p>
                  <p className="m-0 text-xs text-muted-foreground">
                    {t('支持 MP3 / WAV / OGG / M4A / FLAC 以及 MP4 / MOV 录屏视频（自动提取音轨，绝不上传服务器）')}
                  </p>
                </div>
              )}

              <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
                <label className={buttonVariants({ variant: selectedFile ? 'outline' : 'default' })}>
                  <Upload size={15} />
                  {selectedFile ? t('更换文件') : t('选择音频 / 录屏')}
                  <input
                    type="file"
                    accept="audio/*,video/*,.mp3,.wav,.ogg,.oga,.m4a,.aac,.flac,.opus,.mp4,.mov,.webm,.mkv"
                    className="sr-only"
                    disabled={busy}
                    onChange={(e) => {
                      const f = e.currentTarget.files?.[0];
                      e.currentTarget.value = '';
                      if (f) {
                        setSelectedFile(f);
                        resetPreview();
                        setPhase('idle');
                      }
                    }}
                  />
                </label>

                {selectedFile && !busy && (
                  <Button type="button" onClick={handleStartUploadTranscribe}>
                    <AudioLines size={15} />
                    {t('开始本地扒谱')}
                  </Button>
                )}

                {busy && (
                  <Button type="button" variant="outline" onClick={handleCancel}>
                    <X size={15} />
                    {t('取消')}
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-4 rounded-xl border border-border bg-background/60 px-6 py-7 text-center">
              <div className="flex items-center gap-2.5">
                {phase === 'running' && (
                  <span
                    className="inline-block h-3 w-3 animate-pulse rounded-full"
                    style={{ backgroundColor: '#c8361f' }}
                  />
                )}
                <span className="font-mono text-2xl font-semibold tracking-tight text-foreground">
                  {fmtSec(micElapsed)}
                </span>
              </div>

              {/* Live RMS input level bar */}
              <div className="h-2.5 w-full max-w-sm overflow-hidden rounded-full bg-secondary">
                <div
                  className="h-full rounded-full transition-[width] duration-75"
                  style={{
                    width: `${Math.round(micLevel * 100)}%`,
                    backgroundColor: micLevel > 0.85 ? '#c8361f' : '#111111',
                  }}
                />
              </div>

              <p className="m-0 text-xs text-muted-foreground">
                {phase === 'running'
                  ? activeSource === 'system'
                    ? t('正在无损内录标签页 / 系统声音（每 5 秒自动识别一段）· 已完成 {0} 段 / 队列 {1} 段', liveStats.processed, liveStats.queued)
                    : t('麦克风录音中（已关闭人声降噪，每 5 秒自动识别一段）· 已完成 {0} 段 / 队列 {1} 段', liveStats.processed, liveStats.queued)
                  : phase === 'finishing'
                    ? t('正在完成最后一段尾音识别并生成 MIDI…')
                    : canSystemAudio
                      ? t('支持麦克风直录真钢/电钢，或在电脑浏览器中直接内录网页标签页/系统播放的钢琴声')
                      : t('点击开始麦克风录音。如需无损内录手机播放的音乐，请先用系统录屏录下，再切回「上传音频 / 录屏」直接从相册选择视频。')}
              </p>

              <div className="flex flex-wrap items-center justify-center gap-2.5">
                {phase !== 'running' && phase !== 'finishing' ? (
                  <>
                    <Button type="button" onClick={() => handleStartCapture('mic')}>
                      <Mic size={15} />
                      {t('开始麦克风录音')}
                    </Button>
                    {canSystemAudio && (
                      <Button type="button" variant="outline" onClick={() => handleStartCapture('system')}>
                        <MonitorSpeaker size={15} />
                        {t('内录标签页 / 系统声音')}
                      </Button>
                    )}
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      disabled={phase === 'finishing'}
                      onClick={handleStopMic}
                      style={{ backgroundColor: '#c8361f', color: '#ffffff' }}
                    >
                      {phase === 'finishing' ? <Loader2 size={15} className="animate-spin" /> : <Square size={14} />}
                      {phase === 'finishing' ? t('正在收尾…') : t('停止并生成乐谱')}
                    </Button>
                    <Button type="button" variant="outline" onClick={handleCancel}>
                      <X size={15} />
                      {t('放弃本次录音')}
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Progress strip for file transcription */}
          {mode === 'upload' && busy && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {modelStatus.phase === 'loading'
                    ? modelStatus.message
                    : chunkProgress
                      ? t('本地 WebGPU 识别中：{0} / {1} 段（已检出 {2} 个音符）', chunkProgress.completed, chunkProgress.total, noteCountLive)
                      : t('正在解码音频…')}
                </span>
                <span className="font-mono">{progressPct}%</span>
              </div>
              <Progress value={progressPct} />
            </div>
          )}

          {/* Live Five-Line Staff & Piano Roll Preview */}
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <div className="seg seg-sm" role="tablist" aria-label={t('实时预览视图')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewTab === 'sheet'}
                  aria-pressed={previewTab === 'sheet'}
                  onClick={() => setPreviewTab('sheet')}
                >
                  <FileMusic size={13} className="mr-1 inline" />
                  {t('实时五线谱')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewTab === 'roll'}
                  aria-pressed={previewTab === 'roll'}
                  onClick={() => setPreviewTab('roll')}
                >
                  <AudioLines size={13} className="mr-1 inline" />
                  {t('钢琴卷帘')}
                </button>
              </div>
              <span className="font-mono">
                {sheetRendering && previewTab === 'sheet' ? `${t('排谱中…')} · ` : ''}
                {t('{0} 个音符', noteCountLive)}
                {result ? ` · ${result.elapsedSec.toFixed(1)}s · ${result.bpm} BPM` : ''}
              </span>
            </div>

            {previewTab === 'sheet' ? (
              <div
                ref={sheetScrollRef}
                aria-label={t('实时扒谱五线谱预览')}
                className="max-h-[420px] min-h-[220px] overflow-y-auto rounded-lg border border-border bg-white p-3"
              >
                {liveSheetPages.length > 0 ? (
                  <div className="flex flex-col gap-3">
                    {liveSheetPages.map((svg, idx) => (
                      <div key={idx} className="overflow-hidden rounded border border-border/50 bg-white">
                        <LiveSvgPage svg={svg} />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex h-[196px] flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
                    {sheetRendering || busy ? (
                      <>
                        <Loader2 size={18} className="animate-spin text-ink-3" />
                        <span>{t('正在识别音符，每段完成后实时排印分左右手五线谱…')}</span>
                      </>
                    ) : (
                      <>
                        <FileMusic size={22} className="text-ink-3" />
                        <span>{t('开始扒谱或录音后，这里将实时展示分左右手五线谱')}</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="overflow-hidden rounded-lg border border-border">
                <canvas
                  ref={canvasRef}
                  aria-label={t('实时扒谱钢琴卷帘预览')}
                  className="block h-[220px] w-full"
                />
              </div>
            )}
          </div>

          {/* Result Action Bar */}
          {result && phase === 'done' && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-secondary/50 px-4 py-3.5">
              <div className="flex flex-col gap-0.5 text-sm">
                <span className="font-semibold text-foreground">
                  {t('扒谱完成：{0} 个音符 · 估算速度 {1} BPM', result.noteCount, result.bpm)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t(
                    '耗时 {0} 秒（{1} · {2}）· 可直接进入演奏室实时随奏五线谱，或前往乐谱编辑用 AI 润色力度与踏板',
                    result.elapsedSec.toFixed(1),
                    TRANSCRIBER_MODELS[result.variant].shortLabel,
                    result.adapter,
                  )}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" onClick={handleOpenInStudio}>
                  <Play size={15} />
                  {t('直接进入演奏室（五线谱 & 试听）')}
                </Button>
                <Button type="button" variant="outline" onClick={handleImportToPianora}>
                  <Music2 size={15} />
                  {t('去乐谱编辑（AI 润色）')}
                </Button>
                <Button type="button" variant="outline" onClick={handleDownloadMidi}>
                  <Download size={15} />
                  {t('下载 MIDI')}
                </Button>
              </div>
            </div>
          )}
        </Card>

        {/* Right: Settings & Tips Sidebar */}
        <Card className="flex flex-col gap-4 p-5">
          <h2 className="panel-title" style={{ marginBottom: 0 }}>
            {t('扒谱设置')}
          </h2>

          <div className="field">
            <Label htmlFor="transcribeModel">{t('扒谱模型')}</Label>
            <Select
              id="transcribeModel"
              wrapperClassName="w-full"
              disabled={busy || modelStatus.phase === 'loading'}
              value={variant}
              onValueChange={(next) => setVariant(next as TranscriberVariant)}
            >
              <SelectOption value="small">{t('Small Q4（58 MB · 默认/手机推荐）')}</SelectOption>
              <SelectOption value="medium">{t('Medium Q4（168 MB · 增强版/建议电脑端）')}</SelectOption>
            </Select>
            <span className="text-xs text-muted-foreground">
              {variant === 'medium'
                ? t('3 倍参数量（307M），复杂和声与多乐器更稳，推理约慢 2–3 倍')
                : t('独奏钢琴高精度且速度快，手机与集显均可流畅运行')}
            </span>
          </div>

          <div className="field">
            <Label htmlFor="transcribeTrackMode">{t('扒谱声部')}</Label>
            <Select
              id="transcribeTrackMode"
              wrapperClassName="w-full"
              disabled={busy}
              value={trackMode}
              onValueChange={(next) => setTrackMode(next as TranscriptionTrackMode)}
            >
              <SelectOption value="piano_only">{t('仅识别钢琴（钢琴录音推荐）')}</SelectOption>
              <SelectOption value="all_to_piano">{t('任意曲子转纯钢琴谱（全乐器缩谱）')}</SelectOption>
              <SelectOption value="multi_instrument">{t('保留多乐器分轨 MIDI')}</SelectOption>
            </Select>
            <span className="text-xs text-muted-foreground">
              {trackMode === 'all_to_piano'
                ? t('将人声、弦乐、吉他、贝斯等全部有音高乐器自动缩谱合并为纯钢琴大谱表（搭配 Medium Q4 更佳）')
                : trackMode === 'multi_instrument'
                  ? t('保留各乐器分轨并在演奏室用全乐器 GM 合奏回放（含人声/弦乐/吉他/鼓组）')
                  : t('专注钢琴独奏/伴奏，排除其他乐器与鼓点误判，速度更快')}
            </span>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <Label>{t('扒谱后自动进入演奏室')}</Label>
              <span className="text-xs text-muted-foreground">
                {t('跳过 AI 演奏模型，直接展开随奏五线谱并试听')}
              </span>
            </div>
            <Checkbox checked={autoOpenStudio} onChange={(next) => !busy && setAutoOpenStudio(next)} />
          </div>

          <div className="field">
            <Label htmlFor="transcribeBpm">{t('目标速度 BPM（留空自动估算）')}</Label>
            <Input
              id="transcribeBpm"
              type="number"
              min={30}
              max={260}
              disabled={busy}
              placeholder={t('自动估算（如 96）')}
              value={bpmInput}
              onChange={(e) => setBpmInput(e.target.value)}
            />
          </div>

          <div className="field">
            <Label htmlFor="transcribeTimeSig">{t('拍号（用于五线谱分小节）')}</Label>
            <Select
              id="transcribeTimeSig"
              wrapperClassName="w-full"
              disabled={busy}
              value={timeSig}
              onValueChange={setTimeSig}
            >
              <SelectOption value="4/4">4/4</SelectOption>
              <SelectOption value="3/4">3/4</SelectOption>
              <SelectOption value="6/8">6/8</SelectOption>
              <SelectOption value="2/4">2/4</SelectOption>
            </Select>
          </div>

          {mode === 'mic' && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/60 px-3 py-2.5">
              <div className="flex flex-col gap-0.5">
                <Label>{t('录音节拍器')}</Label>
                <span className="text-xs text-muted-foreground">
                  {t('按上方 BPM 打拍（默认 100），五线谱小节更工整')}
                </span>
              </div>
              <Checkbox checked={metronome} onChange={(next) => !busy && setMetronome(next)} />
            </div>
          )}

          <div className="mt-auto rounded-lg bg-secondary/70 p-3.5 text-xs leading-relaxed text-ink-2">
            <p className="m-0 mb-1.5 font-semibold text-foreground">{t('直达演奏室 · 无缝联动')}</p>
            <p className="m-0">
              {t('扒谱完成后可直接进入演奏室，免去等待 AI 演奏模型，立即观看分左右手随奏五线谱并切换真钢音色试听；如需进一步用 PianoFlow AI 补全强弱与踏板，也可随时前往「乐谱编辑」。')}
            </p>
          </div>
        </Card>
      </div>
    </div>
  );
}
