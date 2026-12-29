/**
 * FieldRepository — single registry, ownership, byte-budget LRU cache and
 * IndexedDB persistence authority for surface potential fields (ES and MLP).
 *
 * Key conventions and contracts:
 * - Entries are keyed by content-addressed `fieldKey` (`esg:<sha256>` for ES,
 *   `mlp:v2:<sha256>` for MLP by default; explicit `fieldKey` overrides are
 *   supported for adapter compatibility).
 * - Byte accounting formula: `byteLength = values.byteLength` (the byte length of
 *   the Float32 voxel payload, i.e. `nx * ny * nz * 4`). Total `usedBytes` and
 *   `unreferencedBytes` are computed directly from cached entries.
 * - Ownership: `acquire(fieldKey, ownerId)` is idempotent per `(fieldKey, ownerId)`
 *   pair (`Set` of owners). `release(fieldKey, ownerId)` is an idempotent no-op
 *   when the pair is not held and never affects other owners.
 * - `ownerId` namespaces:
 *     `view:surface`              active domain surface coloring (session-owned)
 *     `view:adapter-surface`      active adapter surface field ref (synced on projection, Clear/unmount)
 *     `scene:<sceneId>`           saved scene snapshot referencing the grid
 *     `history:<token>`           undo/redo entry (or scene history) referencing it
 *     `es:controller:applied`     ES controller applied-grid ownership
 *     `es:controller:candidate:*` transactional apply candidate ownership
 *     `legacy:es-pin` / `legacy:mlp-pin`  legacy pin() helper bridge owners
 *   Only entries with zero owners (`owners.size === 0`) are eligible for LRU
 *   eviction, which enforces `unreferencedBytes <= maxBytes` and
 *   `unreferencedCount <= maxUnreferencedCount` whenever referenced grids allow.
 * - Staleness: `projectEpoch` advances on `beginProjectEpoch()` (project switch /
 *   new project) and per-key invalidation tokens advance on `invalidate` /
 *   `clearMemory` / `removeFromMemory`. Async IndexedDB loads re-check both tokens
 *   and caller `isCurrent` guards after every `await` before registering into
 *   live memory.
 */

import {
  ElectrostaticGridError,
  validateElectrostaticGrid,
  type ElectrostaticGridV1,
} from '@/domain/electrostatics';
import {
  isMlpFieldConsistentWithKey,
  mlpGridStorageKey,
  type MlpField,
} from '@/domain/mlpField';
import {
  createPreparedGridSampler,
  gridStorageKey,
  type PreparedGridSampler,
} from '@/graphics/electrostatics/sampling';
import {
  loadEsGridFromCache,
  loadMlpGridFromCache,
  type StoredEsGrid,
  type StoredMlpGrid,
} from '@/persistence/surfaceGrids';
import {
  clearSurfaceGridCacheStatus,
  getSurfaceGridCacheStatus,
  persistEsGridCache,
  persistMlpGridCache,
} from '@/persistence/surfaceGridStatus';
import * as surfaceGridsPersistence from '@/persistence/surfaceGrids';

export type FieldKind = 'es' | 'mlp';

export const VIEW_SURFACE_OWNER = 'view:surface';
export const VIEW_ADAPTER_SURFACE_OWNER = 'view:adapter-surface';
export const ES_CONTROLLER_APPLIED_OWNER = 'es:controller:applied';
export const LEGACY_ES_PIN_OWNER = 'legacy:es-pin';
export const LEGACY_MLP_PIN_OWNER = 'legacy:mlp-pin';

export const sceneFieldOwner = (sceneId: string): string => `scene:${sceneId}`;
export const historyFieldOwner = (token: string): string => `history:${token}`;

/** Namespace prefixes that represent passive historical/scene retention, not active view pins. */
const PASSIVE_OWNER_PREFIXES = ['history:', 'scene:'];

export interface FieldMeta {
  kind: FieldKind;
  fieldKey: string;
  byteLength: number;
  origin: [number, number, number];
  dims: [number, number, number];
  spacing: [number, number, number];
  dtype: 'float32';
  structureRevision?: string | number;
  structureFingerprint?: string;
  targetFingerprint?: string;
  /** Project epoch at registration time. */
  epoch: number;
}

export interface FieldEntrySnapshot {
  kind: FieldKind;
  fieldKey: string;
  meta: FieldMeta;
  refCount: number;
  owners: string[];
  lastUsedAt: number;
}

