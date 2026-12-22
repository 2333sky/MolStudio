"""Native TMol engine: structures in, beta2016 energies and edited poses out.

Pair accounting is adapted from MolBridge (see LICENSE.MolBridge); nothing here
calls MolBridge at runtime. TMol and PyTorch are the only compute dependencies.

Every operation is deterministic for a given input, seed and device. The engine
never invents a result: it either returns numbers TMol produced, or raises
`Rejected` with the reason. A refused input is the caller's answer, not a
runtime fault.
"""
import hashlib
import io
import math
import os
from importlib.metadata import version

DEVICE = os.getenv("TMOL_DEVICE", "cpu")

MAX_ATOMS = 10000
MAX_RESIDUES = 1024
MAX_BATCH = 16
FORMATS = ("pdb", "cif")
OPERATIONS = ("tmol.score", "tmol.gradients", "tmol.repack", "tmol.minimize",
              "tmol.relax", "tmol.edit", "tmol.batch")
BATCH_OPERATIONS = ("tmol.score", "tmol.gradients", "tmol.repack", "tmol.minimize",
                    "tmol.relax", "tmol.edit")
EDIT_OPERATIONS = ("tmol.repack", "tmol.minimize", "tmol.relax", "tmol.edit")

# Parameters each operation accepts beyond the common ones. Anything else in a
# request is a contract violation, not a silently ignored option. A parameter
# carried at its default value is inert, so a client may send its whole task.
PARAMETERS = {
    "tmol.score": {"groups"},
    "tmol.gradients": {"groups"},
    "tmol.repack": {"repack", "repack_all"},
    "tmol.minimize": {"repack", "repack_all", "space", "max_iterations"},
    "tmol.relax": {"repack", "repack_all", "max_iterations", "num_repeats"},
    "tmol.edit": {"replacements", "repack", "repack_all", "shell_angstrom"},
}

DEFAULTS = {
    "groups": [], "repack": [], "repack_all": False, "space": "cartesian",
    "max_iterations": None, "num_repeats": 2, "replacements": [], "shell_angstrom": None,
}

STANDARD = frozenset(
    "ALA ARG ASN ASP CYS GLN GLU GLY HIS ILE LEU LYS MET PHE PRO SER THR TRP TYR VAL".split()
)
BACKBONE = frozenset(("N", "CA", "C", "O"))
MISSING = ("", ".", "?")
_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"


class Rejected(ValueError):
    """Deterministic input or result-integrity failure.

    The runtime stays healthy: the worker reports the reason and keeps serving,
    so a refused structure never costs a native restart.
    """


def digest(data):
    if isinstance(data, str):
        data = data.encode()
    return hashlib.sha256(data).hexdigest()


# --------------------------------------------------------------------------
# Structure parsing and residue identity
# --------------------------------------------------------------------------


def _entry(chain, resi, resn, ins_code, auth_chain, auth_seq, label_chain, label_seq):
    return dict(chain=chain, resi=resi, resn=resn, ins_code=ins_code,
                auth_chain=auth_chain, auth_seq=auth_seq,
                label_chain=label_chain, label_seq=label_seq, atoms={})


def _finish(entries, atoms, max_atoms):
    if not 1 <= len(entries) <= MAX_RESIDUES:
        raise Rejected(f"Expected 1–{MAX_RESIDUES} residues")
    if max_atoms and atoms > max_atoms:
        raise Rejected(f"Atom limit exceeded ({atoms} > {max_atoms})")
    for entry in entries:
        if not BACKBONE <= set(entry["atoms"]):
            raise Rejected("Incomplete backbone")
    return atoms, entries


