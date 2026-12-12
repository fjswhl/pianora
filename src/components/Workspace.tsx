import { unpackNotation } from '../engine/savedNotation';
import { t, display, errorText, type DisplayText } from '../i18n';
import { lazy, Suspense, useEffect, useState } from 'react';
import { ArrowRight, AudioLines, LibraryBig, Music2 } from 'lucide-react';
import { Alert, AlertDescription } from './ui/alert';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { useScoreStore } from '../store/useScoreStore';
import { useStudioStore } from '../store/useStudioStore';
import { RecentGenerations } from './RecentGenerations';
import { ScoreSidebar } from './ScoreSidebar';
const StudioPanel = lazy(() =>
  import('./StudioPanel').then((m) => ({ default: m.StudioPanel })),
);

export default function Workspace({
  page, shareId, publishableKey,
  title,
  description,
}: {
  page: 'editor' | 'studio';
  shareId: string | null;
  publishableKey: string | null;
  title: string;
  description: string;
}) {
  const [shared, setShared] = useState<{id: string; error?: DisplayText} | null>(null);
  useEffect(() => {
    if (page !== 'studio' || !shareId) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const [response, sheet] = await Promise.all(['performance','notation'].map(name =>
          fetch('/p/'+shareId+'/'+name, {signal:controller.signal})));
        if (!response.ok) throw new Error(t("这场演奏暂不可用。"));
        const bytes = new Uint8Array(await response.arrayBuffer());
        const notation = sheet.status === 404 ? undefined : await unpackNotation(sheet);
        if (controller.signal.aborted) return;
        useStudioStore.getState().openPerformanceMidi(bytes,
          decodeURIComponent(response.headers.get('X-Pianora-Title') ?? ''),
          decodeURIComponent(response.headers.get('X-Pianora-Take') ?? ''), notation);
        setShared({id:shareId});
      } catch (error) { if (!controller.signal.aborted) setShared({id:shareId, error:errorText(error)}); }
    })();
    return () => controller.abort();
  }, [page, shareId]);
  const takes = useStudioStore((s) => s.takes);
  const error = useStudioStore(s => s.errorMsg);
  const progress = useStudioStore(s => s.progressMsg);
  const busy = useStudioStore((s) => s.busy);
  useEffect(() => {
    const source = useScoreStore.getState();
    if (
      page === 'editor' &&
      !source.lyCode &&
      !source.importedScore &&
      !source.loading &&
      source.selectedPresetId === 'short_etude'
    ) {
      void source.selectPreset('short_etude');
    }
    const studio = useStudioStore.getState();
    if (page === 'editor' && !studio.pianoReady && !studio.pianoLoading) {
      void studio.switchTimbre(studio.activeTimbreId);
    }
    const play = (e: KeyboardEvent) => {
      if (
        page !== 'studio' ||
        e.code !== 'Space' ||
        (e.target as HTMLElement).closest(
          'button,input,textarea,a,summary,[role=listbox],[role=option],[contenteditable]',
        )
      )
        return;
      const st = useStudioStore.getState();
      if (st.scoreMidi) {
        e.preventDefault();
        st.togglePlay();
      }
    };
    window.addEventListener('keydown', play);
    return () => window.removeEventListener('keydown', play);
  }, [page]);
  if (page === 'studio' && shareId) {
    if (shared?.id !== shareId) return <p role="status">{t("正在打开演奏…")}</p>;
    if (shared.error) return <p role="alert">{display(shared.error)}</p>;
  }
  return (
    <Suspense fallback={<p role="status">{t("正在打开演奏室…")}</p>}>
      {(page === 'editor' || !takes.length) && (
        <div className="page-title">
          <div>
            <div className="eyebrow">{page === 'editor' ? t('Pianora 乐谱台') : t('Pianora 演奏室')}</div>
            <h1>{title}</h1>
            <p>{description}</p>
          </div>
          {page === 'studio' && (
            <div className="page-actions">
              <Button asChild variant="outline"><a href="#editor">{t("前往乐谱编辑")} <ArrowRight /></a></Button>
            </div>
          )}
        </div>
      )}
      {page === 'editor' && (
        <ScoreSidebar publishableKey={publishableKey}
          onGenerated={() => {
            if (location.hash === '#editor') location.hash = 'studio';
          }}
        />
      )}
      {page === 'studio' && !shareId && <RecentGenerations hasSession={Boolean(takes.length)} />}
      {page === 'studio' && !takes.length && error && <Alert variant="destructive" className="mb-4"><AlertDescription>{display(error)}</AlertDescription></Alert>}
      {page === 'studio' && !takes.length && busy && <p role="status" className="muted mb-4">{display(progress)}</p>}
      {page === 'studio' && !takes.length && !busy && !error && (
        <Card className="studio-empty">
          <div className="tx-drop-icon" aria-hidden="true">
            <Music2 size={20} />
          </div>
          <h2>{t('演奏室准备就绪')}</h2>
          <p>{t('从曲谱馆挑选一首作品生成 AI 钢琴家演绎，或在听音扒谱工作室把任意录音直接送入演奏室试听。')}</p>
          <div className="studio-empty-actions">
            <Button asChild>
              <a href="#library">
                <LibraryBig size={15} />
                {t('浏览曲谱馆')}
              </a>
            </Button>
            <Button asChild variant="outline">
              <a href="#transcribe">
                <AudioLines size={15} />
                {t('打开听音扒谱')}
              </a>
            </Button>
          </div>
        </Card>
      )}
      {page === 'studio' && takes.length > 0 && <StudioPanel publishableKey={publishableKey} key={takes[0].id} />}
    </Suspense>
  );
}
