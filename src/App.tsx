import { display, t, useLocale, setLocale, type Locale } from './i18n';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { AudioLines, Piano, Upload, User } from 'lucide-react';
import { Button } from './components/ui/button';
import { Select, SelectOption } from './components/ui/select';
import { AppAvailability } from './components/AppAvailability';
import { Library } from './components/Library';
import { useScoreStore } from './store/useScoreStore';

const AccountLibrary = lazy(() => import('./components/AccountLibrary'));

const Workspace = lazy(() => import('./components/Workspace'));
const TranscribePanel = lazy(() => import('./components/TranscribePanel'));

const pages = {
  profile: { get title() { return t('个人中心'); }, get desc() { return ''; } },
  library: {
    get title() { return t("曲谱馆"); },
    get desc() { return t("精选古典与现代钢琴曲目，或导入自有乐谱即刻演奏。"); },
  },
  transcribe: {
    get title() { return t("听音扒谱"); },
    get desc() { return t("将任意录音、录屏或现场演奏在本地离线转为五线谱与多轨乐谱。"); },
  },
  editor: {
    get title() { return t("乐谱编辑"); },
    get desc() { return t("检视或编辑乐谱，直接试听或交由 AI 钢琴家演绎。"); },
  },
  studio: {
    get title() { return t("演奏室"); },
    get desc() { return t("跟着五线谱试听、比较版本并微调音乐厅声学空间。"); },
  },
};
type Page = keyof typeof pages;
function sharedTake() { return /^#studio\/([0-9a-f]{32})$/.exec(location.hash)?.[1] ?? null; }
function currentPage(): Page {
  if (sharedTake()) return 'studio';
  const hash = location.hash.slice(1);
  const loginPage = new URLSearchParams(location.search).get('pianora-login')?.split('/')[0];
  if (Object.hasOwn(pages,hash)) return hash as Page;
  return loginPage && Object.hasOwn(pages,loginPage) ? loginPage as Page : 'library';
}

export function App() {
  const language = useLocale();
  useEffect(() => {
    document.documentElement.lang = language;
    document.title = t('Pianora 琴境 · 钢琴演奏工作站');
  }, [language]);
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const sync = () => setOnline(navigator.onLine);
    window.addEventListener('online',sync);
    window.addEventListener('offline',sync);
    return () => {
      window.removeEventListener('online',sync);
      window.removeEventListener('offline',sync);
    };
  },[]);
  const [accountChecked, setAccountChecked] = useState(false);
  const [publishableKey, setPublishableKey] = useState<string | null>(null);
  useEffect(() => {
    if (!online) return;
    const abort = new AbortController();
    fetch('/api/account/options', { signal: abort.signal }).then(r => r.json()).then(options => setPublishableKey(options.publishableKey ?? null)).catch(() => {}).finally(() => { if (!abort.signal.aborted) setAccountChecked(true); });
    return () => abort.abort();
  }, [online]);
  const [page, setPage] = useState<Page>(currentPage);
  const [shareId, setShareId] = useState(sharedTake);
  const lastPianoPageRef = useRef<'library' | 'editor' | 'studio'>('library');
  useEffect(() => {
    if (page === 'library' || page === 'editor' || page === 'studio') {
      lastPianoPageRef.current = page;
    }
  }, [page]);
  useEffect(() => {
    if (shareId || page === 'profile') return;
    let disposed = false;
    let stop: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      void import('./engine/assetPacks').then(({ warmPerformanceAssets }) => {
        if (!disposed) stop = warmPerformanceAssets();
      }).catch(() => {});
    }, 1000);
    return () => { disposed = true; clearTimeout(timer); stop?.(); };
  }, [shareId, page === 'profile']);
  const upload = useRef<HTMLInputElement>(null);
  const pipelineBusy = useScoreStore((s) => s.pipelineBusy);
  const { selectPreset, importFile } = useScoreStore.getState();
  const fileError = useScoreStore(s => s.error);
  useEffect(() => {
    const navigate = () => {
      setPage(currentPage());
      setShareId(sharedTake());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);

  const inTranscriber = page === 'transcribe';
  const inPianoSuite = page === 'library' || page === 'editor' || page === 'studio';

  return (
    <div className={page === 'studio' ? 'shell has-player' : inTranscriber ? 'shell is-transcriber' : 'shell'}>
      <header className="topbar">
        <div className="topbar-brand">
          <a className="wordmark" href="#library" aria-label="Pianora">pianora<span>.</span></a>
          <span className="topbar-divider" aria-hidden="true" />
          <div className="suite-switch" role="navigation" aria-label={t("产品模块")}>
            <a
              href={`#${lastPianoPageRef.current}`}
              aria-current={inPianoSuite ? 'true' : undefined}
              className="suite-pill"
            >
              <Piano size={14} aria-hidden="true" />
              <span>{t("钢琴工作站")}</span>
            </a>
            <a
              href="#transcribe"
              aria-current={inTranscriber ? 'page' : undefined}
              className="suite-pill"
            >
              <AudioLines size={14} aria-hidden="true" />
              <span>{t("听音扒谱")}</span>
            </a>
          </div>
        </div>

        {!inTranscriber && (
          <nav className="subnav" aria-label={t("工作空间")}>
            {(['library', 'editor', 'studio'] as const).map((key) => (
              <a href={'#' + key} key={key} aria-current={page === key ? 'page' : undefined}>
                {pages[key].title}
              </a>
            ))}
          </nav>
        )}

        <div className="topbar-tools">
          <AppAvailability online={online} />
          {publishableKey && (
            <a
              href="#profile"
              aria-current={page === 'profile' ? 'page' : undefined}
              className="profile-nav-link"
            >
              <User size={14} aria-hidden="true" />
              {pages.profile.title}
            </a>
          )}
          <Select size="sm" className="locale-select rounded-full" aria-label={t('界面语言')} value={language}
            onValueChange={value => setLocale(value as Locale)}>
            <SelectOption value="zh-CN" lang="zh-CN">中文</SelectOption>
            <SelectOption value="en" lang="en">English</SelectOption>
          </Select>
        </div>
      </header>
        <main className="content">
          {page === 'library' && (
            <div className="page-title">
              <div>
                <div className="eyebrow">{t("Pianora 曲库")}</div>
                <h1>{pages[page].title}</h1>
                <p>{pages[page].desc}</p>
              </div>
              <div className="page-actions">
                <Button
                  className="import"
                  disabled={pipelineBusy}
                  onClick={() => upload.current?.click()}
                >
                  <Upload /> {t("导入乐谱 (.ly / .mid / MusicXML)")}
                </Button>
                <Button asChild variant="outline">
                  <a href="#transcribe">
                    <AudioLines size={15} />
                    {t("听音扒谱")}
                  </a>
                </Button>
              </div>
            </div>
          )}
          <input
            type="file"
            hidden
            ref={upload}
            accept=".ly,.txt,.mid,.midi,.musicxml,.xml,.mxl"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              const ok = await importFile(file);
              if (ok) location.hash = 'editor';
            }}
          />
          {page === 'library' && fileError && <p role="alert">{display(fileError)}</p>}
          {page === 'library' && (
            <Library
              openScore={(id) => {
                selectPreset(id);
                location.hash = 'editor';
              }}
            />
          )}
          {page === 'transcribe' && (
            <Suspense fallback={<p role="status">{t("正在打开听音扒谱…")}</p>}>
              <TranscribePanel
                onOpenStudio={() => { location.hash = 'studio'; }}
                onImported={() => { location.hash = 'editor'; }}
              />
            </Suspense>
          )}
          {page === 'profile' && (!online ? <p role="status">{t("联网后即可打开个人曲库。")}</p> : publishableKey ? <Suspense fallback={<p role="status">{t("正在打开曲库…")}</p>}>
            <AccountLibrary publishableKey={publishableKey} />
          </Suspense> : <p role="status">{accountChecked ? t("账户服务尚未启用") : t("正在打开曲库…")}</p>)}
          {(page === 'editor' || page === 'studio') && (
            <Suspense fallback={<p role="status">{t("正在打开工作区…")}</p>}>
              <Workspace
                page={page} shareId={shareId} publishableKey={online ? publishableKey : null}
                title={pages[page].title}
                description={pages[page].desc}
              />
            </Suspense>
          )}
        </main>
    </div>
  );
}