interface FieldEntry {
  kind: FieldKind;
  fieldKey: string;
  meta: FieldMeta;
  grid?: ElectrostaticGridV1;
  sampler?: PreparedGridSampler;
  field?: MlpField;
  owners: Set<string>;
  lastUsedAt: number;
  persistedSignature?: string;
}

export interface FieldRepositoryOptions {
  /** Max bytes allowed for UNREFERENCED cached grids (referenced grids are never evicted). */
  maxBytes: number;
  /** Max number of unreferenced grids kept in memory. */
  maxUnreferencedCount: number;
}

export const DEFAULT_FIELD_REPOSITORY_OPTIONS: FieldRepositoryOptions = {
  maxBytes: 512 * 1024 * 1024,
  maxUnreferencedCount: 16,
};

export type FieldRepositoryOptionPatch = Partial<FieldRepositoryOptions>;

export interface RegisterFieldInput {
  kind: FieldKind;
  /** ES grid payload (required when kind === 'es'). */
  grid?: ElectrostaticGridV1;
  /** MLP field payload (required when kind === 'mlp'). */
  field?: MlpField;
  /** Explicit storage key override (defaults to content-addressed hash). */
  fieldKey?: string;
  structureRevision?: string | number;
  structureFingerprint?: string;
  targetFingerprint?: string;
  /** When true, persist to IndexedDB (single-flight + content dirty-checked). */
  persist?: boolean;
  persistMeta?: { jobId?: string; solverUrl?: string };
  /** Optional owner acquired synchronously on successful registration. */
  ownerId?: string;
}

export interface RegisterFieldResult {
  fieldKey: string;
  meta: FieldMeta;
  persisted: Promise<boolean> | null;
}

export interface LoadFromCacheOptions<T> {
  /** Extra validation on the candidate after base shape/content checks, before memory insert. */
  validate?: (candidate: T) => boolean;
  /** Caller staleness guard (e.g. domain fieldKey / generation still current). */
  isCurrent?: () => boolean;
  /** Return an already-cached in-memory entry without reading IndexedDB when true. */
  preferMemory?: boolean;
}

export type LoadEsFromCacheResult = {
  fieldKey: string;
  grid: ElectrostaticGridV1;
  sampler: PreparedGridSampler;
};
export type LoadMlpFromCacheResult = { fieldKey: string; field: MlpField };

export interface FieldRepositoryDebugCounters {
  loadsStarted: number;
  indexedDbReads: number;
  persistWrites: number;
  dedupHits: number;
  evictions: number;
  staleResultsDropped: number;
  activeFieldCount: number;
  referencedFieldCount: number;
  usedBytes: number;
  unreferencedBytes: number;
  unreferencedCount: number;
  totalRefCount: number;
  refCountByOwner: Record<string, number>;
}

interface CounterTotals {
  loadsStarted: number;
  indexedDbReads: number;
  persistWrites: number;
  dedupHits: number;
  evictions: number;
  staleResultsDropped: number;
}

type RawLoadedField =
  | { kind: 'es'; grid: ElectrostaticGridV1 }
  | { kind: 'mlp'; field: MlpField };

function isPassiveOwner(ownerId: string): boolean {
  return PASSIVE_OWNER_PREFIXES.some((prefix) => ownerId.startsWith(prefix));
}

function validateMlpShape(field: MlpField | undefined): MlpField {
  if (!field || typeof field !== 'object') {
    throw new Error('Invalid MLP field: missing field payload.');
  }
  const { origin, spacing, dimensions, values } = field;
  if (
    !Array.isArray(dimensions) ||
    dimensions.length !== 3 ||
    !dimensions.every((n) => Number.isSafeInteger(n) && n >= 1)
  ) {
    throw new Error('Invalid MLP field: dimensions must be three positive integers.');
  }
  const total = dimensions[0]! * dimensions[1]! * dimensions[2]!;
  if (!Number.isSafeInteger(total) || !values || values.length !== total) {
    throw new Error('Invalid MLP field: values length does not match dimensions.');
  }
  if (typeof spacing !== 'number' || !Number.isFinite(spacing) || spacing <= 0) {
    throw new Error('Invalid MLP field: spacing must be a positive finite number.');
  }
  if (
    !Array.isArray(origin) ||
    origin.length !== 3 ||
    !origin.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    throw new Error('Invalid MLP field: origin must be three finite numbers.');
  }
  const normalizedValues =
    values instanceof Float32Array ? values : new Float32Array(Array.from(values));
  return { origin: [origin[0], origin[1], origin[2]], spacing, dimensions: [...dimensions] as [number, number, number], values: normalizedValues };
}