def _parse_pdb(text, max_atoms):
    residues = {}
    atoms = models = 0
    closed = False
    previous = None
    for line in text.splitlines():
        kind = line[:6].strip()
        if kind == "MODEL":
            models += 1
            if models > 1 or atoms:
                raise Rejected("Only single-model structures are supported")
            continue
        if kind in ("ENDMDL", "END"):
            closed = True
            continue
        if kind == "HETATM":
            raise Rejected("Remove non-protein components before computing")
        if kind != "ATOM":
            continue
        atoms += 1
        if closed or len(line) < 54 or line[16] != " " or (max_atoms and atoms > max_atoms):
            raise Rejected("Invalid atom, alternate location or atom limit exceeded")
        try:
            xyz = tuple(float(line[i:i + 8]) for i in (30, 38, 46))
            seq = int(line[22:26])
        except ValueError:
            raise Rejected("Malformed coordinate or residue number") from None
        if not all(math.isfinite(value) for value in xyz):
            raise Rejected("Non-finite coordinate")
        chain, ins = line[21].strip(), line[26].strip()
        resn, atom = line[17:20].strip(), line[12:16].strip()
        if resn not in STANDARD:
            raise Rejected("Only standard amino acids are supported")
        key = (chain, f"{seq}{ins}")
        if key in residues and previous != key:
            raise Rejected("Repeated residue identifier")
        previous = key
        if key not in residues:
            residues[key] = _entry(chain, key[1], resn, ins, chain, seq, None, None)
        entry = residues[key]
        if entry["resn"] != resn or atom in entry["atoms"]:
            raise Rejected("Ambiguous residue or atom")
        entry["atoms"][atom] = xyz
    return _finish(list(residues.values()), atoms, max_atoms)


def _cif_tokens(line):
    tokens = []
    index, length = 0, len(line)
    while index < length:
        char = line[index]
        if char in " \t":
            index += 1
            continue
        if char in "'\"":
            end = index + 1
            while end < length and not (line[end] == char and (end + 1 == length or line[end + 1] in " \t")):
                end += 1
            tokens.append(line[index + 1:end])
            index = end + 1
            continue
        end = index
        while end < length and line[end] not in " \t":
            end += 1
        tokens.append(line[index:end])
        index = end
    return tokens


def _cif_atom_site(text):
    """Tags and rows of the `_atom_site` loop of a single-block mmCIF."""
    lines = text.splitlines()
    tags = rows = None
    index = 0
    while index < len(lines):
        if lines[index].strip() != "loop_":
            index += 1
            continue
        cursor = index + 1
        loop_tags = []
        while cursor < len(lines) and lines[cursor].strip().startswith("_"):
            loop_tags.append(lines[cursor].strip().split()[0])
            cursor += 1
        loop_rows = []
        while cursor < len(lines):
            stripped = lines[cursor].strip()
            if not stripped or stripped.startswith("#"):
                if loop_rows:
                    break
                cursor += 1
                continue
            if stripped == "loop_" or stripped.startswith("_") or stripped.startswith("data_"):
                break
            if stripped.startswith(";"):
                raise Rejected("Multi-line values are not supported in _atom_site")
            loop_rows.append(_cif_tokens(lines[cursor]))
            cursor += 1
        if loop_tags and loop_tags[0].startswith("_atom_site."):
            if tags is not None:
                raise Rejected("More than one _atom_site loop")
            tags, rows = loop_tags, loop_rows
        index = cursor
    if tags is None or not rows:
        raise Rejected("No _atom_site records found")
    if any(len(row) != len(tags) for row in rows):
        raise Rejected("Malformed _atom_site row")
    return tags, rows


