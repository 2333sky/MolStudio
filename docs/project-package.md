# Portable project package (`.molstudio-package.zip`)

Issue #67 adds a versioned, self-contained project archive alongside the existing legacy JSON project format.

- **Legacy JSON** (`Save`, `Open project…`, `*.molstudio.json`): unchanged `molstudio-project` JSON (`schemaVersion: 1`). It stores project/domain state and field references (`fieldKey`), not field voxel binaries. When a referenced grid is neither in memory nor in IndexedDB on open, MolStudio marks its cache status `missing` so the existing recovery banners (`es-cache-status` / `hydrophob-cache-status`) appear.
- **Project package** (`Export project package…`, `Open project package…`, `*.molstudio-package.zip`, also `*.zip`): a native ZIP archive bundling `project.json`, structure source files, deduplicated electrostatics (ES) and molecular lipophilicity potential (MLP) field binaries, field metadata sidecars, and a versioned manifest with cryptographic integrity digests. Opening a package restores ES and MLP surfaces without a solver and without an existing browser cache, even offline.

## ZIP container and limits

The container is a classic (non-ZIP64) ZIP archive written with **method 0 (store)** by `src/persistence/zipPackage.ts` (pure TypeScript, zero external dependencies). Entries use UTF-8 names, a fixed timestamp, and deterministic entry order, so identical inputs produce byte-identical archives.

Limits enforced by `src/persistence/projectPackage.ts` and `zipPackage.ts` (`PROJECT_PACKAGE_LIMITS`, `DEFAULT_ZIP_READ_LIMITS`):

| Limit | Value |
| --- | --- |
| Archive file size | ≤ 1 GiB (ZIP64 / >4 GiB archives rejected) |
| Total uncompressed bytes across all entries | ≤ 512 MiB (checked **before** inflating any entry) |
| Entry count | ≤ 10,000 |
| Per-entry uncompressed size for JSON entries | ≤ 64 MiB |
| Field grid dimension per axis (`nx`, `ny`, `nz`) | integer 1…1024, with `nx * ny * nz * 4 === byteLength` |
| Entry paths | safe relative paths only (no `..`, absolute paths, or backslashes), no duplicates |

Additional container checks:

- End-of-central-directory record must end at the exact end of the file; multi-disk and encrypted archives are rejected.
- Supported compression methods: `0` (store, size must equal uncompressed size) and `8` (deflate; read via `DecompressionStream('deflate-raw')` after uncompressed-budget pre-check).
- Local file header bounds, compression method, and filename bytes must match the central directory entry, and data must precede the central directory.
- Per-entry `crc32` (CRC-32 polynomial `0xEDB88320`) is verified by the ZIP reader; `manifest.json` integrity is protected by its ZIP CRC-32, and all other entries are additionally verified against their `manifest.entries[path]` SHA-256, byte size, and CRC-32.

## Archive layout

```text
manifest.json                  # Package manifest (not listed inside its own entries map)
project.json                   # Existing molstudio-project JSON (incl. fieldReports and surfaceColoring)
structures/<objectId>.<ext>     # Original structure source text for each object (pdb/cif)
fields/<fieldKey>.bin          # Raw little-endian float32 voxel values (no header)
fields/<fieldKey>.json         # Metadata sidecar (see below)
```

`fieldKey` characters outside `[A-Za-z0-9:._-]` (such as `/`) are escaped in file stems, so `esg:...` and `mlp:v2:...` keys map to readable paths like `fields/esg:<hash>.bin`.

### `manifest.json`

```jsonc
{
  "format": "molstudio-package",
  "version": 1,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "incomplete": false,
  "projectPath": "project.json",
  "structures": [{ "objectId": "obj1", "path": "structures/obj1.pdb" }],
  "entries": {
    "project.json": { "sha256": "…", "size": 12345, "crc32": 987654, "role": "project" }
    // roles: "project" | "structure" | "field-data" | "field-meta"
  },
  "fields": [
    {
      "fieldKey": "esg:<content-hash>",
      "kind": "es",                     // "es" | "mlp"
      "path": "fields/esg:<content-hash>.bin",
      "metaPath": "fields/esg:<content-hash>.json",
      "dtype": "float32",
      "byteOrder": "little",
      "dimensions": [nx, ny, nz],
      "origin": [ox, oy, oz],
      "spacing": [sx, sy, sz],
      "units": "kT/e",                  // or MLP scale units
      "coordinateFrame": "…",
      "params": { /* solver or MLP params snapshot */ },
      "structureFingerprint": "…",
      "targetFingerprint": "…",
      "byteLength": 4,
      "sha256": "…"                     // SHA-256 of .bin voxel bytes
    }
  ],
  "missingResources": [
    { "fieldKey": "mlp:v2:…", "kind": "mlp", "usedBy": ["domain.surfaceColoring"] }
  ]
}
```

### Field sidecars (`fields/<fieldKey>.json`)

Each sidecar carries `{ version: 1, fieldKey, kind, sourceKind?, structureFingerprint?, targetFingerprint?, esGrid?, mlp? }`:

