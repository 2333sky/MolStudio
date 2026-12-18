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
    <ToolPanel
      toolId="recipes"
      title="Recipes"
      icon={Sparkles}
      note={
        <>
          Each run is recorded as replayable PML (Open → Export PML) and echoes the last command
          next to PyMOL&gt;. Running a recipe is one undoable transaction.
        </>
      }
    >
      <p className="ms-tool-panel__desc">
        One-click scientific views compiled from standard commands into a single undo step.
      </p>

      {recipes.length === 0 ? (
        <div className="ms-empty">
          <span className="ms-empty__icon">
            <Sparkles size={16} />
          </span>
          <div className="ms-empty__title">No recipes available</div>
          <p>The engine registers recipes when the store is ready.</p>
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
              >
                <header className="ms-recipe__top">
                  <span className="ms-recipe__icon" aria-hidden="true">
                    <CategoryIcon size={16} strokeWidth={1.85} />
                  </span>
                  <div className="ms-recipe__titles">
                    <h3 className="ms-recipe__title">{recipe.title}</h3>
                    <span className="ms-recipe__category">{meta.label}</span>
                  </div>
                </header>
                <p className="ms-recipe__desc">{recipe.description}</p>
                {recipe.available ? (
                  <button
                    type="button"
                    className="ms-btn ms-btn--sm ms-recipe__run"
                    disabled={Boolean(runningId)}
                    onClick={() => void run(recipe)}
                  >
                    {isRunning ? (
                      <>
                        <LoaderCircle size={16} className="ms-spin-icon" /> Running…
                      </>
                    ) : (
                      <>
                        <Play size={16} /> Run recipe
                      </>
                    )}
                  </button>
                ) : (
                  <p className="ms-recipe__reason">
                    <CircleAlert size={16} />
                    <span>{recipe.reason ?? 'Required data is missing from the loaded structure.'}</span>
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