def _parse_cif(text, max_atoms):
    tags, rows = _cif_atom_site(text)
    column = {tag.split(".", 1)[1]: position for position, tag in enumerate(tags)}
    for name in ("Cartn_x", "Cartn_y", "Cartn_z"):
        if name not in column:
            raise Rejected(f"Missing _atom_site.{name}")

    def value(row, *names):
        for name in names:
            position = column.get(name)
            if position is not None and row[position].strip() not in MISSING:
                return row[position].strip()
        return None

    records = []
    model = None
    for row in rows:
        group = value(row, "group_PDB")
        if group is not None and group != "ATOM":
            raise Rejected("Remove non-protein components before computing")
        model_number = value(row, "pdbx_PDB_model_num")
        if model_number is not None:
            if model is None:
                model = model_number
            elif model_number != model:
                raise Rejected("Only single-model structures are supported")
        if value(row, "label_alt_id", "auth_alt_id") is not None:
            raise Rejected("Alternate locations are not supported")
        resn = value(row, "auth_comp_id", "label_comp_id")
        atom = value(row, "auth_atom_id", "label_atom_id")
        if resn is None or atom is None:
            raise Rejected("Missing residue or atom name")
        if resn not in STANDARD:
            raise Rejected("Only standard amino acids are supported")
        try:
            xyz = tuple(float(value(row, name)) for name in ("Cartn_x", "Cartn_y", "Cartn_z"))
        except TypeError:
            raise Rejected("Missing coordinate") from None
        except ValueError:
            raise Rejected("Malformed coordinate") from None
        if not all(math.isfinite(coordinate) for coordinate in xyz):
            raise Rejected("Non-finite coordinate")
        records.append(dict(resn=resn, atom=atom, xyz=xyz,
                            auth_chain=value(row, "auth_asym_id"), auth_seq=value(row, "auth_seq_id"),
                            label_chain=value(row, "label_asym_id"), label_seq=value(row, "label_seq_id"),
                            ins=value(row, "pdbx_PDB_ins_code") or ""))
    if max_atoms and len(records) > max_atoms:
        raise Rejected(f"Atom limit exceeded ({len(records)} > {max_atoms})")

    def integer(raw, what):
        try:
            return int(raw)
        except (TypeError, ValueError):
            raise Rejected(f"Malformed {what}") from None

    author = all(r["auth_chain"] and r["auth_seq"] for r in records)
    label = all(r["label_chain"] and r["label_seq"] for r in records)
    if not (author or label):
        raise Rejected("Every residue needs author or label chain and sequence identifiers")
    residues = {}
    previous = None
    for record in records:
        if author:
            chain, seq = record["auth_chain"], integer(record["auth_seq"], "author residue number")
        else:
            chain, seq = record["label_chain"], integer(record["label_seq"], "label residue number")
        key = (chain, f"{seq}{record['ins']}")
        if key not in residues:
            residues[key] = _entry(
                chain, key[1], record["resn"], record["ins"],
                record["auth_chain"], integer(record["auth_seq"], "author residue number") if record["auth_seq"] else None,
                record["label_chain"], integer(record["label_seq"], "label residue number") if record["label_seq"] else None,
            )
        elif previous != key:
            raise Rejected("Repeated residue identifier")
        previous = key
        entry = residues[key]
        if entry["resn"] != record["resn"] or record["atom"] in entry["atoms"]:
            raise Rejected("Ambiguous residue or atom")
        entry["atoms"][record["atom"]] = record["xyz"]
    return _finish(list(residues.values()), len(records), max_atoms)


def parse(text, fmt="pdb", max_atoms=MAX_ATOMS):
    """Residues of a structure in file order, or `Rejected`."""
    if fmt == "pdb":
        return _parse_pdb(text, max_atoms)
    if fmt == "cif":
        return _parse_cif(text, max_atoms)
    raise Rejected(f"Unsupported structure format: {fmt}")


def _identity(entry):
    return dict(chain=entry["chain"], resi=entry["resi"], resn=entry["resn"],
                ins_code=entry["ins_code"], auth_chain=entry["auth_chain"],
                auth_seq=entry["auth_seq"], label_chain=entry["label_chain"],
                label_seq=entry["label_seq"])


def _authority(entries):
    return "auth" if entries[0]["auth_chain"] is not None else "label"


def inspect(text, fmt="pdb"):
    """Atom count and residue identities, or `Rejected`."""
    atoms, entries = parse(text, fmt)
    authority = _authority(entries)
    return atoms, [dict(_identity(entry), authority=authority) for entry in entries]


# --------------------------------------------------------------------------
# Selection helpers
# --------------------------------------------------------------------------


def _index(refs):
    # Parsing refuses a repeated identifier, so a selector maps to one position.
    return {(ref["chain"], ref["resi"]): position for position, ref in enumerate(refs)}


def _resolve(index, chain, resi):
    position = index.get((chain, resi))
    if position is not None:
        return position
    # A residue that exists only with an insertion code is named, never guessed:
    # silently editing 102A for a caller who wrote 102 would move the wrong atoms.
    coded = sorted(candidate for (candidate_chain, candidate) in index
                   if candidate_chain == chain and candidate.rstrip(_LETTERS) == resi)
    if coded:
        raise Rejected(f"Unknown residue {chain}:{resi}; "
                       + ", ".join(f"{chain}:{value}" for value in coded)
                       + " carries an insertion code")
    raise Rejected(f"Unknown residue {chain}:{resi}")


def _movable(request, refs, index, default_all):
    repack = request.get("repack") or []
    if repack and request.get("repack_all"):
        raise Rejected("Give either repack or repack_all, not both")
    if repack:
        return sorted({_resolve(index, item["chain"], item["resi"]) for item in repack})
    if request.get("repack_all") or default_all:
        return list(range(len(refs)))
    return []


