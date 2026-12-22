"""An upstream TMol reference for the numbers the engine reports.

This script deliberately does not import `engine`. It builds poses and scores
them with the upstream `tmol` and `torch` APIs only, aggregates the block-pair
matrix with its own loops, and takes residue identity from `pose.pdb_info`.
What it writes can therefore be used to check the engine instead of echoing it.

It covers the scoring decomposition only: total energy, per-term energies and
per-residue energies of an input structure. Packer and minimizer trajectories
are not reproduced here; an edited result is checked by re-scoring the artifact
the engine wrote (see `test_upstream_reference.py`).

Usage: `python upstream_reference.py --write` regenerates
`fixtures/upstream_reference.json`.
"""
import hashlib
import io
import json
import sys
from importlib.metadata import version
from pathlib import Path

HERE = Path(__file__).parent
FIXTURES = HERE / "fixtures"
OUTPUT = FIXTURES / "upstream_reference.json"

SEED = 1
DEVICE = "cpu"
SCORE_FUNCTION = "beta2016"

# Every case is a file on disk, so the reference records which bytes it read.
CASES = {
    "gly": ("gly.pdb", "pdb"),
    "frag": ("fixtures/frag.pdb", "pdb"),
    "label_only": ("fixtures/label_only.cif", "cif"),
    "1crn": ("fixtures/1crn.cif", "cif"),
}


def _identity(pose):
    """Chain, residue number and residue name of every block, from the pose."""
    info = pose.pdb_info
    return [(str(info.chain_labels[0][block]).strip(),
             str(int(info.residue_labels[0][block]))
             + str(info.residue_insertion_codes[0][block] or "").strip(),
             pose.block_type(0, block).name3)
            for block in range(pose.max_n_blocks)]


def score(text, fmt, seed=SEED, device=DEVICE, optimize_hydrogens=True):
    """Total, per-term and per-residue energies of one structure.

    A residue carries its own intra-residue energy plus half of the energy of
    every pair it takes part in, so the residues add up to the total. Both
    add-up checks are asserted here: a reference that does not add up is not a
    reference.
    """
    import torch
    import tmol

    torch.manual_seed(seed)
    pose = tmol.pose_stack_from_file(io.StringIO(text), fmt, device=torch.device(device),
                                     optimize_hydrogens=optimize_hydrogens, packer_seed=seed)
    function = tmol.beta2016_score_function(device=pose.device)
    with torch.no_grad():
        # `sum_terms=True` takes the fused weighted path, a different reduction
        # from summing the per-term tensor below.
        total = float(function.render_whole_pose_scoring_module(pose)(
            pose.coords, sum_terms=True).sum())
        per_term = function.render_whole_pose_scoring_module(pose)(
            pose.coords, sum_terms=False)[:, 0].double().tolist()
        matrix = function.render_block_pair_scoring_module(pose)(pose.coords)[0].double().tolist()

    terms = [dict(name=key.name, value=value)
             for key, value in zip(function.all_score_types(), per_term, strict=True)]
    residues = []
    for position, (chain, resi, resn) in enumerate(_identity(pose)):
        own = matrix[position][position]
        shared = sum((matrix[position][other] + matrix[other][position]) / 2
                     for other in range(len(matrix)) if other != position)
        residues.append(dict(chain=chain, resi=resi, resn=resn, score=own + shared))

    tolerance = 0.005 + abs(total) * 1e-4
    if abs(sum(term["value"] for term in terms) - total) > tolerance:
        raise RuntimeError("The per-term energies do not add up to the total")
    if abs(sum(residue["score"] for residue in residues) - total) > tolerance:
        raise RuntimeError("The per-residue energies do not add up to the total")
    return dict(total_score=total, terms=terms, residues=residues)


def environment(device=DEVICE, seed=SEED):
    import torch

    return dict(device=device, score_function=SCORE_FUNCTION, seed=seed,
                optimize_hydrogens=True, packer_seed=seed,
                tmol=version("tmol"), torch=str(torch.__version__),
                generated_by="services/tmol/upstream_reference.py")


def build():
    cases = {}
    for name, (relative, fmt) in CASES.items():
        text = (HERE / relative).read_text()
        result = score(text, fmt)
        cases[name] = dict(
            file=relative, input_format=fmt,
            sha256=hashlib.sha256(text.encode()).hexdigest(),
            residues=len(result["residues"]),
            total_score=round(result["total_score"], 6),
            terms=[dict(name=term["name"], value=round(term["value"], 6))
                   for term in result["terms"]],
            per_residue=[dict(residue, score=round(residue["score"], 6))
                         for residue in result["residues"]],
        )
    return dict(
        cases=cases, environment=environment(),
        note=("Recorded from upstream TMol by upstream_reference.py, which does not import "
              "the engine. Regenerate when a fixture, TMol or PyTorch changes."),
    )


def main(argv):
    reference = build()
    if "--write" in argv:
        OUTPUT.write_text(json.dumps(reference, indent=2, sort_keys=True) + "\n")
        print(f"wrote {OUTPUT} ({len(reference['cases'])} cases)")
        return 0
    print(json.dumps(reference["environment"], indent=2, sort_keys=True))
    for name, case in reference["cases"].items():
        print(f"{name}: {case['residues']} residues, total_score {case['total_score']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
