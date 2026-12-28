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
import { useState } from 'react';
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
          <span className="ms-empty__icon">
            <Sparkles size={16} />
          </span>
          <div className="ms-empty__title">No recipes yet</div>
        </div>
      ) : (
        <div className="ms-recipes">
          {recipes.map((recipe) => {
            const meta = CATEGORY_META[recipe.category] ?? {
              label: recipe.category,
              icon: Sparkles,
            };
            const CategoryIcon = meta.icon;
            const isRunning = runningId === recipe.id;
            return (
              <article
                key={recipe.id}
                className={classNames('ms-recipe', !recipe.available && 'is-unavailable')}
                data-recipe-id={recipe.id}
                title={recipe.description}
              >
                <span className="ms-recipe__icon" aria-hidden="true">
                  <CategoryIcon size={15} strokeWidth={1.5} />
                </span>
                <div className="ms-recipe__titles">
                  <h3 className="ms-recipe__title">{recipe.title}</h3>
                  <span className="ms-recipe__category">{meta.label}</span>
                </div>
                {recipe.available ? (
                  <button
                    type="button"
                    className="ms-btn ms-btn--sm ms-recipe__run"
                    disabled={Boolean(runningId)}
                    aria-label={`Run ${recipe.title}`}
                    onClick={() => void run(recipe)}
                  >
                    {isRunning ? (
                      <LoaderCircle size={14} className="ms-spin-icon" />
                    ) : (
                      <Play size={13} />
                    )}
                    {isRunning ? 'Running…' : 'Run'}
                  </button>
                ) : (
                  <p className="ms-recipe__reason">
                    <CircleAlert size={14} />
                    <span>{recipe.reason ?? 'Needs more data'}</span>
                  </p>
                )}
              </article>
            );
          })}
        </div>
      )}
    </ToolPanel>
  );
}