def _groups(refs, scores, groups):
    out = []
    chains = {}
    for ref, score in zip(refs, scores, strict=True):
        chains.setdefault(ref["chain"], []).append(score)
    for chain, values in chains.items():
        out.append(dict(name=f"chain {chain}", kind="chain", residues=len(values), score=sum(values)))
    index = _index(refs)
    for group in groups or []:
        picked = sorted({_resolve(index, item["chain"], item["resi"]) for item in group["residues"]})
        out.append(dict(name=group["name"], kind="user", residues=len(picked),
                        score=sum(scores[position] for position in picked)))
    return out


def _validate_parameters(operation, request):
    allowed = PARAMETERS[operation]
    for name, default in DEFAULTS.items():
        if request.get(name, default) != default and name not in allowed:
            raise Rejected(f"{name} does not apply to {operation}")
    if operation == "tmol.edit" and not request.get("replacements"):
        raise Rejected("tmol.edit needs at least one replacement")
    if operation == "tmol.edit" and request.get("shell_angstrom") is not None:
        if request.get("repack") or request.get("repack_all"):
            raise Rejected("Give either shell_angstrom or repack/repack_all, not both")


def _validate_selectors(text, fmt, operation, request):
    _, entries = parse(text, fmt)
    refs = [_identity(entry) for entry in entries]
    index = _index(refs)
    for item in request.get("replacements") or []:
        _resolve(index, item["chain"], item["resi"])
        if item["to"].upper() not in STANDARD:
            raise Rejected(f"Unknown residue type {item['to']}")
    _movable(request, refs, index, default_all=operation in ("tmol.repack", "tmol.minimize", "tmol.relax"))
    for group in request.get("groups") or []:
        for item in group["residues"]:
            _resolve(index, item["chain"], item["resi"])


def validate(request):
    """Preflight: the contract holds and every selector resolves, or `Rejected`.

    A batch is only checked for its contract: an input the engine refuses is
    reported per input, so one bad structure does not discard the whole batch.
    """
    operation = request.get("operation")
    if operation == "tmol.batch":
        inputs = request.get("inputs") or []
        if not 1 <= len(inputs) <= MAX_BATCH:
            raise Rejected(f"A batch needs 1–{MAX_BATCH} inputs")
        batch_operation = request.get("batch_operation")
        if batch_operation not in BATCH_OPERATIONS:
            raise Rejected(f"Unsupported batch operation: {batch_operation}")
        if request.get("structure"):
            raise Rejected("A batch carries inputs, not a single structure")
        _validate_parameters(batch_operation, request)
        return
    if operation not in OPERATIONS:
        raise Rejected(f"Unsupported operation: {operation}")
    if not request.get("structure"):
        raise Rejected("A structure is required")
    if request.get("inputs") or request.get("batch_operation"):
        raise Rejected("inputs and batch_operation only apply to tmol.batch")
    _validate_parameters(operation, request)
    _validate_selectors(request["structure"], request.get("input_format", "pdb"), operation, request)


# --------------------------------------------------------------------------
# TMol operations
# --------------------------------------------------------------------------


def _device():
    import torch
    import tmol

    device = torch.device(DEVICE)
    if device.type == "cuda":
        if not torch.cuda.is_available() or not tmol.has_cuda():
            raise RuntimeError("CUDA unavailable")
        torch.cuda.set_device(device.index or 0)
    return device


def _build_pose(text, fmt, seed):
    import torch
    import tmol

    device = _device()
    torch.manual_seed(seed)
    pose = tmol.pose_stack_from_file(io.StringIO(text), fmt, device=device,
                                     optimize_hydrogens=True, packer_seed=seed)
    return pose


def _blocks(pose):
    info = pose.pdb_info
    return [(str(info.chain_labels[0][block]).strip(),
             str(int(info.residue_labels[0][block])) + str(info.residue_insertion_codes[0][block] or "").strip(),
             pose.block_type(0, block).name3)
            for block in range(pose.max_n_blocks)]


def _verify_identity(refs, blocks):
    if len(refs) != len(blocks):
        return False, f"Residue count changed ({len(refs)} input, {len(blocks)} in the engine)"
    for position, (ref, block) in enumerate(zip(refs, blocks, strict=True)):
        if (ref["chain"], ref["resi"], ref["resn"]) != block:
            return False, (f"Residue {position + 1} is {block[0]}:{block[1]} {block[2]} in the engine "
                           f"but {ref['chain']}:{ref['resi']} {ref['resn']} in the input")
    return True, None