- `esGrid` is the `ElectrostaticGridV1` metadata header (everything except `values`: origin, spacing, dimensions, units, prepParams, solver, cacheKey, provenance, etc.).
- `mlp` carries `{ scaleId: 'mlp', scaleVersion }` for MLP fields.

### Deduplication and `fieldKey` stability (AC2)

`collectFieldUsages` walks both the root `project.surfaceColoring` and every `scenes[].surfaceColoring`. It supports legacy `{ kind: 'electrostatics' | 'hydrophobicity', fieldKey }` and multi-layer `{ kind: 'layers', layers: Record<string, layer> }` (recursing into `layers`) and deduplicates by `fieldKey`, merging `usedBy` labels. Each unique field is written once regardless of how many scenes or layers reference it.

On import, `fieldRepository.register` is called with the manifest's explicit `fieldKey` after `inspectProjectPackage` verifies the field is content-consistent with that key (`esg:` hash or `mlp:v2:` hash). Because keys are content-addressed and preserved verbatim, `project.json` references (`surfaceColoring.fieldKey`, layer `fieldKey`s, `fieldReports` keys) require **no remapping**.

## Integrity and atomic import (AC3)

Import runs in two strictly separated phases:

1. **Pure inspection (`inspectProjectPackage`)** — no session, view, or repository side effects:
   - Parse and validate `manifest.json` (`format === 'molstudio-package'`, `version === 1`, required fields, safe paths).
   - Check entry existence and count/size limits; verify every manifest-listed entry's SHA-256, size and CRC-32 against the archive.
   - Parse `project.json` (via `parseProjectJson` shape validation) and decode every declared field binary + sidecar; verify dimensions, `byteLength`, sidecar header match, and content-addressed `fieldKey` consistency.
   - Collect referenced `fieldKey`s from `project.json` and require each to be either bundled in `fields` or explicitly listed in `manifest.missingResources`. Undeclared missing references reject the package.
2. **Session commit (`StudioSession.openProjectPackageBytes`)** — only after phase 1 succeeds:
   - Register fields under a temporary owner (`tempOwner`) with `persist: true` and await cache persistence, keeping them pinned across `openProjectText`'s `beginProjectEpoch()`.
   - Open `project.json` through the existing `openProjectText` pipeline, which only commits domain state after all structures parse and superposition checks pass (with viewer rollback on failure). Any failure here releases `tempOwner` and invalidates only fields newly added by this import.
   - Re-register any evicted in-memory fields, re-pin owners via `syncFieldOwnership()`, release `tempOwner`, and set `'missing'` cache status for `manifest.missingResources` (plus a best-effort IndexedDB lookup in case the local browser already cached them).

Any corruption (truncation, bad CRC32/SHA-256, flipped payload byte, tampered manifest origin/dimensions, abnormal `dimensions`, missing `.bin`/`.json` entry, undeclared missing reference, unsupported version) is reported with a specific resource identifier (`fieldKey` or entry path) in an error toast and thrown error. The current project's domain object reference, view objects/scenes/`surfaceColoring`, and undo/redo stacks are left completely untouched.

## Export preflight and incomplete packages

`Export project package…` first calls `session.planProjectPackageExport()`:

- **All fields resolved:** downloads `<project>.molstudio-package.zip` immediately (`incomplete: false`).
- **Missing field resources:** opens a preflight modal listing each missing `fieldKey`, kind, and referencing locations (`usedBy`), with three choices:
  1. **Cancel** — dismiss the modal and export nothing.
  2. **Recompute and export** — attempts local MLP recompute for the active MLP surface, re-checks missing resources, and exports only if nothing remains missing. Otherwise an inline error (`package-export-error`) explains that resources are still missing and nothing is downloaded.
  3. **Export incomplete anyway** — writes a package with `"incomplete": true` and the `missingResources` list in `manifest.json` (and shows a warning toast on export). On import, an incomplete package succeeds and marks each unresolved `missingResources` field `'missing'` so recovery UI can offer Recalculate / Import `.dx`. Importing such a package shows a warning toast listing the missing count.

Programmatic callers of `exportProjectPackage()` default to `allowIncomplete: false` and throw `ProjectPackageError` with `code: 'INCOMPLETE_PACKAGE'` and `missingResources` rather than silently producing a partial archive.

## Multi-scene / multi-layer and provenance notes

- `fieldReports` (provenance and APBS parameter reports keyed by `fieldKey`) live in `project.json` and round-trip unchanged.
- `project.json` retains `surfaceColoring` and `scenes`. Current domain `surfaceColoring` uses `{ kind: 'layers', layers: Record<string, layer>, activeLayerId }`; legacy `{ kind: 'electrostatics' | 'hydrophobicity', fieldKey }` states in older files or scene snapshots are also understood by field-usage discovery. Usage scanning reads both forms from root and scene `surfaceColoring` (and recurses through nested `layers` records) so no referenced layer field is dropped from the archive.