function esByteLength(grid: ElectrostaticGridV1): number {
  return grid.values instanceof Float32Array
    ? grid.values.byteLength
    : grid.values.length * 4;
}

export class FieldRepository {
  private readonly entries = new Map<string, FieldEntry>();
  private options: FieldRepositoryOptions = { ...DEFAULT_FIELD_REPOSITORY_OPTIONS };
  private projectEpoch = 0;
  private readonly keyTokens = new Map<string, number>();
  private readonly loadInFlight = new Map<string, Promise<RawLoadedField | null>>();
  private readonly persistInFlight = new Map<string, Promise<boolean>>();
  private lruClock = 0;

  private counters: CounterTotals = {
    loadsStarted: 0,
    indexedDbReads: 0,
    persistWrites: 0,
    dedupHits: 0,
    evictions: 0,
    staleResultsDropped: 0,
  };

  constructor(options: FieldRepositoryOptionPatch = {}) {
    this.options = {
      maxBytes: Math.max(0, options.maxBytes ?? DEFAULT_FIELD_REPOSITORY_OPTIONS.maxBytes),
      maxUnreferencedCount: Math.max(
        0,
        Math.floor(options.maxUnreferencedCount ?? DEFAULT_FIELD_REPOSITORY_OPTIONS.maxUnreferencedCount),
      ),
    };
  }

  // ---------------------------------------------------------------------------
  // Configuration & epochs

  configure(patch: FieldRepositoryOptionPatch): FieldRepositoryOptions {
    if (patch.maxBytes !== undefined) {
      if (!Number.isFinite(patch.maxBytes) || patch.maxBytes < 0) {
        throw new Error('FieldRepository maxBytes must be a non-negative finite number.');
      }
      this.options.maxBytes = Math.floor(patch.maxBytes);
    }
    if (patch.maxUnreferencedCount !== undefined) {
      if (!Number.isFinite(patch.maxUnreferencedCount) || patch.maxUnreferencedCount < 0) {
        throw new Error('FieldRepository maxUnreferencedCount must be a non-negative finite number.');
      }
      this.options.maxUnreferencedCount = Math.floor(patch.maxUnreferencedCount);
    }
    this.evictIfNeeded();
    return this.getOptions();
  }

  getOptions(): FieldRepositoryOptions {
    return { ...this.options };
  }

  getProjectEpoch(): number {
    return this.projectEpoch;
  }

  /** Bump project epoch and release all project-scoped ownerships, then enforce budget. */
  beginProjectEpoch(): number {
    this.projectEpoch += 1;
    for (const entry of this.entries.values()) {
      entry.owners.clear();
    }
    this.evictIfNeeded();
    return this.projectEpoch;
  }

  // ---------------------------------------------------------------------------
  // Registry (register / validation / metadata)

