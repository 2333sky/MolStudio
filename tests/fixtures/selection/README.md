# Selection / loading fixtures

All files are static test inputs. SHA-256 values are checked into the selection
oracle (`tests/oracle/selection-oracle.json`) and were verified on 2026-12-17.

| File | Provenance | SHA-256 |
| --- | --- | --- |
| `../../e2e/fixtures/1hsg.pdb` | RCSB PDB entry [1HSG](https://www.rcsb.org/structure/1HSG) (existing E2E fixture, PDB format) | `d430675c358060808ef614002cfdcfcfa824714d89f1240adf5749d2ba60fed1` |
| `../../e2e/fixtures/1hsg.cif` | RCSB PDB entry [1HSG](https://www.rcsb.org/structure/1HSG) (existing E2E fixture, mmCIF format) | `d2ba73b5c4be05c45275571bbb4dd042347927f91c6c05038c0df5d1ce23c268` |
| `1ubq.pdb` | RCSB PDB entry [1UBQ](https://www.rcsb.org/structure/1UBQ), downloaded from `https://files.rcsb.org/download/1UBQ.pdb` on 2026-12-17 | `d4a6812d8951cf6594e6a0763f089e35f5a80b62acb3c117b2c5565228a7b161` |
| `4hhb.pdb` | RCSB PDB entry [4HHB](https://www.rcsb.org/structure/4HHB), downloaded from `https://files.rcsb.org/download/4HHB.pdb` on 2026-12-17 | `abf382e0fd84b53bd4c08b373d37c0d7fe9fbe1a9a9c3851b2f5f2fbbe627101` |
| `alt_ins.pdb` | Synthetic (2026-12-17): 5 atoms on chain A; residue 1 ALA with altloc A/B CA; residue `2A` GLY (insertion code) | `52903500098b45ed94ed792c00a0577a9b68c56656e05d3f409a00aa9c48a643` |
| `dist3.pdb` | Synthetic (2026-12-17): 3 CA atoms on chain A at residues 1/2/3, 3 Å apart (for within/near_to/expand/around distance tests) | `784ddfeefcc2d2cd44d376772d90687a099e2aa6ae15f1b1099380805f3f7cf6` |
| `multimodel.pdb` | Synthetic (2026-12-17): two water models (only first model should load, with a warning) | `19a852370da8fe586c78e876a2e6d77ac1f4ff6a54dda13c4cd1769911e0346e` |
| `multimodel.cif` | Synthetic (2026-12-17): mmCIF equivalent of `multimodel.pdb` with `pdbx_PDB_model_num` 1 and 2 (only first model should load, with a warning) | `86899681d4ecec42e810af6114f5432d8018a169fd52754b87a1d282e69d98db` |

The synthetic fixtures were authored for MOL-24-2-CORE and are released with the
repository under its license.
