import { Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { classNames } from '@/app/format';
import { safeCall } from '@/app/actions';
import {
  MORE_CATALOG,
  MORE_GROUPS,
  availabilityLabel,
  type ToolMeta,
} from '@/app/toolCatalog';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';

type ScopeFilter = 'all' | 'available' | 'planned';

const SCOPE_FILTERS: { id: ScopeFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'available', label: 'Available' },
  { id: 'planned', label: 'Planned' },
];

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
  const [scope, setScope] = useState<ScopeFilter>('all');

  // Without a search, More only lists the planned P2/P3 catalogue — the rail
  // already exposes every available tool, so duplicating them here was noise.
  // Searching (or filtering by availability) looks through the full catalogue
  // so rail tools remain reachable by name.
  const groups = useMemo(() => {
    const trimmed = query.trim();
    const searching = trimmed !== '' || scope !== 'all';
    const source = searching
      ? [
          {
            title: scope === 'planned' ? 'Planned tools' : 'Search results',
            items: MORE_CATALOG,
          },
        ]
      : MORE_GROUPS;
    return source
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
  }, [query, scope]);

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
    setScope('all');
  };

  return (
    <ToolPanel
      toolId="more"
      title="More"
      icon={Search}
      note={
        <>
          Available tools live on the left rail — search here to find any of them. P2 analyses
          (SASA, pocket finding, validation, mutation, electrostatics, density, MSA and
          trajectories) and P3 integrations are planned and not implemented in this build.
        </>
      }
    >
      <div className="ms-more-filters">
        <label className="ms-search-box">
          <Search size={16} aria-hidden="true" />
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
        <div className="ms-seg" role="group" aria-label="Filter by availability">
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
      </div>

      {groups.length === 0 ? (
        <div className="ms-empty" data-testid="more-empty">
          <span className="ms-empty__icon">
            <Search size={16} />
          </span>
          <div className="ms-empty__title">No matching tools</div>
          <p>Try a different keyword or clear the filters.</p>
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
                    >
                      <span className="ms-more-item__icon" aria-hidden="true">
                        <Icon size={16} strokeWidth={1.85} />
                      </span>
                      <div className="ms-more-item__text">
                        <div className="ms-more-item__head">
                          <span className="ms-more-item__label">{meta.label}</span>
                          <span className="ms-more-item__phase">{meta.phase}</span>
                          {available ? null : (
                            <span
                              className="ms-badge"
                              title="Planned P2/P3 analysis; not implemented in this build."
                            >
                              {availabilityLabel(meta)}
                            </span>
                          )}
                        </div>
                        <p className="ms-more-item__desc">{meta.description}</p>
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
                        <span className="ms-more-item__unavailable" aria-label="Unavailable">
                          —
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