  register(input: RegisterFieldInput): RegisterFieldResult {
    const { kind } = input;
    let fieldKey: string;
    let meta: FieldMeta;
    const nowTick = ++this.lruClock;

    let entry = this.entries.get(input.fieldKey ?? '');
    const previousOwners = input.fieldKey ? entry?.owners : undefined;
    const previousPersistedSignature = input.fieldKey ? entry?.persistedSignature : undefined;

    if (kind === 'es') {
      if (!input.grid) throw new ElectrostaticGridError('INVALID_GRID', 'Missing ES grid payload.');
      const grid = validateElectrostaticGrid(input.grid);
      fieldKey = input.fieldKey ?? gridStorageKey(grid);
      const existing = this.entries.get(fieldKey);
      meta = {
        kind: 'es',
        fieldKey,
        byteLength: esByteLength(grid),
        origin: [grid.origin[0], grid.origin[1], grid.origin[2]],
        dims: [grid.dimensions[0], grid.dimensions[1], grid.dimensions[2]],
        spacing: [grid.spacing[0], grid.spacing[1], grid.spacing[2]],
        dtype: 'float32',
        structureFingerprint: grid.structureFingerprint,
        ...(input.structureRevision !== undefined ? { structureRevision: input.structureRevision } : {}),
        ...(input.targetFingerprint ? { targetFingerprint: input.targetFingerprint } : {}),
        epoch: this.projectEpoch,
      };
      const sampler = createPreparedGridSampler(grid);
      if (existing && existing.kind === 'es') {
        existing.grid = grid;
        existing.sampler = sampler;
        existing.meta = meta;
        existing.lastUsedAt = nowTick;
        entry = existing;
      } else {
        entry = {
          kind: 'es',
          fieldKey,
          grid,
          sampler,
          meta,
          owners: new Set(previousOwners ?? []),
          lastUsedAt: nowTick,
          ...(previousPersistedSignature ? { persistedSignature: previousPersistedSignature } : {}),
        };
        this.entries.set(fieldKey, entry);
      }
    } else if (kind === 'mlp') {
      const field = validateMlpShape(input.field);
      fieldKey = input.fieldKey ?? mlpGridStorageKey(field);
      const existing = this.entries.get(fieldKey);
      meta = {
        kind: 'mlp',
        fieldKey,
        byteLength: field.values.byteLength,
        origin: [field.origin[0], field.origin[1], field.origin[2]],
        dims: [field.dimensions[0], field.dimensions[1], field.dimensions[2]],
        spacing: [field.spacing, field.spacing, field.spacing],
        dtype: 'float32',
        ...(input.structureRevision !== undefined ? { structureRevision: input.structureRevision } : {}),
        ...(input.structureFingerprint ? { structureFingerprint: input.structureFingerprint } : {}),
        ...(input.targetFingerprint ? { targetFingerprint: input.targetFingerprint } : {}),
        epoch: this.projectEpoch,
      };
      if (existing && existing.kind === 'mlp') {
        existing.field = field;
        existing.meta = meta;
        existing.lastUsedAt = nowTick;
        entry = existing;
      } else {
        entry = {
          kind: 'mlp',
          fieldKey,
          field,
          meta,
          owners: new Set(previousOwners ?? []),
          lastUsedAt: nowTick,
          ...(previousPersistedSignature ? { persistedSignature: previousPersistedSignature } : {}),
        };
        this.entries.set(fieldKey, entry);
      }
    } else {
      throw new Error(`Unsupported field kind: ${String(kind)}`);
    }

    if (input.ownerId) entry.owners.add(input.ownerId);
    this.evictIfNeeded();

    const persisted =
      input.persist === true ? this.persist(kind, fieldKey, { meta: input.persistMeta }) : null;
    return { fieldKey, meta: { ...meta }, persisted };
  }