def _score(pose, refs):
    import torch
    import tmol

    function = tmol.beta2016_score_function(device=pose.device)
    with torch.no_grad():
        terms = function.render_whole_pose_scoring_module(pose)(pose.coords, sum_terms=False)[:, 0].double()
        matrix = function.render_block_pair_scoring_module(pose)(pose.coords)[0].double()
        total = terms.sum().item()
        if not math.isfinite(total) or not torch.isfinite(matrix).all() or abs(
            matrix.sum().item() - total
        ) > 0.005 + abs(total) * 1e-4:
            raise Rejected("Inconsistent score decomposition")
        pairs = matrix + matrix.T
        scores = (pairs.sum(1) / 2).tolist()
        first, second = torch.triu_indices(len(refs), len(refs), 1, device=pose.device)
        values = pairs[first, second]
        top = values.abs().topk(min(20, values.numel())).indices.tolist()
        return dict(
            total_score=total, score_function="beta2016",
            terms=[dict(name=key.name, value=value)
                   for key, value in zip(function.all_score_types(), terms.tolist(), strict=True)],
            residues=[dict(ref, block=position, score=value)
                      for position, (ref, value) in enumerate(zip(refs, scores, strict=True))],
            pairs=[dict(a=refs[int(first[i])], b=refs[int(second[i])], score=values[i].item()) for i in top],
        )


def _gradients(pose, refs):
    import torch
    import tmol

    function = tmol.beta2016_score_function(device=pose.device)
    coords = pose.coords.clone().requires_grad_(True)
    energy = function.render_whole_pose_scoring_module(pose)(coords, sum_terms=True).sum()
    (gradient,) = torch.autograd.grad(energy, coords)
    offsets = pose.block_coord_offset64[0].tolist()
    counts = pose.n_ats_per_block[0].tolist()
    norms = [float(gradient[0, start:start + count].norm())
             for start, count in zip(offsets, counts, strict=True)]
    return dict(
        total_gradient_norm=float(gradient.norm()),
        gradients=[dict(ref, block=position, gradient=value)
                   for position, (ref, value) in enumerate(zip(refs, norms, strict=True))],
    )


def _atom_mask(pose, blocks):
    import torch

    mask = torch.zeros((pose.n_poses, pose.max_n_pose_atoms), dtype=torch.bool, device=pose.device)
    offsets = pose.block_coord_offset64[0].tolist()
    counts = pose.n_ats_per_block[0].tolist()
    for block in blocks:
        mask[0, offsets[block]:offsets[block] + counts[block]] = True
    return mask


def _block_mask(pose, blocks):
    import torch

    mask = torch.zeros((pose.n_poses, pose.max_n_blocks), dtype=torch.bool, device=pose.device)
    for block in blocks:
        mask[0, block] = True
    return mask


def _pack(pose, function, blocks, design, seed):
    """Repack `blocks`, keeping every identity except the designed ones."""
    import torch
    from tmol.pack._pack_rotamers import pack_rotamers
    from tmol.pack._packer_task import PackerPalette, PackerTask
    from tmol.pack.rotamer._fixed_aa_chi_sampler import FixedAAChiSampler
    from tmol.pack.rotamer._include_current_sampler import IncludeCurrentSampler
    from tmol.pack.rotamer.dunbrack._dunbrack_chi_sampler import (
        create_dunbrack_sampler_from_database,
    )

    target = _block_mask(pose, blocks)
    task = PackerTask(pose, PackerPalette())
    task.disable_packing_by_block_mask(~target)
    for block in blocks:
        single = torch.zeros_like(target)
        single[0, block] = True
        name3 = (design or {}).get(block) or pose.block_type(0, block).name3
        try:
            task.restrict_absent_name3s({name3}, single)
        except ValueError as exc:
            raise Rejected(f"Cannot build {name3}: {exc}") from None
    task.add_conformer_sampler(
        create_dunbrack_sampler_from_database(function._param_db, device=pose.device))
    task.add_conformer_sampler(FixedAAChiSampler())
    task.add_conformer_sampler(IncludeCurrentSampler())
    return pack_rotamers(pose, function, task, seed=seed)


