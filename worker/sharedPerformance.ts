import type { AccountEnv } from './auth';

type FetcherLike = { fetch(request: Request): Promise<Response> };

const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

export async function recordedAudio(request: Request, bucket: R2Bucket, key: string) {
  const head = await bucket.head(key);
  if (!head) return new Response(null, { status: 404, headers: privateHeaders });
  const size = head.size;
  const headers = new Headers({ ...privateHeaders, 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes' });
  let offset = 0, end = size - 1;
  const range = request.headers.get('range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        offset = Number(m[1]);
        if (m[2]) end = Math.min(end, Number(m[2]));
      } else offset = Math.max(0, size - Number(m[2]));
    }
    if (!m || !(m[1] || m[2]) || offset > end) {
      headers.set('Content-Range', 'bytes */' + size);
      return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Range', `bytes ${offset}-${end}/${size}`);
  }
  const length = end - offset + 1;
  headers.set('Content-Length', String(length));
  const status = range ? 206 : 200;
  if (request.method === 'HEAD') return new Response(null, { status, headers });
  const object = await bucket.get(key, { range: { offset, length } });
  return object ? new Response(object.body, { status, headers }) : new Response(null, { status: 404, headers: privateHeaders });
}

export async function sharedPerformance(request: Request, env: AccountEnv & { ASSETS: FetcherLike }): Promise<Response> {
  if (!['GET','HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { ...privateHeaders, Allow: 'GET, HEAD' } });
  const path = new URL(request.url).pathname;
  const match = /^\/p\/([a-f0-9]{32})(\/audio|\/performance|\/notation)?\/?$/.exec(path);
  const row = match && env.DB && env.PRIVATE_SCORES ? await env.DB.prepare(
    'SELECT id,user_id,title,take_label,audio_sha256 FROM saved_scores WHERE share_id=? AND ready=1 AND has_performance=1',
  ).bind(match[1]).first<{id:string;user_id:string;title:string;take_label:string;audio_sha256:string|null}>() : null;
  if (match?.[2]) {
    if (row?.audio_sha256 && match[2] === '/audio') return recordedAudio(request, env.PRIVATE_SCORES!, row.user_id+'/'+row.id+'/audio');
    if (row && !row.audio_sha256 && (match[2] === '/performance' || match[2] === '/notation')) {
      const key = row.user_id+'/'+row.id+match[2];
      const object = request.method === 'HEAD' ? await env.PRIVATE_SCORES!.head(key) : await env.PRIVATE_SCORES!.get(key);
      if (object) return new Response('body' in object ? (object as R2ObjectBody).body : null, { headers: {
        ...privateHeaders, 'Content-Type':match[2] === '/performance' ? 'audio/midi' : 'application/octet-stream', 'X-Pianora-Title':encodeURIComponent(row.title),
        'X-Pianora-Take':encodeURIComponent(row.take_label ?? ''),
      } });
    }
    return new Response(null, {status:404, headers:privateHeaders});
  }
  if (row && !row.audio_sha256 && match) return new Response(null, {status:302, headers:{
    ...privateHeaders, Location:'/#studio/'+match[1], 'Referrer-Policy':'no-referrer',
  }});
  const en = /^en\b/i.test(request.headers.get('accept-language') ?? '');
  const title = row ? row.title : en ? 'Performance unavailable' : '这场演奏暂不可用';
  const nonce = crypto.randomUUID();
  const headers = {
    ...privateHeaders, 'Content-Type':'text/html; charset=utf-8', 'Referrer-Policy':'no-referrer', 'X-Robots-Tag':'noindex',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}' 'strict-dynamic'; media-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  };
  const init = { status: row ? 200 : 404, headers };
  if (request.method === 'HEAD') return new Response(null, init);
  const template = await env.ASSETS.fetch(new Request(new URL('/shared', request.url)));
  if (!template.ok) return new Response(null, { status: 503, headers });
  const page = new HTMLRewriter()
    .on('html', { element(el) { el.setAttribute('lang', en ? 'en' : 'zh-CN'); } })
    .on('title', { element(el) { el.setInnerContent(title + ' · Pianora'); } })
    .on('h1', { element(el) { el.setInnerContent(title); } })
    .on('.shared-caption', { element(el) {
      el.setInnerContent(row ? row.take_label || '' : en ? 'This link is invalid or sharing has ended.' : '链接无效，或作者已取消分享。');
    } })
    .on('#recording', { element(el) {
      if (row && match) {
        el.setAttribute('href', '/p/' + match[1] + '/audio');
        el.setInnerContent(en ? 'Download recording' : '下载录音');
      } else el.remove();
    } })
    .on('script[type="module"]', { element(el) { el.setAttribute('nonce', nonce); } })
    .on('link[rel="modulepreload"]', { element(el) { el.setAttribute('nonce', nonce); } })
    .transform(template);
  return new Response(page.body, init);
}