  /** Validate and register helper that never throws on invalid input (returns null). */
  tryRegister(input: RegisterFieldInput): RegisterFieldResult | null {
    try {
      return this.register(input);
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Ownership (acquire / release — idempotent per (fieldKey, ownerId) pair)

  /** Acquire ownership of an already-cached field. Returns false if fieldKey is not in memory. */
  acquire(fieldKey: string, ownerId: string): boolean {
    if (!fieldKey || !ownerId) return false;
    const entry = this.entries.get(fieldKey);
    if (!entry) return false;
    entry.owners.add(ownerId);
    entry.lastUsedAt = ++this.lruClock;
    return true;
  }

  /** Idempotent release of one owner reference. Returns true only when a reference was removed. */
  release(fieldKey: string, ownerId: string): boolean {
    const entry = this.entries.get(fieldKey);
    if (!entry || !entry.owners.has(ownerId)) return false;
    entry.owners.delete(ownerId);
    this.evictIfNeeded();
    return true;
  }

  /** Release this ownerId from every field it currently holds. Returns released pair count. */
  releaseOwner(ownerId: string): number {
    let released = 0;
    for (const entry of this.entries.values()) {
      if (entry.owners.delete(ownerId)) released++;
    }
    if (released > 0) this.evictIfNeeded();
    return released;
  }

  /** Keep ownerId only on the given fieldKeys, releasing it from all other entries. */
  releaseOwnerExcept(ownerId: string, keepFieldKeys: string | Iterable<string>): number {
    const keep = new Set(typeof keepFieldKeys === 'string' ? [keepFieldKeys] : keepFieldKeys);
    let released = 0;
    for (const entry of this.entries.values()) {
      if (!keep.has(entry.fieldKey) && entry.owners.delete(ownerId)) released++;
    }
    if (released > 0) this.evictIfNeeded();
    return released;
  }

  isHeldBy(fieldKey: string, ownerId: string): boolean {
    return this.entries.get(fieldKey)?.owners.has(ownerId) ?? false;
  }

  getRefCount(fieldKey: string): number {
    return this.entries.get(fieldKey)?.owners.size ?? 0;
  }

  getOwners(fieldKey: string): string[] {
    const entry = this.entries.get(fieldKey);
    return entry ? [...entry.owners] : [];
  }

  /**
   * Legacy "pinned" predicate: held by at least one active (non-history, non-scene) owner.
   * History/scene retention keeps grids available for undo/recall without marking them pinned.
   */
  isActivePinned(fieldKey: string): boolean {
    const entry = this.entries.get(fieldKey);
    if (!entry) return false;
    for (const owner of entry.owners) {
      if (!isPassiveOwner(owner)) return true;
    }
    return false;
  }

  getActivePinnedKeys(kind?: FieldKind): string[] {
    const out: string[] = [];
    for (const entry of this.entries.values()) {
      if (kind && entry.kind !== kind) continue;
      if (this.isActivePinned(entry.fieldKey)) out.push(entry.fieldKey);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Read / lookup (Adapter & themes consume already-validated grids from here)

  has(fieldKey: string, kind?: FieldKind): boolean {
    const entry = this.entries.get(fieldKey);
    if (!entry) return false;
    return kind ? entry.kind === kind : true;
  }

  peekSampler(fieldKey: string, touch = false): PreparedGridSampler | undefined {
    const entry = this.entries.get(fieldKey);
    if (!entry || entry.kind !== 'es') return undefined;
    if (touch) entry.lastUsedAt = ++this.lruClock;
    return entry.sampler;
  }

  peekMlpField(fieldKey: string, touch = false): MlpField | undefined {
    const entry = this.entries.get(fieldKey);
    if (!entry || entry.kind !== 'mlp') return undefined;
    if (touch) entry.lastUsedAt = ++this.lruClock;
    return entry.field;
  }

  findEsByGridCacheKey(cacheKey: string): { fieldKey: string; entry: PreparedGridSampler } | undefined {
    for (const [fieldKey, entry] of this.entries) {
      if (entry.kind === 'es' && entry.grid?.cacheKey === cacheKey && entry.sampler) {
        return { fieldKey, entry: entry.sampler };
      }
    }
    return undefined;
  }

  getMeta(fieldKey: string): FieldMeta | undefined {
    const meta = this.entries.get(fieldKey)?.meta;
    return meta ? { ...meta, origin: [...meta.origin] as [number, number, number], dims: [...meta.dims] as [number, number, number], spacing: [...meta.spacing] as [number, number, number] } : undefined;
  }

  getSnapshot(fieldKey: string): FieldEntrySnapshot | undefined {
    const entry = this.entries.get(fieldKey);
    if (!entry) return undefined;
    return {
      kind: entry.kind,
      fieldKey: entry.fieldKey,
      meta: this.getMeta(fieldKey)!,
      refCount: entry.owners.size,
      owners: [...entry.owners],
      lastUsedAt: entry.lastUsedAt,
    };
  }

  listFieldKeys(kind?: FieldKind): string[] {
    const keys: string[] = [];
    for (const entry of this.entries.values()) {
      if (!kind || entry.kind === kind) keys.push(entry.fieldKey);
    }
    return keys;
  }

  /** Number of cached entries (all kinds or matching kind). */
  get size(): number {
    return this.entries.size;
  }

  sizeForKind(kind?: FieldKind): number {
    return this.listFieldKeys(kind).length;
  }

  // ---------------------------------------------------------------------------
  // Invalidation & memory lifecycle

  private tokenKey(kind: FieldKind, fieldKey: string): string {
    return `${kind}:${fieldKey}`;
  }

  private getKeyToken(fieldKey: string): number {
    return this.keyTokens.get(fieldKey) ?? 0;
  }

  private bumpKeyToken(fieldKey: string): void {
    this.keyTokens.set(fieldKey, (this.keyTokens.get(fieldKey) ?? 0) + 1);
  }

  /**
   * Invalidate cached grid(s) by fieldKey or metadata predicate:
   * - removes matching entries from memory,
   * - bumps per-key guard tokens so in-flight loads/persists resolving later are dropped,
   * - clears cache status entries (supersedes pending status seq writes),
   * - with `deletePersisted: true` also best-effort deletes IndexedDB records.
   */
  invalidate(
    target: string | ((meta: FieldMeta) => boolean),
    options: { deletePersisted?: boolean; kind?: FieldKind } = {},
  ): number {
    const affectedKeys = new Set<string>();
    const keysToDeletePersisted: Array<{ kind: FieldKind; key: string }> = [];
    for (const entry of [...this.entries.values()]) {
      const matched =
        typeof target === 'string'
          ? entry.fieldKey === target && (!options.kind || entry.kind === options.kind)
          : (!options.kind || entry.kind === options.kind) && target(entry.meta);
      if (!matched) continue;
      affectedKeys.add(entry.fieldKey);
      this.entries.delete(entry.fieldKey);
      clearSurfaceGridCacheStatus(entry.fieldKey);
      if (options.deletePersisted) {
        keysToDeletePersisted.push({ kind: entry.kind, key: entry.fieldKey });
      }
    }
    if (typeof target === 'string') {
      // Also bump token even if not currently in memory (guards in-flight loads of this key).
      affectedKeys.add(target);
      clearSurfaceGridCacheStatus(target);
      if (options.deletePersisted && keysToDeletePersisted.length === 0) {
        const kind: FieldKind = options.kind ?? (target.startsWith('mlp:') ? 'mlp' : 'es');
        keysToDeletePersisted.push({ kind, key: target });
      }
    }
    for (const key of affectedKeys) this.bumpKeyToken(key);

    if (options.deletePersisted && keysToDeletePersisted.length > 0) {
      for (const item of keysToDeletePersisted) {
        void this.deletePersistedRecord(item.kind, item.key);
      }
    }
    return affectedKeys.size;
  }

  /** Remove a single entry from memory (legacy `store.delete(key)` bridge). */
  removeFromMemory(kind: FieldKind, fieldKey: string): boolean {
    const entry = this.entries.get(fieldKey);
    if (!entry || entry.kind !== kind) return false;
    this.bumpKeyToken(fieldKey);
    this.entries.delete(fieldKey);
    return true;
  }

  /** Memory-only clear (IndexedDB untouched), used by legacy `clear()` helpers. */
  clearMemory(options: { kind?: FieldKind } = {}): void {
    const clearedKeys: string[] = [];
    for (const entry of [...this.entries.values()]) {
      if (options.kind && entry.kind !== options.kind) continue;
      clearedKeys.push(entry.fieldKey);
      this.entries.delete(entry.fieldKey);
    }
    for (const key of clearedKeys) this.bumpKeyToken(key);
    // Reads started before a cache clear must not re-populate cleared keys when they resolve late.
    for (const readKey of this.loadInFlight.keys()) {
      const sep = readKey.indexOf(':');
      const kind = readKey.slice(0, sep);
      if (options.kind && kind !== options.kind) continue;
      this.bumpKeyToken(readKey.slice(sep + 1));
    }
  }

  private async deletePersistedRecord(kind: FieldKind, fieldKey: string): Promise<void> {
    try {
      const mod = surfaceGridsPersistence as unknown as Record<string, unknown>;
      const fn = kind === 'es' ? mod.deleteEsGridFromCache : mod.deleteMlpGridFromCache;
      if (typeof fn === 'function') await (fn as (k: string) => Promise<boolean>)(fieldKey);
    } catch {
      // Best-effort (also tolerates vi.mock modules exposing only load/save).
    }
  }

  /** Test isolation: invalidate all pending async work, clear memory/owners and reset options. */
  resetForTests(): void {
    this.projectEpoch += 1;
    for (const key of this.entries.keys()) this.bumpKeyToken(key);
    this.entries.clear();
    this.loadInFlight.clear();
    this.persistInFlight.clear();
    this.keyTokens.clear();
    this.options = { ...DEFAULT_FIELD_REPOSITORY_OPTIONS };
    this.resetDebugCounters();
  }

  // ---------------------------------------------------------------------------
  // Byte-budget LRU eviction (never evicts entries with owners.size > 0)

  private evictIfNeeded(): void {
    let unreferencedCount = 0;
    let unreferencedBytes = 0;
    for (const entry of this.entries.values()) {
      if (entry.owners.size === 0) {
        unreferencedCount++;
        unreferencedBytes += entry.meta.byteLength;
      }
    }

    while (
      (unreferencedBytes > this.options.maxBytes || unreferencedCount > this.options.maxUnreferencedCount) &&
      unreferencedCount > 0
    ) {
      let victim: FieldEntry | undefined;
      for (const entry of this.entries.values()) {
        if (entry.owners.size !== 0) continue;
        if (!victim || entry.lastUsedAt < victim.lastUsedAt) victim = entry;
      }
      if (!victim) break;
      this.entries.delete(victim.fieldKey);
      unreferencedCount--;
      unreferencedBytes -= victim.meta.byteLength;
      this.counters.evictions++;
    }
  }

  // ---------------------------------------------------------------------------
  // IndexedDB single-flight load & deduplicated persist

  loadFromCache(
    kind: 'es',
    fieldKey: string,
    options?: LoadFromCacheOptions<ElectrostaticGridV1>,
  ): Promise<LoadEsFromCacheResult | null>;
  loadFromCache(
    kind: 'mlp',
    fieldKey: string,
    options?: LoadFromCacheOptions<MlpField>,
  ): Promise<LoadMlpFromCacheResult | null>;
  async loadFromCache(
    kind: FieldKind,
    fieldKey: string,
    options?: LoadFromCacheOptions<ElectrostaticGridV1 | MlpField>,
  ): Promise<LoadEsFromCacheResult | LoadMlpFromCacheResult | null> {
    if (!fieldKey) return null;
    this.counters.loadsStarted++;

    const epochAtStart = this.projectEpoch;
    const tokenAtStart = this.getKeyToken(fieldKey);
    const guardStillCurrent = (): boolean =>
      this.projectEpoch === epochAtStart &&
      this.getKeyToken(fieldKey) === tokenAtStart &&
      (!options?.isCurrent || options.isCurrent());

    if (options?.preferMemory) {
      if (kind === 'es') {
        const sampler = this.peekSampler(fieldKey, true);
        if (sampler && this.passesCandidateOptions(sampler.grid, options) && guardStillCurrent()) {
          return { fieldKey, grid: sampler.grid, sampler };
        }
      } else {
        const field = this.peekMlpField(fieldKey, true);
        if (field && this.passesCandidateOptions(field, options) && guardStillCurrent()) {
          return { fieldKey, field };
        }
      }
    }

    const readKey = this.tokenKey(kind, fieldKey);
    let shared = this.loadInFlight.get(readKey);
    if (shared) {
      this.counters.dedupHits++;
    } else {
      shared = this.startIdbRead(kind, fieldKey);
      this.loadInFlight.set(readKey, shared);
    }

    const loaded = await shared;
    // Re-check guards AFTER every await before touching live memory.
    if (!guardStillCurrent()) {
      this.counters.staleResultsDropped++;
      return null;
    }
    if (!loaded) return null;

    if (kind === 'es' && loaded.kind === 'es') {
      if (!this.passesCandidateOptions(loaded.grid, options)) return null;
      // Synchronous register after guard check (no intervening await).
      const res = this.register({ kind: 'es', grid: loaded.grid, fieldKey, persist: false });
      const entry = this.entries.get(res.fieldKey);
      if (entry) entry.persistedSignature = fieldKey;
      const sampler = this.peekSampler(fieldKey, true);
      if (!sampler) return null;
      return { fieldKey, grid: sampler.grid, sampler };
    }
    if (kind === 'mlp' && loaded.kind === 'mlp') {
      if (!this.passesCandidateOptions(loaded.field, options)) return null;
      const res = this.register({ kind: 'mlp', field: loaded.field, fieldKey, persist: false });
      const entry = this.entries.get(res.fieldKey);
      if (entry) entry.persistedSignature = fieldKey;
      const field = this.peekMlpField(fieldKey, true);
      if (!field) return null;
      return { fieldKey, field };
    }
    return null;
  }

  private passesCandidateOptions(
    candidate: ElectrostaticGridV1 | MlpField,
    options?: LoadFromCacheOptions<ElectrostaticGridV1 | MlpField>,
  ): boolean {
    if (!options?.validate) return true;
    try {
      return options.validate(candidate as never);
    } catch {
      return false;
    }
  }

  private startIdbRead(kind: FieldKind, fieldKey: string): Promise<RawLoadedField | null> {
    this.counters.indexedDbReads++;
    const readKey = this.tokenKey(kind, fieldKey);
    const p: Promise<RawLoadedField | null> = (kind === 'es'
      ? loadEsGridFromCache(fieldKey).then((entry: StoredEsGrid | null) => {
          if (!entry?.grid) return null;
          try {
            const grid = validateElectrostaticGrid(entry.grid);
            // Content-addressed integrity for esg: keys: tampered IDB payloads never enter memory.
            if (fieldKey.startsWith('esg:') && gridStorageKey(grid) !== fieldKey) return null;
            return { kind: 'es', grid } as RawLoadedField;
          } catch {
            return null;
          }
        })
      : loadMlpGridFromCache(fieldKey).then((entry: StoredMlpGrid | null) => {
          if (!entry || !Array.isArray(entry.origin) || !Array.isArray(entry.dimensions) || !entry.values) return null;
          try {
            const values =
              entry.values instanceof Float32Array
                ? entry.values
                : new Float32Array(Array.from(entry.values as unknown as ArrayLike<number>));
            const candidate: MlpField = {
              origin: [Number(entry.origin[0]), Number(entry.origin[1]), Number(entry.origin[2])],
              spacing: Number(entry.spacing),
              dimensions: [
                Number(entry.dimensions[0]),
                Number(entry.dimensions[1]),
                Number(entry.dimensions[2]),
              ],
              values,
            };
            if (!isMlpFieldConsistentWithKey(candidate, fieldKey)) return null;
            return { kind: 'mlp', field: candidate } as RawLoadedField;
          } catch {
            return null;
          }
        })
    )
      .catch(() => null)
      .finally(() => {
        if (this.loadInFlight.get(readKey) === p) this.loadInFlight.delete(readKey);
      });
    return p;
  }

  persist(
    kind: FieldKind,
    fieldKey: string,
    options: { meta?: { jobId?: string; solverUrl?: string }; force?: boolean } = {},
  ): Promise<boolean> {
    const entry = this.entries.get(fieldKey);
    if (!entry || entry.kind !== kind) return Promise.resolve(false);

    const existingInFlight = this.persistInFlight.get(fieldKey);
    if (existingInFlight) {
      this.counters.dedupHits++;
      return existingInFlight;
    }

    const statusState = getSurfaceGridCacheStatus(fieldKey)?.state;
    if (
      !options.force &&
      entry.persistedSignature === fieldKey &&
      (statusState === undefined || statusState === 'persisted')
    ) {
      this.counters.dedupHits++;
      return Promise.resolve(true);
    }

    this.counters.persistWrites++;
    const epochAtStart = this.projectEpoch;
    const tokenAtStart = this.getKeyToken(fieldKey);
    const base: Promise<boolean> =
      kind === 'es'
        ? persistEsGridCache(fieldKey, entry.grid!, options.meta)
        : persistMlpGridCache(fieldKey, entry.field!);

    const p: Promise<boolean> = base
      .then((ok) => {
        if (ok) {
          const cur = this.entries.get(fieldKey);
          if (
            cur &&
            cur.kind === kind &&
            this.projectEpoch === epochAtStart &&
            this.getKeyToken(fieldKey) === tokenAtStart
          ) {
            cur.persistedSignature = fieldKey;
          }
        }
        return ok;
      })
      .catch(() => false)
      .finally(() => {
        if (this.persistInFlight.get(fieldKey) === p) this.persistInFlight.delete(fieldKey);
      });
    this.persistInFlight.set(fieldKey, p);
    return p;
  }

  // ---------------------------------------------------------------------------
  // Debug counters (pure snapshot + reset of monotonic counters only)

  getDebugCounters(): FieldRepositoryDebugCounters {
    let referencedFieldCount = 0;
    let usedBytes = 0;
    let unreferencedBytes = 0;
    let unreferencedCount = 0;
    let totalRefCount = 0;
    const refCountByOwner: Record<string, number> = {};

    for (const entry of this.entries.values()) {
      const count = entry.owners.size;
      usedBytes += entry.meta.byteLength;
      totalRefCount += count;
      if (count > 0) referencedFieldCount++;
      else {
        unreferencedCount++;
        unreferencedBytes += entry.meta.byteLength;
      }
      for (const owner of entry.owners) {
        refCountByOwner[owner] = (refCountByOwner[owner] ?? 0) + 1;
      }
    }

    return {
      ...this.counters,
      activeFieldCount: this.entries.size,
      referencedFieldCount,
      usedBytes,
      unreferencedBytes,
      unreferencedCount,
      totalRefCount,
      refCountByOwner,
    };
  }

  resetDebugCounters(): void {
    this.counters = {
      loadsStarted: 0,
      indexedDbReads: 0,
      persistWrites: 0,
      dedupHits: 0,
      evictions: 0,
      staleResultsDropped: 0,
    };
  }
}

/** Shared process-wide repository singleton. */
export const fieldRepository = new FieldRepository();
