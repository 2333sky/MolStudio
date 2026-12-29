/**
 * IndexedDB persistence for electrostatic grids and MLP hydrophobicity fields.
 *
 * Large `Float32Array` payloads are not stored in project/scene JSON; they are
 * cached locally by key and re-registered into the in-memory grid store on
 * recall. All operations fail softly when IndexedDB is unavailable.
 */
import type { ElectrostaticGridV1 } from '../domain/electrostatics';

const DB_NAME = 'molstudio-surface-grids';
const DB_VERSION = 1;
const ES_STORE = 'es-grids';
const MLP_STORE = 'mlp-grids';

export interface StoredEsGrid {
  key: string;
  savedAt: string;
  meta?: { jobId?: string; solverUrl?: string };
  grid: Omit<ElectrostaticGridV1, 'values'> & { values: Float32Array };
}

export interface StoredMlpGrid {
  key: string;
  savedAt: string;
  origin: [number, number, number];
  spacing: number;
  dimensions: [number, number, number];
  values: Float32Array;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(ES_STORE)) db.createObjectStore(ES_STORE);
        if (!db.objectStoreNames.contains(MLP_STORE)) db.createObjectStore(MLP_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut<T>(storeName: string, key: string, value: T): Promise<boolean> {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      db.close();
      resolve(false);
    }
  });
}

async function idbDelete(storeName: string, key: string): Promise<boolean> {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      db.close();
      resolve(false);
    }
  });
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => {
        const val = (req.result as T | undefined) ?? null;
        db.close();
        resolve(val);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function saveEsGridToCache(
  key: string,
  grid: ElectrostaticGridV1,
  meta?: { jobId?: string; solverUrl?: string },
): Promise<boolean> {
  try {
    if (!key || !grid?.values) return false;
    const entry: StoredEsGrid = {
      key,
      savedAt: new Date().toISOString(),
      ...(meta ? { meta } : {}),
      grid: { ...grid, values: new Float32Array(grid.values) },
    };
    return await idbPut(ES_STORE, key, entry);
  } catch {
    return false;
  }
}

export async function loadEsGridFromCache(key: string): Promise<StoredEsGrid | null> {
  if (!key) return null;
  const entry = await idbGet<StoredEsGrid>(ES_STORE, key);
  if (!entry || !entry.grid || !entry.grid.origin || !entry.grid.dimensions) return null;
  const values = entry.grid.values instanceof Float32Array ? entry.grid.values : new Float32Array(entry.grid.values as unknown as number[]);
  return { ...entry, grid: { ...entry.grid, values } };
}

export async function saveMlpGridToCache(key: string, field: Omit<StoredMlpGrid, 'key' | 'savedAt'>): Promise<boolean> {
  try {
    if (!key) return false;
    const entry: StoredMlpGrid = {
      key,
      savedAt: new Date().toISOString(),
      origin: [field.origin[0], field.origin[1], field.origin[2]],
      spacing: field.spacing,
      dimensions: [field.dimensions[0], field.dimensions[1], field.dimensions[2]],
      values: new Float32Array(field.values),
    };
    return await idbPut(MLP_STORE, key, entry);
  } catch {
    return false;
  }
}

export async function loadMlpGridFromCache(key: string): Promise<StoredMlpGrid | null> {
  if (!key) return null;
  const entry = await idbGet<StoredMlpGrid>(MLP_STORE, key);
  if (!entry || !Array.isArray(entry.origin) || !Array.isArray(entry.dimensions) || !entry.values) return null;
  return {
    ...entry,
    values: entry.values instanceof Float32Array ? entry.values : new Float32Array(entry.values as unknown as number[]),
  };
}

/** Best-effort removal of a persisted ES grid record (used by FieldRepository.invalidate). */
export async function deleteEsGridFromCache(key: string): Promise<boolean> {
  if (!key) return false;
  try {
    return await idbDelete(ES_STORE, key);
  } catch {
    return false;
  }
}

/** Best-effort removal of a persisted MLP field record (used by FieldRepository.invalidate). */
export async function deleteMlpGridFromCache(key: string): Promise<boolean> {
  if (!key) return false;
  try {
    return await idbDelete(MLP_STORE, key);
  } catch {
    return false;
  }
}
