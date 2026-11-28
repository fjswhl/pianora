import { dimensions, type Dimension, type Selections } from '../catalog/discovery';
import studyData from '../catalog/studies.json';
import scoreFacts from '../catalog/score-facts.json';

interface Row {
  number: number;
  id: string;
  composer: string;
  collection: string;
  name: string;
  title: string | null;
}
const facts: Record<
  string,
  { seconds?: number; meter?: string; key?: string; tonic?: string; style?: string }
> = scoreFacts;
const goals = new Map<string, Set<string>>();
for (const study of studyData) {
  const entries = goals.get(study.score) ?? new Set();
  study.goals.forEach((goal) => entries.add(goal));
  goals.set(study.score, entries);
}
const baroque = new Set([
  'Bach',
  'Scarlatti',
  'Handel',
  'Vivaldi',
  'Pachelbel',
  'Rameau',
  'J. C. F. Fischer',
]);
const classical = new Set(['Mozart', 'Haydn', 'Clementi', 'Hoffmeister', 'Pleyel']);
const romantic = new Set([
  'Chopin',
  'Liszt',
  'Schumann',
  'Brahms',
  'Schubert',
  'Tchaikovsky',
  'Mendelssohn',
  'Burgmüller',
  'Czerny',
  'Alkan',
  'Moniuszko',
  'Field',
  'Glinka',
  'Borodin',
  'Bizet',
  'Wagner',
  'Smetana',
  'Johann Strauss II',
  'Henryk Wieniawski',
  'Szymanowska',
  'Lemoine',
  'Dobrzyński',
  'Zarębski',
  'Bądarzewska',
  'Józef Stefani',
  'Apolinary Kątski',
  'Antoni Kątski',
  'Mirecki',
  'Nowakowski',
  'Ogiński',
]);
const contemporary = new Set(['Pianora', '周杰伦', '林俊杰', 'Szymanowski']);
function periods(composer: string, title: string, style?: string): string[] {
  if (composer === 'Beethoven') {
    // Late Beethoven is accessible from both sides of the Classical–Romantic transition.
    return /op\.?\s*(90|10[0169]|110|111|119|120|12[3456])\b/i.test(title)
      ? ['classical', 'romantic']
      : ['classical'];
  }
  if (composer === 'Debussy') {
    if (/贝加马斯克|bergamasque|clair de lune/i.test(title)) return ['romantic', 'modern'];
    if (/阿拉伯|arabesque|reverie|rêverie/i.test(title)) return ['romantic'];
    if (/前奏曲集|儿童园地|意象集|古代墓志铭|为钢琴而作/.test(title)) return ['modern'];
  }
  if (composer === 'Satie') {
    if (/裸体歌舞|玄秘曲|尖拱曲/.test(title)) return ['romantic'];
    if (/chapitres|croquis|enfantillages|valses distingu/i.test(title)) return ['modern'];
  }
  if (composer === 'Scriabin' || composer === 'Rachmaninoff') {
    const op = Number(/op\.?\s*(\d+)/i.exec(title)?.[1]);
    if (Number.isFinite(op)) return [op < (composer === 'Scriabin' ? 30 : 18) ? 'romantic' : 'modern'];
  }
  if (composer === 'Albéniz' && /伊比利亚|iberia/i.test(title)) return ['modern'];
  if (composer === 'Ravel' && /鹅妈妈|仿作两首/.test(title)) return ['modern'];
  if (style) return [style];
  if (baroque.has(composer)) return ['baroque'];
  if (classical.has(composer)) return ['classical'];
  if (romantic.has(composer)) return ['romantic'];
  if (contemporary.has(composer)) return ['modern'];
  return ['unknown'];
}
const genrePatterns: Record<string, RegExp> = {
  prelude: /前奏曲|\bprelud|\bpraelud|\bpralud/,
  fugue: /赋格|创意曲|\bfug[au]|\binven[tz]/,
  sonata: /奏鸣曲|\bsonat/,
  study: /练习曲|钢琴练习|\betud|\bstud(y|ies|i|e)|\bubung|\bcwiczen/,
  dance:
    /舞曲|圆舞|\bwalt[sz]|\bwalc|\bvalse|\bmazur|\bpolon(aise|ez)|\bpolka|\bminuet|\bmenuet|\btarantel|\bgavot|\bgigue|\bsaraband|\bcourant|\ballemand/,
  nocturne: /夜曲|\bnocturn|\bnokturn/,
  variation: /变奏|\bvariat|\bwariac/,
  ballade: /叙事曲|\bballad/,
  fantasy: /幻想曲|即兴曲|\bfanta[iys]|\bimpromptu|\bimprowiz/,
};
const keyboardOriginals = new Set([
  'short_etude',
  'clair_de_lune',
  'rosee_dargent',
  'bach_goldberg_aria',
  'bach_invention_01',
  'bach_wtc1_prelude1',
  'mozart_fantasia_k397',
  'mozart_sonata_k331_tema',
  'mozart_sonata_k545_1',
  'mozart_sonata_k545_2',
  'beethoven_fur_elise',
  'beethoven_pathetique_1',
  'beethoven_pathetique_2',
  'beethoven_pathetique_3',
  'beethoven_tempest_1',
  'schumann_op15_no1',
  'schumann_traumerei',
  'liszt_consolation_1',
  'liszt_consolation_3',
  'liszt_consolation_4',
  'debussy_arabesque_1',
  'debussy_arabesque_2',
  'satie_gnossienne_1',
  'satie_gymnopedie_1',
  'satie_gymnopedie_2',
  'satie_gymnopedie_3',
]);
const levels: Record<string, string> = {
  short_etude: 'intro',
  burgmuller_op100_3: 'intro',
  burgmuller_op100_5: 'intro',
  bach_wtc1_prelude1: 'intermediate',
  bach_invention_01: 'intermediate',
  satie_gymnopedie_1: 'intermediate',
  mozart_sonata_k545_1: 'intermediate',
  schumann_traumerei: 'intermediate',
  clair_de_lune: 'advanced',
  beethoven_pathetique_1: 'advanced',
  beethoven_tempest_1: 'advanced',
  chopin_op66: 'advanced',
};
function inFacet(row: Row, d: Dimension, value: string, title: string) {
  const fact = facts[row.id];
  switch (d) {
    case 'period':
      return periods(row.composer, title, fact?.style).includes(value);
    case 'genre': {
      if (row.composer === '周杰伦' || row.composer === '林俊杰') return value === 'song';
      const normalized = title.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
      return value === 'other'
        ? !Object.values(genrePatterns).some((r) => r.test(normalized))
        : !!genrePatterns[value]?.test(normalized);
    }
    case 'goal':
      return goals.get(row.id)?.has(value);
    case 'level':
      return (levels[row.id] ?? 'unknown') === value;
    case 'duration': {
      const seconds = fact?.seconds;
      if (seconds === undefined) return value === 'unknown';
      if (seconds <= 180) return value === 'short';
      return value === (seconds <= 480 ? 'medium' : 'long');
    }
    case 'meter':
      return (fact?.meter ?? 'unknown') === value;
    case 'key':
      return (
        (fact?.key ?? 'unknown') === value || (fact?.tonic && fact.tonic + '-' + fact.key === value)
      );
    case 'setting': {
      if (/改编|arrang|transcri/i.test(title)) return value === 'arranged';
      if (keyboardOriginals.has(row.id) || (row.composer === 'Scarlatti' && /奏鸣曲|sonat/i.test(title)))
        return value === 'piano';
      return value === 'unknown';
    }
  }
}
export async function discover(
  db: D1Database,
  composer: string | null,
  collection: string | null,
  selected: Selections,
  view: string | null,
) {
  const comparisons = studyData
    .filter((s) => s.comparison && (!selected.goal || s.goals.includes(selected.goal)))
    .map((s) => s.score);
  const candidates =
    view === 'compare' ? comparisons : view === 'practice' || selected.goal ? [...goals.keys()] : null;
  const bindings = [composer, collection].filter((s): s is string => !!s);
  const where = [composer && 'composer=?', collection && 'collection=?'].filter(Boolean);
  if (candidates) {
    where.push('id IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(candidates));
  }
  const query =
    `SELECT number,id,composer,collection,json_extract(metadata,'$.name') AS name,
    json_extract(metadata,'$.title') AS title FROM catalog_scores` +
    (where.length ? ' WHERE ' + where.join(' AND ') : '');
  const { results } = await db
    .prepare(query)
    .bind(...bindings)
    .all<Row>();
  const active = dimensions.filter((d) => selected[d]);
  return results
    .filter((row) => {
      const title = [row.name, row.title, row.collection].join(' ');
      return active.every((d) => inFacet(row, d, selected[d]!, title));
    })
    .map((row) => row.number);
}
