import { Badge } from '@astryxdesign/core/Badge';
import {
  CircleAlert,
  Image as ImageIcon,
  Layers2,
  LoaderCircle,
  Play,
  ShieldCheck,
  Sparkles,
  Target,
  type LucideIcon,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { safeCall } from '@/app/actions';
import { classNames } from '@/app/format';
import type { RecipeInfo } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';

const CATEGORY_META: Record<RecipeInfo['category'], { label: string; icon: LucideIcon }> = {
  publication: { label: 'Publication', icon: ImageIcon },
  ligand: { label: 'Ligand pocket', icon: Target },
  confidence: { label: 'Confidence', icon: ShieldCheck },
  comparison: { label: 'Comparison', icon: Layers2 },
};

export function RecipesPanel() {
  const recipes = useStudio((state) => state.recipes);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [category, setCategory] = useState<RecipeInfo['category'] | null>(null);

  const categories = useMemo(() => {
    const seen: RecipeInfo['category'][] = [];
    for (const recipe of recipes) {
      if (!(recipe.category in CATEGORY_META)) continue;
      if (!seen.includes(recipe.category)) seen.push(recipe.category);
    }
    return seen;
  }, [recipes]);

  const visibleRecipes = category
    ? recipes.filter((recipe) => recipe.category === category)
    : recipes;

  const run = async (recipe: RecipeInfo) => {
    if (!recipe.available || runningId) return;
    setRunningId(recipe.id);
    await safeCall(() => studioApi.runRecipe(recipe.id), `Run recipe "${recipe.title}"`);
    setRunningId(null);
  };

  return (
    <ToolPanel toolId="recipes" title="Recipes" icon={Sparkles}>
      {recipes.length === 0 ? (
        <div className="ms-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <Sparkles size={16} strokeWidth={1.5} aria-hidden="true" />
          </span>
          <div className="ms-empty__title">No recipes yet</div>
        </div>
      ) : (
        <>
          {categories.length > 1 ? (
            <div className="ms-chip-row ms-recipe-cats" role="group" aria-label="Recipe categories">
              <button
                type="button"
                className={classNames('ms-chip-btn', category === null && 'is-active')}
                aria-pressed={category === null}
                onClick={() => setCategory(null)}
              >
                All recipes
              </button>
              {categories.map((key) => {
                const label = CATEGORY_META[key]!.label;
                return (
                  <button
                    key={key}
                    type="button"
                    className={classNames('ms-chip-btn', category === key && 'is-active')}
                    aria-pressed={category === key}
                    onClick={() => setCategory((current) => (current === key ? null : key))}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="ms-recipes">
            {visibleRecipes.map((recipe) => {
              const meta = CATEGORY_META[recipe.category] ?? {
                label: recipe.category,
                icon: Sparkles,
              };
              const CategoryIcon = meta.icon;
              const isRunning = runningId === recipe.id;
              const reason = recipe.reason ?? 'Needs more data';
              return (
                <article
                  key={recipe.id}
                  className={classNames(
                    'ms-recipe',
                    !recipe.available && 'is-unavailable',
                    isRunning && 'is-running',
                  )}
                  data-recipe-id={recipe.id}
                  title={recipe.description}
                >
                  <span className="ms-recipe__icon" aria-hidden="true">
                    <CategoryIcon size={15} strokeWidth={1.5} />
                  </span>
                  <div className="ms-recipe__titles">
                    <h3 className="ms-recipe__title">{recipe.title}</h3>
                    <Badge label={meta.label} variant="neutral" className="ms-recipe__badge" />
                  </div>
                  {recipe.available ? (
                    <button
                      type="button"
                      className="ms-btn ms-btn--sm ms-recipe__run"
                      disabled={Boolean(runningId)}
                      aria-label={`Run ${recipe.title}`}
                      title={`Run ${recipe.title} — ${recipe.description}`}
                      onClick={() => void run(recipe)}
                    >
                      {isRunning ? (
                        <LoaderCircle size={14} strokeWidth={1.5} className="ms-spin-icon" aria-hidden="true" />
                      ) : (
                        <Play size={13} strokeWidth={1.5} aria-hidden="true" />
                      )}
                      {isRunning ? 'Running…' : 'Run'}
                    </button>
                  ) : (
                    <p className="ms-recipe__reason" title={reason}>
                      <CircleAlert size={14} strokeWidth={1.5} aria-hidden="true" />
                      <span className="ms-clamp-text">{reason}</span>
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
    </ToolPanel>
  );
}
