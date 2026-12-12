import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Midi } from '@tonejs/midi';
import {
  ArrowUpRight,
  AudioLines,
  Download,
  FileAudio,
  FileCode2,
  FileMusic,
  Loader2,
  Mic,
  MonitorSpeaker,
  Pause,
  Play,
  Printer,
  Sparkles,
  Square,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { t, display } from '../i18n';
import { useScoreStore } from '../store/useScoreStore';
import { useStudioStore } from '../store/useStudioStore';
import { pianoPlayer } from '../engine/instances';
import { DEFAULT_TIMBRE_ID, GM_TIMBRE_ID } from '../engine/pianoAudio';
import { withSustain } from '../engine/performance/playback';
import type { SimpleNote } from '../engine/arpeggio';
import { buildMidiBytes } from '../engine/transcription/midiWriter';
import { renderMusicXmlToSvgPages } from '../engine/musicXmlSheet';
import { convertMidiToMusicXml } from '../engine/midiToMusicXml';
import {
  abortTranscription,
  decodeAudioFileTo16k,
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
import { Slider } from './ui/slider';

type Mode = 'upload' | 'mic';
type PreviewTab = 'sheet' | 'roll';
type RunPhase = 'idle' | 'running' | 'finishing' | 'done';
type ListenSource = 'synth' | 'original' | 'mix';

interface PreviewNote {
  index: number;
  pitch: number;
  start: number;
  end: number;
  instrument: string;
}

interface SessionItem {
  id: string;
  title: string;
  result: TranscriptionDoneResult;
  trackMode: TranscriptionTrackMode;
  notes: PreviewNote[];
  playableNotes: SimpleNote[];
  durationSec: number;
  isMultiInstrument: boolean;
  originalUrl: string | null;
  sheetPages: string[];
  musicXml: string | null;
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
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function parseMidiToPlayable(bytes: Uint8Array<ArrayBuffer>): {
  notes: SimpleNote[];
  durationSec: number;
  isMultiInstrument: boolean;
} {
  const midi = new Midi(bytes);
  const isMultiInstrument = midi.tracks.some(
    (track) => track.notes.length > 0 && (track.channel === 9 || (track.instrument?.number ?? 0) !== 0),
  );
  const notes = midi.tracks
    .filter((track) => track.notes.length > 0 && (isMultiInstrument || track.channel !== 9))
    .flatMap((track) => {
      const ch = track.channel;
      const prog = ch === 9 ? 0 : (track.instrument?.number ?? 0);
      const strikes = track.notes.map((n) => ({
        p: n.midi,
        s: n.time,
        d: n.duration,
        v: Math.round(n.velocity * 127),
        ...(isMultiInstrument ? { ch, prog } : {}),
      }));
      const pedal =
        ch === 9
          ? []
          : (track.controlChanges[64] ?? []).map((cc) => ({
              number: 64 as const,
              time: cc.time,
              value: Math.round(cc.value * 127),
            }));
      return withSustain(strikes, pedal);
    })
    .sort((a, b) => a.s - b.s);
  const durationSec = notes.reduce((mx, n) => Math.max(mx, n.s + n.d), 0);
  return { notes, durationSec, isMultiInstrument };
}

function computeWaveformPeaks(pcm: Float32Array, buckets = 120): Float32Array {
  const peaks = new Float32Array(buckets);
  const step = Math.max(1, Math.floor(pcm.length / buckets));
  let maxVal = 0.001;
  for (let b = 0; b < buckets; b++) {
    const s0 = b * step;
    const s1 = Math.min(pcm.length, s0 + step);
    let pk = 0;
    for (let i = s0; i < s1; i += 4) {
      const a = Math.abs(pcm[i]);
      if (a > pk) pk = a;
    }
    peaks[b] = pk;
    if (pk > maxVal) maxVal = pk;
  }
  for (let b = 0; b < buckets; b++) peaks[b] /= maxVal;
  return peaks;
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
  const switchTimbre = useStudioStore((s) => s.switchTimbre);
  const pianoReady = useStudioStore((s) => s.pianoReady);
  const pianoLoading = useStudioStore((s) => s.pianoLoading);
  const pianoStatus = useStudioStore((s) => s.pianoStatus);
  const activeTimbreId = useStudioStore((s) => s.activeTimbreId);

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

  // Transcription settings
  const [trackMode, setTrackMode] = useState<TranscriptionTrackMode>('piano_only');
  const [autoOpenStudio, setAutoOpenStudio] = useState(false);
  const [bpmInput, setBpmInput] = useState('');
  const [timeSig, setTimeSig] = useState('4/4');
  const [metronome, setMetronome] = useState(false);

  // Upload & waveform state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedFileUrl, setSelectedFileUrl] = useState<string | null>(null);
  const [fileDurationSec, setFileDurationSec] = useState<number | null>(null);
  const [wavePeaks, setWavePeaks] = useState<Float32Array | null>(null);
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

  // Results, session history & built-in A/B playback
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noteCountLive, setNoteCountLive] = useState(0);
  const [exportingWav, setExportingWav] = useState(false);

  // Built-in playback state (Synth / Original / Mix)
  const [listenSource, setListenSource] = useState<ListenSource>('synth');
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const origAudioRef = useRef<HTMLAudioElement | null>(null);
  const playheadRef = useRef(0);
  const isPlayingRef = useRef(false);
  isPlayingRef.current = isPlaying;

  // Canvases & live staff engraving refs
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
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
  const ownedUrlsRef = useRef<Set<string>>(new Set());
  const settingsRef = useRef({ trackMode, bpmInput, timeSig, previewTab, phase });
  settingsRef.current = { trackMode, bpmInput, timeSig, previewTab, phase };

  const stopLocalPlayback = useCallback((resetZero = false) => {
    pianoPlayer.stop(resetZero);
    const el = origAudioRef.current;
    if (el) {
      el.pause();
      if (resetZero) el.currentTime = 0;
    }
    setIsPlaying(false);
    if (resetZero) {
      playheadRef.current = 0;
      setPlayheadSec(0);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const unsub = subscribeTranscriberStatus(setModelStatus);
    return () => {
      mountedRef.current = false;
      if (sheetTimerRef.current !== null) {
        window.clearTimeout(sheetTimerRef.current);
        sheetTimerRef.current = null;
      }
      if (liveCtrlRef.current) {
        void liveCtrlRef.current.cancel();
        liveCtrlRef.current = null;
      }
      abortTranscription();
      pianoPlayer.stop(false);
      origAudioRef.current?.pause();
      for (const u of ownedUrlsRef.current) URL.revokeObjectURL(u);
      ownedUrlsRef.current.clear();
      unsub();
    };
  }, []);

  // Draw decoded upload waveform preview
  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas || !wavePeaks) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const n = wavePeaks.length;
    const gap = 2;
    const barW = Math.max(1.5, (w - gap * (n - 1)) / n);
    const mid = h / 2;
    ctx.fillStyle = '#141311';
    for (let i = 0; i < n; i++) {
      const amp = Math.max(3, wavePeaks[i] * (h - 8));
      const x = i * (barW + gap);
      ctx.globalAlpha = 0.25 + wavePeaks[i] * 0.65;
      ctx.fillRect(x, mid - amp / 2, barW, amp);
    }
    ctx.globalAlpha = 1;
  }, [wavePeaks]);

  // Draw piano roll canvas (live during transcription, scrubbable with red playhead when done)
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

    ctx.fillStyle = '#faf9f5';
    ctx.fillRect(0, 0, w, h);

    const minPitch = 28;
    const maxPitch = 100;
    const pitchSpan = maxPitch - minPitch;
    const notes = notesRef.current;
    const totalDur = Math.max(10, frontierRef.current + 1.0);
    const isRunningNow = settingsRef.current.phase === 'running';
    const viewSpan = isRunningNow ? Math.min(totalDur, 30) : totalDur;
    const viewStart = isRunningNow ? Math.max(0, totalDur - viewSpan) : 0;

    // Subtle C-octave lines
    ctx.strokeStyle = '#ebe7de';
    ctx.lineWidth = 1;
    for (let p = 36; p <= 96; p += 12) {
      const y = h - ((p - minPitch) / pitchSpan) * h;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(w, Math.round(y) + 0.5);
      ctx.stroke();
    }

    // Vertical time ticks (every 5s)
    const tickStep = viewSpan > 60 ? 15 : viewSpan > 30 ? 10 : 5;
    const firstTick = Math.ceil(viewStart / tickStep) * tickStep;
    ctx.fillStyle = '#78746c';
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let sec = firstTick; sec < viewStart + viewSpan; sec += tickStep) {
      const x = ((sec - viewStart) / viewSpan) * w;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, 0);
      ctx.lineTo(Math.round(x) + 0.5, h);
      ctx.stroke();
      ctx.fillText(`${sec}s`, x + 4, 12);
    }

    // Notes
    const noteH = Math.max(2.5, (h / pitchSpan) * 0.86);
    for (const n of notes) {
      if (n.end < viewStart || n.start > viewStart + viewSpan) continue;
      const x0 = ((Math.max(n.start, viewStart) - viewStart) / viewSpan) * w;
      const x1 = ((Math.min(Math.max(n.end, n.start + 0.06), viewStart + viewSpan) - viewStart) / viewSpan) * w;
      const clampedPitch = Math.max(minPitch, Math.min(maxPitch - 1, n.pitch));
      const y = h - ((clampedPitch - minPitch + 0.5) / pitchSpan) * h - noteH / 2;
      const active = !isRunningNow && playheadRef.current >= n.start && playheadRef.current <= n.end;
      ctx.fillStyle = active ? '#c8361f' : n.instrument === 'acoustic_piano' ? '#141311' : '#78746c';
      ctx.fillRect(x0, y, Math.max(2, x1 - x0), noteH);
    }

    // Red pencil frontier (running) or playback cursor (done)
    const cursorT = isRunningNow ? frontierRef.current : playheadRef.current;
    if (cursorT > 0) {
      const fx = ((cursorT - viewStart) / viewSpan) * w;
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

  // Sync playhead timer when playing inside Transcribe Studio
  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    const tick = () => {
      if (!isPlayingRef.current) return;
      const dur = activeSession?.durationSec ?? 0;
      let cur = playheadRef.current;
      if (listenSource === 'original' && origAudioRef.current) {
        cur = origAudioRef.current.currentTime;
        if (origAudioRef.current.ended || (dur > 0 && cur >= dur + 0.5)) {
          stopLocalPlayback(true);
          return;
        }
      } else {
        cur = pianoPlayer.getCurrentTime();
        if (!pianoPlayer.isPlaying) {
          stopLocalPlayback(false);
          return;
        }
      }
      playheadRef.current = cur;
      setPlayheadSec(cur);
      if (settingsRef.current.previewTab === 'roll') drawPreview();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, listenSource, activeSession, drawPreview, stopLocalPlayback]);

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

  const engraveMidiToPages = useCallback(async (midiBytes: Uint8Array<ArrayBuffer>, title = '') => {
    const xml = convertMidiToMusicXml(midiBytes, {
      title,
      creator: '',
      muteChannels: [9],
    });
    const pages = await renderMusicXmlToSvgPages(xml);
    return { xml, pages };
  }, []);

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
      const { pages } = await engraveMidiToPages(bytes, '');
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
  }, [engraveMidiToPages, liveSheetPages.length]);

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
    } else if (notesRef.current.length >= 2 && liveSheetPages.length === 0) {
      scheduleLiveSheetRender(true);
    }
  }, [previewTab, drawPreview, liveSheetPages.length, scheduleLiveSheetRender]);

  const selectUploadFile = useCallback(
    (f: File) => {
      stopLocalPlayback(true);
      setSelectedFile(f);
      setFileDurationSec(null);
      setWavePeaks(null);
      setErrorMsg(null);
      const url = URL.createObjectURL(f);
      ownedUrlsRef.current.add(url);
      setSelectedFileUrl(url);
      // Lightweight background waveform decode for visual feedback
      void decodeAudioFileTo16k(f)
        .then(({ pcm16k, durationSec }) => {
          if (!mountedRef.current) return;
          setFileDurationSec(durationSec);
          setWavePeaks(computeWaveformPeaks(pcm16k));
        })
        .catch(() => {
          // Format error will surface cleanly when user starts transcription
        });
    },
    [stopLocalPlayback],
  );

  const resetPreview = () => {
    stopLocalPlayback(true);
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

  const ensureSynthForSession = useCallback(
    async (sess: SessionItem) => {
      const targetTimbre = sess.isMultiInstrument
        ? GM_TIMBRE_ID
        : activeTimbreId === GM_TIMBRE_ID
          ? DEFAULT_TIMBRE_ID
          : activeTimbreId;
      if (!pianoPlayer.ready || pianoPlayer.activePresetId !== targetTimbre) {
        await switchTimbre(targetTimbre);
      }
      pianoPlayer.setTrack(sess.playableNotes, sess.durationSec);
    },
    [activeTimbreId, switchTimbre],
  );

  const openResultInStudio = useCallback(
    (res: TranscriptionDoneResult) => {
      stopLocalPlayback(true);
      if (res.noteCount <= 0) {
        setErrorMsg(t('未识别到有效音符，请尝试切换「任意曲子转纯钢琴谱」模式或检查音频音量。'));
        return;
      }
      const cleanTitle =
        res.midiFile.name.replace(/\.mid$/i, '').replace(/[_-]+/g, ' ').trim() || t('听音扒谱');
      const takeLabel = t('{0} 扒谱', TRANSCRIBER_MODELS[res.variant].shortLabel);
      openPerformanceMidi(res.midiBytes, cleanTitle, takeLabel, undefined, {
        autoShowSheet: true,
        isTranscribed: true,
      });
      onOpenStudio();
    },
    [openPerformanceMidi, onOpenStudio, stopLocalPlayback],
  );

  const finishTranscription = useCallback(
    async (res: TranscriptionDoneResult, originalUrl: string | null) => {
      if (res.noteCount <= 0) {
        setPhase('idle');
        setErrorMsg(t('未识别到有效音符，请尝试切换「任意曲子转纯钢琴谱」模式或检查音频音量。'));
        return;
      }

      const cleanTitle =
        res.midiFile.name.replace(/\.mid$/i, '').replace(/[_-]+/g, ' ').trim() || t('听音扒谱');
      const { notes: playableNotes, durationSec, isMultiInstrument } = parseMidiToPlayable(res.midiBytes);
      const id = `tx_${Date.now()}`;
      const newSession: SessionItem = {
        id,
        title: cleanTitle,
        result: res,
        trackMode,
        notes: [...notesRef.current],
        playableNotes,
        durationSec,
        isMultiInstrument,
        originalUrl,
        sheetPages: liveSheetPages,
        musicXml: null,
      };

      setSessions((prev) => [newSession, ...prev.slice(0, 7)]);
      setActiveSessionId(id);
      setListenSource('synth');
      setPhase('done');

      if (autoOpenStudio) {
        openResultInStudio(res);
        return;
      }

      // Warm matching synth soundfont & produce final MusicXML + engraved SVG pages in parallel
      void ensureSynthForSession(newSession).catch(() => {});
      setSheetRendering(true);
      try {
        const { xml, pages } = await engraveMidiToPages(res.midiBytes, cleanTitle);
        if (!mountedRef.current) return;
        setLiveSheetPages(pages);
        setSessions((prev) =>
          prev.map((item) => (item.id === id ? { ...item, sheetPages: pages, musicXml: xml } : item)),
        );
      } catch {
        // Keep last live-engraved pages
      } finally {
        if (mountedRef.current) setSheetRendering(false);
      }
    },
    [
      autoOpenStudio,
      engraveMidiToPages,
      ensureSynthForSession,
      liveSheetPages,
      openResultInStudio,
      trackMode,
    ],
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
      await finishTranscription(res, selectedFileUrl);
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
      await finishTranscription(res, null);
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

  // Switch between session history items
  const handleSelectSession = (sess: SessionItem) => {
    if (phase === 'running' || phase === 'finishing') return;
    stopLocalPlayback(true);
    setActiveSessionId(sess.id);
    setPhase('done');
    notesRef.current = [...sess.notes];
    frontierRef.current = sess.durationSec;
    setNoteCountLive(sess.result.noteCount);
    setLiveSheetPages(sess.sheetPages);
    setListenSource('synth');
    drawPreview();
    void ensureSynthForSession(sess).catch(() => {});
  };

  // Built-in A/B playback controls
  const startPlaybackAt = useCallback(
    async (sec: number, srcMode: ListenSource) => {
      if (!activeSession) return;
      const clamped = Math.max(0, Math.min(sec, activeSession.durationSec));
      playheadRef.current = clamped;
      setPlayheadSec(clamped);

      const useSynth = srcMode === 'synth' || srcMode === 'mix';
      const useOrig = (srcMode === 'original' || srcMode === 'mix') && Boolean(activeSession.originalUrl);

      if (useSynth) {
        await ensureSynthForSession(activeSession);
      } else {
        pianoPlayer.stop(false);
      }

      if (useOrig && origAudioRef.current) {
        origAudioRef.current.volume = srcMode === 'mix' ? 0.42 : 1.0;
        origAudioRef.current.currentTime = clamped;
        await origAudioRef.current.play().catch(() => {});
      } else if (origAudioRef.current) {
        origAudioRef.current.pause();
      }

      if (useSynth) {
        await pianoPlayer.play(clamped, () => {
          stopLocalPlayback(true);
        });
      }
      setIsPlaying(true);
    },
    [activeSession, ensureSynthForSession, stopLocalPlayback],
  );

  const handleTogglePlay = async () => {
    if (!activeSession) return;
    if (isPlaying) {
      stopLocalPlayback(false);
      return;
    }
    const startAt = playheadRef.current >= activeSession.durationSec - 0.1 ? 0 : playheadRef.current;
    await startPlaybackAt(startAt, listenSource);
  };

  const handleSwitchListenSource = async (next: ListenSource) => {
    if (next !== 'synth' && !activeSession?.originalUrl) return;
    setListenSource(next);
    if (isPlaying) {
      await startPlaybackAt(playheadRef.current, next);
    }
  };

  const handleSeek = (sec: number) => {
    if (!activeSession) return;
    playheadRef.current = sec;
    setPlayheadSec(sec);
    drawPreview();
    if (isPlaying) {
      void startPlaybackAt(sec, listenSource);
    } else if (origAudioRef.current) {
      origAudioRef.current.currentTime = sec;
    }
  };

  // Exports right inside standalone Transcribe Studio
  const handleDownloadMidi = () => {
    if (!activeSession) return;
    const blob = new Blob([activeSession.result.midiBytes], { type: 'audio/midi' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = activeSession.result.midiFile.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const handleDownloadMusicXml = async () => {
    if (!activeSession) return;
    let xml = activeSession.musicXml;
    if (!xml) {
      const res = await engraveMidiToPages(activeSession.result.midiBytes, activeSession.title);
      xml = res.xml;
    }
    const blob = new Blob([xml], { type: 'application/vnd.recordare.musicxml+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeSession.title}.musicxml`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const handleExportWav = async () => {
    if (!activeSession || exportingWav) return;
    setExportingWav(true);
    try {
      await ensureSynthForSession(activeSession);
      const blob = await pianoPlayer.renderOfflineWav(
        activeSession.playableNotes,
        activeSession.durationSec,
        0.24,
        activeSession.isMultiInstrument ? 0.15 : 0.45,
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${activeSession.title}.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('WAV 导出失败'));
    } finally {
      setExportingWav(false);
    }
  };

  const handlePrintSheet = () => {
    if (!liveSheetPages.length) return;
    const win = window.open('', '_blank', 'width=960,height=1100');
    if (!win) return;
    const title = activeSession?.title ?? t('听音扒谱');
    win.document.write(
      `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
        `<style>body{margin:0;padding:16px;background:#fff}svg{width:100%;height:auto;display:block;page-break-after:always}@media print{body{padding:0}}</style>` +
        `</head><body>${liveSheetPages.join('')}</body></html>`,
    );
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 250);
  };

  const handleImportToEditor = async () => {
    if (!activeSession) return;
    stopLocalPlayback(true);
    const ok = await importFile(activeSession.result.midiFile);
    if (ok) onImported();
  };

  const busy = phase === 'running' || phase === 'finishing';
  const selectedModel = TRANSCRIBER_MODELS[variant];
  const selectedModelReady = modelStatus.phase === 'ready' && modelStatus.variant === variant;
  const selectedModelError = modelStatus.phase === 'error' && modelStatus.variant === variant;
  const progressPct =
    modelStatus.phase === 'loading'
      ? Math.round(modelStatus.progress * 100)
      : chunkProgress && chunkProgress.total > 0
        ? Math.round((chunkProgress.completed / chunkProgress.total) * 100)
        : 0;
  const litSegments = Math.round(micLevel * 24);

  return (
    <div className="tx-studio">
      {/* Hidden original audio element for synchronized A/B comparison */}
      <audio
        ref={origAudioRef}
        src={activeSession?.originalUrl ?? undefined}
        preload="auto"
        className="hidden"
      />

      {/* Editorial Studio Header */}
      <header className="tx-header">
        <div>
          <div className="eyebrow">{t('独立离线扒谱工作室 · 音频仅在本机处理')}</div>
          <h1>{t('听音扒谱')}</h1>
          <p>{t('上传录音或手机录屏、现场弹奏或桌面内录，实时生成五线谱，并支持原声对比回放与多格式导出。')}</p>
        </div>

        <div
          className="tx-engine-pill"
          title={modelStatus.adapter ? `WebGPU · ${modelStatus.adapter}` : selectedModel.label}
        >
          <span
            className="tx-engine-dot"
            style={{
              backgroundColor: selectedModelReady
                ? '#141311'
                : selectedModelError
                  ? '#c8361f'
                  : '#9a958b',
            }}
          />
          <span>
            {selectedModelReady
              ? t('{0} 已就绪', selectedModel.shortLabel)
              : modelStatus.phase === 'loading'
                ? modelStatus.message
                : selectedModelError
                  ? t('模型加载异常')
                  : t('{0} · 本地按需缓存', selectedModel.shortLabel)}
          </span>
          {modelStatus.phase === 'loading' ? (
            <span className="font-mono text-xs text-foreground">
              {Math.round(modelStatus.progress * 100)}%
            </span>
          ) : !selectedModelReady ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 rounded-full px-3 text-xs"
              disabled={busy}
              onClick={() => preloadTranscriberModel(variant)}
            >
              <Sparkles size={12} />
              {t('预载')}
            </Button>
          ) : (
            <Badge variant="secondary" className="text-[11px]">
              {t('离线就绪')}
            </Badge>
          )}
        </div>
      </header>

      {errorMsg && (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{errorMsg}</span>
            {variant === 'medium' && !busy && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setVariant('small');
                  setErrorMsg(null);
                }}
              >
                {t('改用快速标准 (Small)')}
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}

      <div className="tx-workspace">
        {/* Main Left Stage: Capture + Live Score + Built-in A/B Playback */}
        <div className="tx-main">
          {/* 1. Source Capture Deck */}
          <Card className="tx-card flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="seg seg-sm" role="tablist" aria-label={t('扒谱方式')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'upload'}
                  aria-pressed={mode === 'upload'}
                  disabled={busy}
                  onClick={() => setMode('upload')}
                >
                  <Upload size={13} />
                  {t('音频 / 录屏文件')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'mic'}
                  aria-pressed={mode === 'mic'}
                  disabled={busy}
                  onClick={() => setMode('mic')}
                >
                  <Mic size={13} />
                  {t('现场录音 / 内录')}
                </button>
              </div>
              {selectedFile && mode === 'upload' && (
                <span className="tn text-xs text-muted-foreground">
                  {fileDurationSec !== null ? `${fmtSec(fileDurationSec)} · ` : ''}
                  {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB
                </span>
              )}
            </div>

            {mode === 'upload' ? (
              <div
                className="tx-dropzone"
                data-dragging={dragging}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) selectUploadFile(f);
                }}
              >
                {selectedFile ? (
                  <div className="flex w-full max-w-xl flex-col items-center gap-3">
                    <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      <FileAudio size={16} className="shrink-0 text-ink-2" />
                      <span className="truncate">{selectedFile.name}</span>
                    </div>
                    {wavePeaks && (
                      <canvas
                        ref={waveCanvasRef}
                        aria-hidden="true"
                        className="tx-wave-canvas"
                      />
                    )}
                  </div>
                ) : (
                  <>
                    <div className="tx-drop-icon" aria-hidden="true">
                      <FileAudio size={20} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <p className="m-0 text-sm font-semibold text-foreground">
                        {t('拖入音乐文件或手机录屏视频')}
                      </p>
                      <p className="m-0 text-xs text-muted-foreground">
                        {t('支持 MP3、WAV、OGG、M4A、FLAC 与 MP4 / MOV 录屏（自动提取音轨，零上传）')}
                      </p>
                    </div>
                  </>
                )}

                <div className="flex flex-wrap items-center justify-center gap-2.5">
                  <label className={buttonVariants({ variant: selectedFile ? 'outline' : 'default' })}>
                    <Upload size={15} />
                    {selectedFile ? t('更换文件') : t('选择文件')}
                    <input
                      type="file"
                      accept="audio/*,video/*,.mp3,.wav,.ogg,.oga,.m4a,.aac,.flac,.opus,.mp4,.mov,.webm,.mkv"
                      className="sr-only"
                      disabled={busy}
                      onChange={(e) => {
                        const f = e.currentTarget.files?.[0];
                        e.currentTarget.value = '';
                        if (f) selectUploadFile(f);
                      }}
                    />
                  </label>

                  {selectedFile && !busy && (
                    <Button type="button" onClick={handleStartUploadTranscribe}>
                      <AudioLines size={15} />
                      {t('开始扒谱')}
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
              <div className="tx-dropzone">
                <div className="flex items-center gap-2.5">
                  {phase === 'running' && (
                    <span
                      className="inline-block h-2.5 w-2.5 animate-pulse rounded-full"
                      style={{ backgroundColor: '#c8361f' }}
                    />
                  )}
                  <span className="tn font-mono text-2xl font-bold tracking-tight text-foreground">
                    {fmtSec(micElapsed)}
                  </span>
                </div>

                {/* 24-segment Studio VU Meter */}
                <div className="tx-vu" aria-hidden="true">
                  {Array.from({ length: 24 }, (_, idx) => (
                    <i
                      key={idx}
                      data-lit={
                        idx < litSegments ? (idx >= 19 ? 'red' : 'ink') : undefined
                      }
                    />
                  ))}
                </div>

                <p className="m-0 max-w-md text-xs text-muted-foreground">
                  {phase === 'running'
                    ? activeSource === 'system'
                      ? t('正在无损内录桌面音频 · 已完成 {0} 段 / 队列 {1} 段', liveStats.processed, liveStats.queued)
                      : t('正在采集现场声音（已关闭人声降噪）· 已完成 {0} 段 / 队列 {1} 段', liveStats.processed, liveStats.queued)
                    : phase === 'finishing'
                      ? t('正在完成尾音识别并排版五线谱…')
                      : canSystemAudio
                        ? t('麦克风直录真钢/电钢，或直接内录电脑标签页与系统播放的音乐')
                        : t('点击开始现场录音；如需无损内录手机播放的音乐，可先用系统录屏再从「音频 / 录屏文件」导入。')}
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
                          {t('内录桌面 / 标签页声音')}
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
                        {phase === 'finishing' ? t('正在收尾…') : t('停止并完成扒谱')}
                      </Button>
                      <Button type="button" variant="outline" onClick={handleCancel}>
                        <X size={15} />
                        {t('放弃')}
                      </Button>
                    </>
                  )}
                </div>
              </div>
            )}

            {/* Progress bar during file transcription */}
            {mode === 'upload' && busy && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    {modelStatus.phase === 'loading'
                      ? modelStatus.message
                      : chunkProgress
                        ? t('本地识别中：{0} / {1} 段 · 已检出 {2} 个音符', chunkProgress.completed, chunkProgress.total, noteCountLive)
                        : t('正在解码音轨…')}
                  </span>
                  <span className="tn font-mono">{progressPct}%</span>
                </div>
                <Progress value={progressPct} />
              </div>
            )}
          </Card>

          {/* 2. Built-in Satin-Graphite Playback & A/B Comparison Dock */}
          {activeSession && phase === 'done' && (
            <section className="tx-playback-dock" aria-label={t('扒谱试听与对照')}>
              <div className="tx-playback-top">
                <div className="tx-playback-controls">
                  <button
                    type="button"
                    className="tx-play-btn"
                    onClick={() => void handleTogglePlay()}
                    aria-label={isPlaying ? t('暂停') : t('播放')}
                  >
                    {isPlaying ? <Pause size={17} /> : <Play size={17} style={{ marginLeft: 2 }} />}
                  </button>
                  <button
                    type="button"
                    className="tx-stop-btn"
                    onClick={() => stopLocalPlayback(true)}
                    aria-label={t('停止')}
                  >
                    <Square size={13} />
                  </button>
                  <div className="ml-1 min-w-0">
                    <div className="truncate text-sm font-semibold text-[#faf6ed]">
                      {activeSession.title}
                    </div>
                    <div className="tn text-xs text-[#b8b1a4]">
                      {t('{0} 个音符 · {1} BPM', activeSession.result.noteCount, activeSession.result.bpm)}
                      {activeSession.isMultiInstrument ? ` · ${t('多乐器合奏')}` : ` · ${t('纯钢琴')}`}
                    </div>
                  </div>
                </div>

                {/* Instant A/B Comparison Switcher */}
                <div className="tx-ab-seg" role="group" aria-label={t('试听音源切换')}>
                  <button
                    type="button"
                    aria-pressed={listenSource === 'synth'}
                    onClick={() => void handleSwitchListenSource('synth')}
                  >
                    {t('扒谱回放')}
                  </button>
                  <button
                    type="button"
                    disabled={!activeSession.originalUrl}
                    aria-pressed={listenSource === 'original'}
                    onClick={() => void handleSwitchListenSource('original')}
                  >
                    {t('原声对照')}
                  </button>
                  <button
                    type="button"
                    disabled={!activeSession.originalUrl}
                    aria-pressed={listenSource === 'mix'}
                    onClick={() => void handleSwitchListenSource('mix')}
                  >
                    {t('混合试听')}
                  </button>
                </div>
              </div>

              <div className="tx-playback-timeline">
                <Slider
                  aria-label={t('播放进度')}
                  min={0}
                  max={Math.max(0.1, activeSession.durationSec)}
                  step={0.1}
                  value={Math.min(playheadSec, activeSession.durationSec)}
                  onChange={(e) => handleSeek(Number(e.target.value))}
                />
                <span className="tn whitespace-nowrap font-mono text-xs text-[#dfd8cb]">
                  {fmtSec(playheadSec)} / {fmtSec(activeSession.durationSec)}
                </span>
              </div>

              <div className="tx-playback-meta">
                <span>
                  {pianoLoading
                    ? display(pianoStatus)
                    : pianoReady
                      ? display(pianoStatus)
                      : t('点击播放即可自动载入真钢 / 全乐器音色')}
                </span>
                <div className="tx-playback-actions">
                  <button
                    type="button"
                    className="tx-dock-btn"
                    data-primary="true"
                    onClick={() => openResultInStudio(activeSession.result)}
                  >
                    <ArrowUpRight size={14} />
                    {t('在演奏室打开')}
                  </button>
                  <button
                    type="button"
                    className="tx-dock-btn"
                    onClick={() => void handleImportToEditor()}
                  >
                    <Wand2 size={13} />
                    {t('AI 润色演奏')}
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* 3. Live Engraved Score & Piano Roll Stage */}
          <Card className="tx-card flex flex-col gap-3">
            <div className="tx-stage-head">
              <div className="flex items-center gap-3">
                <div className="seg seg-sm" role="tablist" aria-label={t('实时预览视图')}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewTab === 'sheet'}
                    aria-pressed={previewTab === 'sheet'}
                    onClick={() => setPreviewTab('sheet')}
                  >
                    <FileMusic size={13} />
                    {t('五线谱')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewTab === 'roll'}
                    aria-pressed={previewTab === 'roll'}
                    onClick={() => setPreviewTab('roll')}
                  >
                    <AudioLines size={13} />
                    {t('钢琴卷帘')}
                  </button>
                </div>
                <span className="tn text-xs text-muted-foreground">
                  {sheetRendering && previewTab === 'sheet' ? `${t('排谱中…')} · ` : ''}
                  {t('{0} 个音符', noteCountLive)}
                </span>
              </div>

              {activeSession && phase === 'done' && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button type="button" size="sm" variant="outline" onClick={handleDownloadMidi}>
                    <Download size={13} />
                    MIDI
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => void handleDownloadMusicXml()}>
                    <FileCode2 size={13} />
                    MusicXML
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={exportingWav}
                    onClick={() => void handleExportWav()}
                  >
                    {exportingWav ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                    WAV
                  </Button>
                  {liveSheetPages.length > 0 && (
                    <Button type="button" size="sm" variant="outline" onClick={handlePrintSheet}>
                      <Printer size={13} />
                      {t('打印')}
                    </Button>
                  )}
                </div>
              )}
            </div>

            {previewTab === 'sheet' ? (
              <div
                ref={sheetScrollRef}
                aria-label={t('实时扒谱五线谱预览')}
                className="tx-sheet-viewport"
              >
                {liveSheetPages.length > 0 ? (
                  <div className="flex flex-col gap-4">
                    {liveSheetPages.map((svg, idx) => (
                      <div key={idx} className="overflow-hidden rounded bg-white">
                        <LiveSvgPage svg={svg} />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex h-[240px] flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
                    {sheetRendering || busy ? (
                      <>
                        <Loader2 size={18} className="animate-spin text-ink-3" />
                        <span>{t('正在识别音符并实时排印五线谱…')}</span>
                      </>
                    ) : (
                      <>
                        <FileMusic size={24} className="text-ink-3" />
                        <span>{t('上传音频或开始录音后，五线谱将在这里实时呈现')}</span>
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
                  className="block h-[280px] w-full cursor-pointer"
                  onClick={(e) => {
                    if (!activeSession || busy) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                    handleSeek(ratio * activeSession.durationSec);
                  }}
                />
              </div>
            )}
          </Card>
        </div>

        {/* Right Configuration & Session History Rail */}
        <aside className="tx-sidebar">
          <Card className="tx-card flex flex-col gap-4">
            <span className="tx-section-label">{t('听音与打谱设置')}</span>

            <div className="field">
              <Label htmlFor="transcribeTrackMode">{t('声部与编配')}</Label>
              <Select
                id="transcribeTrackMode"
                wrapperClassName="w-full"
                disabled={busy}
                value={trackMode}
                onValueChange={(next) => setTrackMode(next as TranscriptionTrackMode)}
              >
                <SelectOption value="piano_only">{t('仅识别钢琴（钢琴录音推荐）')}</SelectOption>
                <SelectOption value="all_to_piano">{t('任意曲子转纯钢琴谱（全乐器缩谱）')}</SelectOption>
                <SelectOption value="multi_instrument">{t('保留多乐器分轨（GM 合奏）')}</SelectOption>
              </Select>
              <span className="text-xs leading-relaxed text-muted-foreground">
                {trackMode === 'all_to_piano'
                  ? t('将人声、弦乐、吉他、贝斯等全部声部自动合并为纯钢琴大谱表。')
                  : trackMode === 'multi_instrument'
                    ? t('完整保留各乐器分轨，支持 128 种 GM 乐器与鼓组原声回放。')
                    : t('专注钢琴独奏或伴奏，屏蔽无关噪音与打击乐干扰。')}
              </span>
            </div>

            <div className="field">
              <Label htmlFor="transcribeModel">{t('识别精度')}</Label>
              <Select
                id="transcribeModel"
                wrapperClassName="w-full"
                disabled={busy || modelStatus.phase === 'loading'}
                value={variant}
                onValueChange={(next) => setVariant(next as TranscriberVariant)}
              >
                <SelectOption value="small">{t('快速标准（Small · 推荐）')}</SelectOption>
                <SelectOption value="medium">{t('高精度增强（Medium · 复杂多乐器）')}</SelectOption>
              </Select>
              <span className="text-xs leading-relaxed text-muted-foreground">
                {variant === 'medium'
                  ? t('更擅长复杂和声与多乐器分离，首次下载约 168 MB。')
                  : t('独奏钢琴与手机端首选，速度快，首次下载约 58 MB。')}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="field">
                <Label htmlFor="transcribeBpm">{t('速度 BPM')}</Label>
                <Input
                  id="transcribeBpm"
                  type="number"
                  min={30}
                  max={260}
                  disabled={busy}
                  placeholder={t('自动估算')}
                  value={bpmInput}
                  onChange={(e) => setBpmInput(e.target.value)}
                />
              </div>
              <div className="field">
                <Label htmlFor="transcribeTimeSig">{t('拍号')}</Label>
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
            </div>

            {mode === 'mic' && (
              <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
                <div className="flex flex-col gap-0.5">
                  <Label>{t('录音节拍器')}</Label>
                  <span className="text-xs text-muted-foreground">{t('按上方 BPM 打拍')}</span>
                </div>
                <Checkbox checked={metronome} onChange={(next) => !busy && setMetronome(next)} />
              </div>
            )}

            <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
              <div className="flex flex-col gap-0.5">
                <Label>{t('完成后自动进入演奏室')}</Label>
                <span className="text-xs text-muted-foreground">
                  {t('关闭时留在当前页对比试听与导出')}
                </span>
              </div>
              <Checkbox checked={autoOpenStudio} onChange={(next) => !busy && setAutoOpenStudio(next)} />
            </div>
          </Card>

          {sessions.length > 0 && (
            <Card className="tx-card flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <span className="tx-section-label">{t('本次扒谱记录')}</span>
                <span className="tn text-xs text-muted-foreground">{sessions.length}</span>
              </div>
              <div className="tx-history-list">
                {sessions.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="tx-history-item"
                    aria-current={item.id === activeSessionId ? 'true' : undefined}
                    onClick={() => handleSelectSession(item)}
                  >
                    <div className="min-w-0 flex-1">
                      <b>{item.title}</b>
                      <small className="tn">
                        {item.result.noteCount} {t('音')} · {item.result.bpm} BPM · {fmtSec(item.durationSec)}
                      </small>
                    </div>
                    <Badge variant="secondary" className="shrink-0 text-[11px]">
                      {item.isMultiInstrument ? t('合奏') : t('钢琴')}
                    </Badge>
                  </button>
                ))}
              </div>
            </Card>
          )}
        </aside>
      </div>
    </div>
  );
}
