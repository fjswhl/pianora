import { BookOpen, Disc3, Layers3, ListMusic, SlidersHorizontal, X } from 'lucide-react';
import { dimensions, facets, type Dimension, type Selections } from '../../../catalog/discovery';
import { t } from '../../i18n';
import { Button } from '../ui/button';
import { Select, SelectOption } from '../ui/select';

const modes = {
  period: { label: '按时期', icon: Layers3 },
  genre: { label: '按体裁', icon: ListMusic },
  goal: { label: '按练习目标', icon: BookOpen },
  compare: { label: '演绎对照', icon: Disc3 },
} as const;
export type Mode = keyof typeof modes;
const refinements = {
  level: '参考难度',
  duration: '参考时长',
  key: '调性',
  meter: '起始拍号',
  setting: '编制',
} as const;
const periods: Record<string, string> = {
  baroque: '≈ 1600–1750',
  classical: '≈ 1750–1820',
  romantic: '≈ 1820–1900',
  modern: '1900–',
};
function options(d: Dimension) {
  return Object.entries(facets[d]);
}
interface Props {
  mode: Mode;
  changeMode: (mode: Mode) => void;
  selected: Selections;
  select: (dimension: Dimension, value: string) => void;
  clear: () => void;
  filtered: boolean;
}
export function Discovery({ mode, changeMode, selected, select, clear, filtered }: Props) {
  return (
    <section className="discovery rounded-xl bg-card" aria-label={t('曲谱分类')}>
      <div className="discovery-nav" role="group" aria-label={t('曲谱分类')}>
        {(Object.keys(modes) as Mode[]).map((id) => {
          const { icon: Icon, label } = modes[id];
          return (
            <Button key={id} variant="ghost" aria-pressed={mode === id} onClick={() => changeMode(id)}>
              <Icon />
              {t(label)}
            </Button>
          );
        })}
      </div>
      {mode === 'compare' ? (
        <div className="discovery-intro">
          <h3>{t('同一句，三种收尾')}</h3>
          <p>{t('听巴赫怎样回到主和弦。切换三个版本，比较句尾放慢的位置。')}</p>
        </div>
      ) : (
        <div className="discovery-choices" role="group" aria-label={t(modes[mode].label)}>
          {options(mode).map(([id, label]) => (
            <Button
              key={id}
              variant="toggle"
              aria-pressed={selected[mode] === id}
              onClick={() => select(mode, selected[mode] === id ? '' : id)}
            >
              {t(label)}
              {mode === 'period' && periods[id] && <small aria-hidden="true">{periods[id]}</small>}
            </Button>
          ))}
        </div>
      )}
      {mode === 'period' && (
        <p className="discovery-caption">{t('时期为近似分界，跨时期作品可归入两组。')}</p>
      )}
      <details className="discovery-refine">
        <summary>
          <SlidersHorizontal size={15} />
          {t('更多筛选')}
        </summary>
        <div className="discovery-fields">
          {(Object.keys(refinements) as (keyof typeof refinements)[]).map((d) => (
            <label className="catalog-select" key={d}>
              {t(refinements[d])}
              <Select
                aria-label={t(refinements[d])}
                value={selected[d] ?? ''}
                onValueChange={(v) => select(d, v)}
              >
                <SelectOption value="">{t('全部')}</SelectOption>
                {options(d).map(([id, label]) => (
                  <SelectOption key={id} value={id}>
                    {t(label)}
                  </SelectOption>
                ))}
              </Select>
            </label>
          ))}
        </div>
      </details>
      {filtered && (
        <div className="discovery-active">
          {dimensions
            .filter((d) => selected[d])
            .map((d) => {
              const label = options(d).find(([id]) => id === selected[d])![1];
              return (
                <Button
                  key={d}
                  variant="secondary"
                  size="sm"
                  aria-label={t('移除筛选：{0}', t(label))}
                  onClick={() => select(d, '')}
                >
                  {t(label)}
                  <X size={12} />
                </Button>
              );
            })}
          <Button size="sm" variant="ghost" onClick={clear}>
            {t('清除筛选')}
          </Button>
        </div>
      )}
    </section>
  );
}
