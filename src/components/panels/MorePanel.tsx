import { Badge } from '@astryxdesign/core/Badge';
import { Ellipsis, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { classNames } from '@/app/format';
import { safeCall } from '@/app/actions';
import {
  MORE_AVAILABLE_GROUPS,
  MORE_ROADMAP_GROUP,
  TOOL_BY_ID,
  type ToolMeta,
} from '@/app/toolCatalog';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';

type ScopeFilter = 'available' | 'roadmap' | 'all';

const SCOPE_FILTERS: { id: ScopeFilter; label: string }[] = [
  { id: 'available', label: 'Available' },
  { id: 'roadmap', label: 'Roadmap' },
  { id: 'all', label: 'All' },
];

const CATEGORY_FILTERS: string[] = MORE_AVAILABLE_GROUPS.map((group) => group.title);

/** Catalogue groups are titled "P2 · Planned analysis"; drop the phase jargon. */
function matchesQuery(meta: ToolMeta, query: string): boolean {
  if (!query) return true;
  const haystack = [
    meta.label,
    meta.hint,
    meta.description,
    meta.phase,
    ...(meta.keywords ?? []),
  ]
    .join(' ')
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => haystack.includes(token));
}

function matchesScope(meta: ToolMeta, scope: ScopeFilter): boolean {
  if (scope === 'all') return true;
  if (scope === 'available') return meta.availability === 'available';
  return meta.availability !== 'available';
}

export function MorePanel() {
  const activeTool = useStudio((state) => state.activeTool);
  const measurePicks = useStudio((state) => state.measurePicks);
  const sequenceVisible = useStudio((state) => state.sequenceVisible);

  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<ScopeFilter>('available');
  const [category, setCategory] = useState<string | null>(null);

  const activeCategory = scope === 'roadmap' ? null : category;

  // Default to implemented Available tools; unimplemented P2/P3 items live
  // under Roadmap (or All / Roadmap scope, and search within that scope).
  const groups = useMemo(() => {
    const trimmed = query.trim();
    const source =
      scope === 'available'
        ? MORE_AVAILABLE_GROUPS
        : scope === 'roadmap'
          ? [MORE_ROADMAP_GROUP]
          : [...MORE_AVAILABLE_GROUPS, MORE_ROADMAP_GROUP];
    return source
      .filter((group) => activeCategory === null || group.title === activeCategory)
      .map((group) => ({
        title: group.title,
        items: group.items.filter(
          (item) =>
            item.action !== 'more' &&
            matchesScope(item, scope) &&
            matchesQuery(item, trimmed),
        ),
      }))
      .filter((group) => group.items.length > 0);
  }, [query, scope, activeCategory]);

  const visibleCount = useMemo(
    () => groups.reduce((total, group) => total + group.items.length, 0),
    [groups],
  );

  const openItem = async (meta: ToolMeta) => {
    if (meta.availability !== 'available') return;

    if (meta.action === 'sequence') {
      await safeCall(() => studioApi.setSequenceVisible(!sequenceVisible), 'Toggle sequence');
      return;
    }

    if (meta.action === 'tool') {
      if (meta.toolId === 'measure') {
        if (measurePicks.length > 0 || activeTool === 'measure') studioApi.cancelMeasure();
        await safeCall(() => studioApi.setActiveTool('measure'), 'Activate Measure');
        studioApi.openToolPanel(null);
      } else if (meta.toolId === 'pick') {
        if (activeTool === 'measure' && measurePicks.length > 0) studioApi.cancelMeasure();
        await safeCall(() => studioApi.setActiveTool('pick'), 'Activate Pick');
        studioApi.openToolPanel('pick');
      }
      return;
    }

    if (meta.action === 'panel' && meta.toolId) {
      if (activeTool === 'measure') {
        if (measurePicks.length > 0) studioApi.cancelMeasure();
        studioApi.setActiveTool(null);
      } else if (activeTool === 'pick') {
        studioApi.setActiveTool(null);
      }
      studioApi.openToolPanel(meta.toolId);
    }
  };

  const resetFilters = () => {
    setQuery('');
    setScope('available');
    setCategory(null);
  };

  const MoreIcon = TOOL_BY_ID.get('more')?.icon ?? Ellipsis;

  return (
    <ToolPanel toolId="more" title="More" icon={MoreIcon}>
      <div className="ms-more-filters">
        <label className="ms-search-box">
          <Search size={14} strokeWidth={1.5} aria-hidden="true" />
          <input
            className="ms-input"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search tools"
            aria-label="Search tools and analyses"
            spellCheck={false}
          />
        </label>
        <div className="ms-seg ms-seg--block" role="group" aria-label="Filter by availability">
          {SCOPE_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={classNames('ms-seg__btn', scope === item.id && 'is-active')}
              aria-pressed={scope === item.id}
              onClick={() => setScope(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {scope !== 'roadmap' ? (
          <div className="ms-chip-row ms-more-cats" role="group" aria-label="Filter by category">
            {CATEGORY_FILTERS.map((title) => {
              const active = activeCategory === title;
              return (
                <button
                  key={title}
                  type="button"
                  className={classNames('ms-chip-btn ms-more-cat', active && 'is-active')}
                  aria-pressed={active}
                  onClick={() => setCategory((current) => (current === title ? null : title))}
                >
                  {title}
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="ms-more-summary">
          <span className="ms-more-summary__label">Shown</span>
          <Badge label={visibleCount} variant="neutral" className="ms-count-badge" />
        </div>
      </div>

      {groups.length === 0 ? (
        <div className="ms-empty" data-testid="more-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <Search size={16} strokeWidth={1.5} aria-hidden="true" />
          </span>
          <div className="ms-empty__title">No matching tools</div>
          <div className="ms-empty__actions">
            <button type="button" className="ms-btn ms-btn--sm" onClick={resetFilters}>
              Clear filters
            </button>
          </div>
        </div>
      ) : (
        <div className="ms-more-groups">
          {groups.map((group) => (
            <section key={group.title} className="ms-more-group" aria-label={group.title}>
              <h3 className="ms-section-label ms-more-group__title">{group.title}</h3>
              <ul className="ms-more-list">
                {group.items.map((meta) => {
                  const Icon = meta.icon;
                  const available = meta.availability === 'available';
                  return (
                    <li
                      key={meta.id}
                      className={classNames('ms-more-item', !available && 'is-unavailable')}
                      data-more-id={meta.id}
                      data-more-availability={meta.availability}
                      title={`${meta.hint} — ${meta.description}`}
                    >
                      <span className="ms-more-item__icon" aria-hidden="true">
                        <Icon size={15} strokeWidth={1.5} />
                      </span>
                      <div className="ms-more-item__text">
                        <span className="ms-more-item__label">{meta.label}</span>
                      </div>
                      {available ? (
                        <button
                          type="button"
                          className="ms-btn ms-btn--sm ms-more-item__action"
                          onClick={() => void openItem(meta)}
                          aria-label={`${meta.action === 'sequence' ? (sequenceVisible ? 'Hide' : 'Show') : 'Open'} ${meta.label}`}
                        >
                          {meta.action === 'sequence' ? (sequenceVisible ? 'Hide' : 'Show') : 'Open'}
                        </button>
                      ) : (
                        <span className="ms-more-item__phase" title="Planned — not available yet">
                          {meta.phase}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </ToolPanel>
  );
}
