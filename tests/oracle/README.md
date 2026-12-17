# Selection oracle (PyMOL pin)

`selection-oracle.json` freezes PyMOL results for the selection grammar covered
by `src/selection/**`. It is generated, not hand-edited.

- Generator: `tests/oracle/selection_oracle.py`
- PyMOL pin: `pymol-open-source==3.2.0a0.post5859`
  (`cmd.get_version()` = `3.2.0a`, build `1794565746`, commit
  `3250e7a3029ed734023c2c01890b0ca76f5579f6`)
- Wheels/install used for generation: local oracle environment
  (`PYTHONPATH=/tmp/pymol-oracle /tmp/pymol-oracle/bin/pymol`), wheel SHA-256
  `91f2064400011a3a95f157d2edbe73e9457c1ef04f545a91617c332ff7e61b51`
- Generated on: 2026-12-17
- Command:
  ```sh
  MOLSTUDIO_ROOT="$PWD" PYTHONPATH=/tmp/pymol-oracle \
    /tmp/pymol-oracle/bin/pymol -c -q -r tests/oracle/selection_oracle.py
  ```
- Key format: `model|segi|chain|resi|resname|name|alt|element|PDB-ID` (PyMOL
  values). Each query records `count` and `key_sha256`, the SHA-256 of the
  sorted selected keys joined by `\n`. Error cases record `error`.
- Fixtures queried: `1hsg`, `1ubq`, `4hhb`, `alt_ins`, `dist3`, `multimodel`
  (see `tests/fixtures/selection/README.md`).

`src/tests/unit/selection.test.ts` evaluates every non-error query through the
pure headless PDB fallback; `src/tests/unit/selection-molstar-oracle.test.ts`
evaluates the same queries through the production Mol* extraction path
(including runtime bond graph for `neighbor` / `bound_to`). Both must match the
frozen counts and hashes.