def _neighbourhood(pose, seeds, shell):
    import torch

    coords = pose.coords[0]
    offsets = pose.block_coord_offset64[0].tolist()
    counts = pose.n_ats_per_block[0].tolist()
    seed_atoms = torch.cat([coords[offsets[b]:offsets[b] + counts[b]] for b in sorted(seeds)])
    picked = set(seeds)
    for block in range(pose.max_n_blocks):
        if block in picked:
            continue
        atoms = coords[offsets[block]:offsets[block] + counts[block]]
        if float(torch.cdist(atoms, seed_atoms).min()) <= shell:
            picked.add(block)
    return sorted(picked)


def _minimize(pose, function, blocks, space, max_iterations):
    import torch
    from tmol.optimization._minimizers import run_cart_min, run_kin_min

    options = {"max_iter": max_iterations} if max_iterations else {}
    if space == "chi":
        from tmol.kinematics._fold_forest import FoldForest
        from tmol.kinematics._move_map import MoveMap

        if not any(any(torsion.name.startswith("chi") for torsion in pose.block_type(0, block).torsions)
                   for block in blocks):
            raise Rejected("The selected residues have no side-chain torsions to minimize")
        forest = FoldForest.reasonable_fold_forest(pose)
        move_map = MoveMap.from_pose_stack(pose)
        selection = torch.tensor(blocks, dtype=torch.int64, device=pose.device)
        move_map.set_move_all_sc_tors_for_blocks(0, selection)
        return run_kin_min(pose, function, forest, move_map, optimizer_kwargs=options)
    return run_cart_min(pose, function, coord_mask=_atom_mask(pose, blocks), optimizer_kwargs=options)


def _relax(pose, function, blocks, num_repeats, max_iterations):
    from tmol.kinematics._move_map import CartesianMoveMap
    from tmol.relax import CartesianRelaxMinimizer, fast_relax
    from tmol.relax._fast_relax import default_relax_task_operation

    frozen = ~_block_mask(pose, blocks)
    minimizer = CartesianRelaxMinimizer(
        CartesianMoveMap(coord_mask=_atom_mask(pose, blocks)), max_iter=max_iterations)
    operations = [default_relax_task_operation(pose, function),
                  lambda task: task.disable_packing_by_block_mask(frozen)]
    return fast_relax(pose, function, minimizer=minimizer, task_operations=operations,
                      num_repeats=num_repeats)


def _writeback(text, fmt, refs, design, authority):
    """Judge whether the artifact may replace the caller's structure."""
    if authority == "label" and fmt == "pdb":
        return dict(safe=False, reason="PDB cannot carry label numbering",
                    identity=authority, notes=[], residues=[])
    try:
        _, entries = parse(text, fmt, max_atoms=None)
    except Rejected as exc:
        return dict(safe=False, reason=f"The artifact could not be re-read: {exc}",
                    identity=authority, notes=[], residues=[])
    out = [_identity(entry) for entry in entries]
    if len(out) != len(refs):
        return dict(safe=False, reason="Residue count changed in the artifact",
                    identity=authority, notes=[], residues=out)
    for position, (before, after) in enumerate(zip(refs, out, strict=True)):
        if (before["chain"], before["resi"]) != (after["chain"], after["resi"]):
            return dict(safe=False, reason=(
                f"Residue {position + 1} is {after['chain']}:{after['resi']} in the artifact "
                f"but {before['chain']}:{before['resi']} in the input"),
                identity=authority, notes=[], residues=out)
        expected = design.get(position, before["resn"])
        if after["resn"] != expected:
            return dict(safe=False, reason=(
                f"Residue {before['chain']}:{before['resi']} is {after['resn']} in the artifact, "
                f"expected {expected}"), identity=authority, notes=[], residues=out)
    notes = []
    if authority == "auth" and any(ref["label_seq"] is not None for ref in refs):
        notes.append("Label numbering in the artifact is regenerated by the engine; "
                     "author numbering is preserved.")
    return dict(safe=True, reason=None, identity=authority, notes=notes, residues=out)


