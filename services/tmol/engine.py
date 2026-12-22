"""Read-only beta2016. Pair accounting adapted from MolBridge (see LICENSE.MolBridge)."""
import hashlib
import io
import math
import os
from importlib.metadata import version

DEVICE = os.getenv("TMOL_DEVICE", "cpu")


class Rejected(ValueError):
    """Deterministic input or result-integrity failure.

    The runtime stays healthy: the worker reports the reason and keeps serving,
    so a refused structure never costs a native restart.
    """


def digest(pdb):
    return hashlib.sha256(pdb.encode()).hexdigest()


def inspect(pdb):
    residues = {}
    models = atoms = 0
    closed = False
    previous = None
    for line in pdb.splitlines():
        kind = line[:6].strip()
        if kind == "MODEL":
            models += 1
            if models > 1 or atoms:
                raise Rejected("Only single-model PDB supported")
        if kind in ("ENDMDL", "END"):
            closed = True
        if kind == "HETATM":
            raise Rejected("Remove non-protein components before scoring")
        if kind != "ATOM":
            continue
        atoms += 1
        if closed or len(line) < 54 or line[16] != " " or atoms > 10000:
            raise Rejected("Invalid atom, alternate location or atom limit exceeded")
        if not all(math.isfinite(float(line[i:i+8])) for i in (30, 38, 46)):
            raise Rejected("Non-finite coordinate")
        label = (line[21].strip(), str(int(line[22:26])) + line[26].strip())
        name, atom = line[17:20].strip(), line[12:16].strip()
        if name not in "ALA ARG ASN ASP CYS GLN GLU GLY HIS ILE LEU LYS MET PHE PRO SER THR TRP TYR VAL".split():
            raise Rejected("Only standard amino acids supported")
        if label in residues and previous != label:
            raise Rejected("Repeated residue identifier")
        previous = label
        res, seen = residues.setdefault(label, (name, set()))
        if name != res or atom in seen:
            raise Rejected("Ambiguous residue or atom")
        seen.add(atom)
    if not 1 <= len(residues) <= 1024:
        raise Rejected("Expected 1–1024 residues")
    if any(not {"N", "CA", "C", "O"} <= seen for _, seen in residues.values()):
        raise Rejected("Incomplete backbone")
    return atoms, [dict(chain=c, resi=i, resn=r) for (c, i), (r, _) in residues.items()]


def score(pdb, seed):
    import torch
    import tmol

    _, refs = inspect(pdb)
    device = torch.device(DEVICE)
    if device.type == "cuda":
        if not torch.cuda.is_available() or not tmol.has_cuda():
            raise RuntimeError("CUDA unavailable")
        torch.cuda.set_device(device.index or 0)
    torch.manual_seed(seed)
    pose = tmol.pose_stack_from_file(io.StringIO(pdb), "pdb", device=device,
                                     optimize_hydrogens=True, packer_seed=seed)
    info = pose.pdb_info
    if pose.max_n_blocks != len(refs):
        raise Rejected("Residue count changed")
    for i, ref in enumerate(refs):
        chain = str(info.chain_labels[0][i]).strip()
        num = str(info.residue_labels[0][i]) + str(info.residue_insertion_codes[0][i] or "").strip()
        if (chain, num, pose.block_type(0, i).name3) != tuple(ref.values()):
            raise Rejected("Residue identity changed")
    fn = tmol.beta2016_score_function(device=device)
    with torch.no_grad():
        terms = fn.render_whole_pose_scoring_module(pose)(pose.coords, sum_terms=False)[:, 0].double()
        matrix = fn.render_block_pair_scoring_module(pose)(pose.coords)[0].double()
        total = terms.sum().item()
        if not math.isfinite(total) or not torch.isfinite(matrix).all() or abs(
            matrix.sum().item() - total
        ) > 0.005 + abs(total) * 1e-4:
            raise Rejected("Inconsistent score decomposition")
        pairs = matrix + matrix.T
        scores = (pairs.sum(1) / 2).tolist()
        a, b = torch.triu_indices(len(refs), len(refs), 1, device=device)
        values = pairs[a, b]
        top = values.abs().topk(min(20, values.numel())).indices.tolist()
        return dict(
            total_score=total, score_function="beta2016", input_sha256=digest(pdb),
            seed=seed, device=str(pose.coords.device), tmol=version("tmol"), torch=str(torch.__version__),
            terms=[dict(name=k.name, value=v) for k, v in zip(fn.all_score_types(), terms.tolist(), strict=True)],
            residues=[dict(**ref, score=v) for ref, v in zip(refs, scores, strict=True)],
            pairs=[dict(a=refs[int(a[i])], b=refs[int(b[i])], score=values[i].item()) for i in top],
        )


if __name__ == "__main__":
    import json
    import sys

    print(json.dumps(score(**json.load(sys.stdin)), allow_nan=False))
