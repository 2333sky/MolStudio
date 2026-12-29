# Surface / Graphics Architecture Modules

This document describes the module boundaries introduced when splitting surface coloring, graphics settings, and clipping out of `StudioSession` and `MolstarAdapter` (issue #72). `StudioApi` signatures, Mol* ref/tag naming, FieldRepository owner IDs, and the project JSON format (`molstudio-project`, `schemaVersion: 1`) are unchanged.

## Module map and dependency direction

Dependencies point strictly downward. Pure domain modules never import React, Zustand, Mol*, engine adapters, or persistence. The render layer (`SurfaceRenderer`) never touches IndexedDB, grid-cache persistence, FieldRepository, solver clients, or `fetch`.

```mermaid
flowchart TB
  subgraph Domain["Domain (pure TS; no React / Mol* / Zustand / IO)"]
    SC["domain/surfaceColoring.ts<br/>layer model + normalizeSurfaceColoring"]
    SP["domain/surface/plan.ts<br/>pure layer patch / visibility / stale helpers"]
    CL["domain/clipping.ts + domain/clippingFit.ts<br/>clip normalization + fit math"]
    GS["domain/graphicsSettings.ts"]
  end

  subgraph Services["Orchestration services (explicit DI, attach / dispose)"]
    SS["SurfaceService<br/>src/graphics/surface/surfaceService.ts<br/>ES / KD / MLP compute + layer domain mutations"]
    GSvc["GraphicsService<br/>src/graphics/graphicsService.ts<br/>lighting / graphics preset & patch mutations"]
    CC["ClippingController<br/>src/graphics/clipping/clippingController.ts<br/>commit vs live preview coordination"]
  end

  Session["StudioSession<br/>src/stores/session.ts<br/>StudioApi facade, undo/redo, FieldRepository owners,<br/>project IO (openProjectFile / openProjectText / saveProject)"]
  Adapter["MolstarAdapter<br/>src/engine/molstarAdapter.ts<br/>ViewerPort, projection sync, clip scheduling,<br/>adapter field ownership & grid cache reloads"]
  SR["SurfaceRenderer<br/>src/engine/surfaceRenderer.ts<br/>consumes projection + SurfaceColoringState;<br/>maintains coloring Mol* comp/rep nodes & color themes"]

  SS --> Domain
  GSvc --> Domain
  CC --> Domain
  Session --> SS
  Session --> GSvc
  Session --> CC
  Adapter --> SR
  SR --> Domain
  Session --> Adapter
  Adapter --> FieldRepo["FieldRepository (field ownership)<br/>Mol* plugin state tree"]
  SR --> MolStar["Mol* StateTransforms<br/>(only inside SurfaceRenderer)"]
```

## Explicit dependency injection and lifecycle

Every extracted service/controller/renderer exposes `attach()` and idempotent `dispose()`:

| Module | Location | Key injected dependencies | Cleanup performed by `dispose()` |
| --- | --- | --- | --- |
| `SurfaceService` | `src/graphics/surface/surfaceService.ts` | `getDomain`, `runDomainMutation`, `getViewer`, `publish`, `scheduleViewerSync`, `syncFieldOwnership`, `getProjectEpoch`, `getElectrostaticsFingerprintForObject`, `setMlpComputeStatus` / `getMlpComputeStatus` (type-only `MlpComputeStatus` import, no Zustand runtime), optional `mlpComputeRunner` | Cancels `mlpActiveJob` worker/run, clears `hydrophobMapCache`, sets `disposed = true`. All public mutators no-op while disposed; `onDomainCommitted` ignores commits while disposed. |
| `GraphicsService` | `src/graphics/graphicsService.ts` | `getDomain`, `runDomainMutation`, `showToast`, `runGuiCommand` | Sets `disposed = true`; all preset/lighting/settings mutators become no-ops. No subscriptions or timers. |
| `ClippingController` | `src/graphics/clipping/clippingController.ts` | `getDomain`, `getViewer`, `isViewerReady`, `runDomainMutation`, `recordGuiOperation`, `publish`, `requestViewerSync`, `pruneSelection` | Idempotent; clears `previewActive`, calls `viewer.cancelClippingPreview()` best-effort, sets `disposed = true` so later `setClipping`/`previewClipping`/`fitClippingToSelection` calls are ignored. |
| `SurfaceRenderer` | `src/engine/surfaceRenderer.ts` | `getPlugin`, `getRecords`, `getObjectVisible`, `getCurrentClipParam`, `deleteRefs`, `bundleForStructure`, `getEsGrid`, `isEsGridValid`, `getMlpGrid`, `requestEsGridReload`, `requestMlpGridReload`, `syncFieldOwnership`, `setClipSignatures`, `reportError` | Sets `attached = false` (blocks `syncSurfaceColoring` while detached), clears hydrophobicity KD atom indices, `coloringNodes`, MLP target fingerprint memos, and ES grid check WeakMap. Called from `MolstarAdapter.unmount()`, which then unsubscribes `interactionSubs`, clears listeners, calls `plugin.clear()`/`plugin.dispose()`, and releases `VIEW_ADAPTER_SURFACE_OWNER`. |

`StudioSession.dispose()` disposes the three orchestration services **before** `unmountViewer()` (so `ClippingController` can still reach the live viewer to cancel an uncommitted preview), then clears its toast timer and `listeners` set. `mountViewer()` calls `attach()` on the services so a session can be re-mounted cleanly after teardown.

## Boundaries retained on `StudioSession` and `MolstarAdapter`

- **`StudioSession` keeps**: `StudioApi` method names/signatures, undo/redo stacks and `commitDomain` / `runDomainMutation`, domain object/selection/scene ownership, `syncFieldOwnership()` (domain `surface-layer:*`, `scene:*`, `history:*`, `VIEW_SURFACE_OWNER` cleanup), `serializeCurrentProjectJson` / `openProjectFile` / `openProjectText` / `saveProject` (untouched for parallel project-IO work), and thin delegate methods to the services.
- **`MolstarAdapter` keeps**: `ViewerPort` implementation, projection sync orchestration, clipping plane scheduling and perf counters (`getClippingPerfCounters` / `resetClippingPerfCounters`), `syncAdapterFieldOwnership` (`VIEW_ADAPTER_SURFACE_OWNER` pinning), `requestEsGridReload` / `requestMlpGridReload` and their `*InFlight` sets, `deleteRefs`, and structure bundle creation. `SurfaceRenderer` triggers cache reloads and field-ownership reconciliation exclusively through injected callbacks.
- **`coloringNodes` compatibility**: `SurfaceRenderer.coloringNodes` is a `Map` keyed `<layerId>::<objectId>` holding `{ objectId, compRef, repRef, geometrySig, colorSig }`; `MolstarAdapter` exposes its private `coloringNodes` getter returning that exact Map so existing adapter bookkeeping and tests see identical data.

## FieldRepository ownership table

| Owner ID | Constant / helper | Managed by | Fields pinned | Released when |
| --- | --- | --- | --- | --- |
| `surface-layer:<layerId>` | `surfaceLayerFieldOwner(layerId)` | `StudioSession` / `SurfaceService` domain sync | Active persistent surface layers (ES grid / MLP field per layer) | Layer removed or layer field superseded; released by layer/domain ownership diffing |
| `view:adapter-surface` | `VIEW_ADAPTER_SURFACE_OWNER` | `MolstarAdapter` (`syncAdapterFieldOwnership`, reload methods) | Adapter-referenced surface grids needed for rendering/reload | `unmount()` / adapter ownership sync when no longer referenced |
| `scene:<sceneId>` | scene owner token in `StudioSession` | `StudioSession` scene capture / recall | Fields referenced by saved scene surface snapshots | Scene deleted / superseded on recall |
| `history:<token>` | history owner token in `StudioSession` | `StudioSession` undo/redo history | Fields referenced by undo/redo snapshots | History entry evicted / cleared |
| `view:surface` | `VIEW_SURFACE_OWNER` | Legacy single-slot view owner | Legacy view-slot grid pin (compatibility) | Released by surface clear / layer sync |

## Verification

- `src/tests/unit/surface-graphics-contract.test.ts` — command-sequence domain golden snapshots, legacy `schemaVersion: 1` single-slot migration, preview vs commit/undo behavior, and adapter Mol* render-op trace compared against pre-refactor golden fixtures.
- `src/tests/unit/architecture-boundaries.test.ts` — static source/import checks enforcing the boundaries above plus facade/delegate wiring.
- `src/tests/unit/surface-graphics-lifecycle.test.ts` — 4-cycle mount/mutate/dispose tests for `StudioSession`, `SurfaceService`, and `SurfaceRenderer`/`MolstarAdapter` (subscription counts return to baseline, no post-dispose callbacks or domain mutations, zero residual surface Mol* refs or `coloringNodes` entries).