def _single(request, text, fmt, operation):
    import torch
    import tmol

    seed = int(request.get("seed", 1))
    output_format = request.get("output_format", "pdb")
    _, entries = parse(text, fmt)
    refs = [_identity(entry) for entry in entries]
    authority = _authority(entries)
    index = _index(refs)
    pose = _build_pose(text, fmt, seed)
    verified, reason = _verify_identity(refs, _blocks(pose))

    design = {}
    result_refs = refs
    if operation in EDIT_OPERATIONS:
        function = tmol.beta2016_score_function(device=pose.device)
        if operation == "tmol.repack":
            blocks = _movable(request, refs, index, default_all=True)
            pose = _pack(pose, function, blocks, None, seed)
        elif operation == "tmol.minimize":
            blocks = _movable(request, refs, index, default_all=True)
            pose = _minimize(pose, function, blocks, request.get("space", "cartesian"),
                             request.get("max_iterations"))
        elif operation == "tmol.relax":
            blocks = _movable(request, refs, index, default_all=True)
            pose = _relax(pose, function, blocks, int(request.get("num_repeats", 2)),
                          request.get("max_iterations"))
        else:
            for item in request["replacements"]:
                block = _resolve(index, item["chain"], item["resi"])
                name3 = item["to"].upper()
                if design.setdefault(block, name3) != name3:
                    raise Rejected(f"Conflicting replacements for {item['chain']}:{item['resi']}")
            if request.get("repack") or request.get("repack_all"):
                blocks = _movable(request, refs, index, default_all=False)
            elif request.get("shell_angstrom") is not None:
                blocks = _neighbourhood(pose, set(design), float(request["shell_angstrom"]))
            else:
                blocks = []
            blocks = sorted(set(blocks) | set(design))
            pose = _pack(pose, function, blocks, design, seed)
        result_refs = [dict(ref, resn=design.get(position, ref["resn"]))
                       for position, ref in enumerate(refs)]
        engine_ok, engine_reason = _verify_identity(result_refs, _blocks(pose))
        verified = verified and engine_ok
        reason = reason or engine_reason

    scored = _score(pose, result_refs)
    result = dict(
        operation=operation, input_sha256=digest(text), input_format=fmt, seed=seed,
        device=str(pose.coords.device), tmol=version("tmol"), torch=str(torch.__version__),
        identity=dict(authority=authority, verified=verified, reason=reason),
        **scored,
    )
    scores = [row["score"] for row in scored["residues"]]
    if request.get("groups"):
        result["groups"] = _groups(result_refs, scores, request["groups"])
    if operation == "tmol.gradients":
        result.update(_gradients(pose, result_refs))
    if operation in EDIT_OPERATIONS:
        artifact = tmol.file_from_pose_stack(pose, file_format=output_format)
        writeback = _writeback(artifact, output_format, refs, design, authority)
        if not verified:
            writeback = dict(writeback, safe=False, reason=reason)
        result["writeback"] = writeback
        result["artifacts"] = [dict(name=f"final.{output_format}", text=artifact)]
    return result


def _batch(request):
    import torch
    import tmol

    inputs = request["inputs"]
    batch_operation = request["batch_operation"]
    seed = int(request.get("seed", 1))
    results = []
    for position, item in enumerate(inputs):
        single = {key: value for key, value in request.items()
                  if key not in ("inputs", "batch_operation", "operation")}
        single["operation"] = batch_operation
        single["structure"] = item["structure"]
        single["input_format"] = item.get("input_format", "pdb")
        entry = dict(index=position, ok=False, error=None, result=None)
        try:
            computed = _single(single, item["structure"], single["input_format"], batch_operation)
            for artifact in computed.get("artifacts", []):
                artifact["name"] = f"{position}-{artifact['name']}"
            entry.update(ok=True, result=computed)
        except Rejected as exc:
            entry["error"] = str(exc)
        results.append(entry)
    succeeded = sum(1 for entry in results if entry["ok"])
    if not succeeded:
        raise Rejected("Every batch input was refused: "
                       + "; ".join(entry["error"] for entry in results))
    return dict(
        operation="tmol.batch", batch_operation=batch_operation, seed=seed,
        device=str(_device()), tmol=version("tmol"), torch=str(torch.__version__),
        inputs_sha256=[digest(item["structure"]) for item in inputs],
        succeeded=succeeded, failed=len(results) - succeeded, results=results,
    )


def compute(request):
    """Run one validated request. Raises `Rejected` for a refused input."""
    if request.get("operation") == "tmol.batch":
        return _batch(request)
    return _single(request, request["structure"], request.get("input_format", "pdb"),
                   request["operation"])


if __name__ == "__main__":
    import json
    import sys

    print(json.dumps(compute(json.load(sys.stdin)), allow_nan=False))
