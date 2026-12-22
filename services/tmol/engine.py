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
import re
from contextlib import contextmanager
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

# A residue pair enters the sparse matrix when it contributes at least this much
# (REU); at most PAIR_MATRIX_LIMIT pairs are kept, largest magnitude first.
PAIR_MATRIX_THRESHOLD = 0.05
PAIR_MATRIX_LIMIT = 2048
# Convergence traces are downsampled to this many points per minimization run,
# and at most this many runs are reported.
CONVERGENCE_POINTS = 512
CONVERGENCE_RUNS = 16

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

# The artifact must carry the coordinates the engine computed. A file format
# rounds them, so the comparison allows for the coarsest one this engine
# writes (PDB keeps three decimals) and nothing more.
WRITEBACK_TOLERANCE = 2e-3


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


def _entry(chain, resi, resn, ins_code, auth_chain, auth_seq, label_chain, label_seq, authority):
    return dict(chain=chain, resi=resi, resn=resn, ins_code=ins_code,
                auth_chain=auth_chain, auth_seq=auth_seq,
                label_chain=label_chain, label_seq=label_seq,
                authority=authority, atoms={})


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
            residues[key] = _entry(chain, key[1], resn, ins, chain, seq, None, None, "auth")
        entry = residues[key]
        if entry["resn"] != resn or atom in entry["atoms"]:
            raise Rejected("Ambiguous residue or atom")
        entry["atoms"][atom] = xyz
    return _finish(list(residues.values()), atoms, max_atoms)


# A CIF 1.1 token stream: a comment runs to the end of its line, a quoted
# string ends at the first matching quote that is followed by whitespace or the
# end of the line, and anything else is a bare token. The scanner is anchored
# per line because a `;` text field is only one when it starts a line.
_CIF_TOKEN = re.compile(
    r"(?P<comment>\#[^\n]*)"
    r"|'(?P<single>(?:[^']|'(?![ \t]|$))*)'"
    r'|"(?P<double>(?:[^"]|"(?![ \t]|$))*)"'
    r"|(?P<bare>\S+)"
)
_CIF_KEYWORDS = ("loop_", "stop_", "global_")


def _cif_stream(text):
    """Tokens of a CIF stream as `(kind, value)` pairs, in file order.

    Kinds are `tag`, `keyword` (`loop_`, `data_*`, `save_*`, `stop_`,
    `global_`), `value` and `text` (a `;`-delimited multi-line field). Layout
    is not part of the stream: a record may span lines and one line may carry
    several records, so a caller reads records and never lines.
    """
    lines = text.splitlines()
    index = 0
    while index < len(lines):
        line = lines[index]
        index += 1
        if line.startswith(";"):
            body = [line[1:]]
            while index < len(lines) and not lines[index].startswith(";"):
                body.append(lines[index])
                index += 1
            if index == len(lines):
                raise Rejected("Unterminated multi-line value")
            index += 1
            yield "text", "\n".join(body)
            continue
        for match in _CIF_TOKEN.finditer(line):
            group = match.lastgroup
            if group == "comment":
                continue
            if group in ("single", "double"):
                yield "value", match.group(group)
                continue
            raw = match.group("bare")
            if raw[0] in "'\"":
                raise Rejected("Unterminated quoted value")
            lowered = raw.lower()
            if lowered.startswith("_"):
                yield "tag", lowered
            elif lowered in _CIF_KEYWORDS or lowered.startswith(("data_", "save_")):
                yield "keyword", lowered
            else:
                yield "value", raw


def _cif_loops(text):
    """Every loop of a CIF stream as `(tags, values)`, in file order.

    `values` keeps the token kind, so a caller can tell a multi-line text field
    from an ordinary value. A loop ends at the next tag, keyword or the end of
    the stream, never at a blank or commented line.
    """
    tokens = list(_cif_stream(text))
    index = 0
    while index < len(tokens):
        kind, value = tokens[index]
        index += 1
        if kind == "tag" and value.startswith("_atom_site."):
            raise Rejected("Only a looped _atom_site is supported")
        if not (kind == "keyword" and value == "loop_"):
            continue
        tags = []
        while index < len(tokens) and tokens[index][0] == "tag":
            tags.append(tokens[index][1])
            index += 1
        if not tags:
            raise Rejected("A loop_ without tags")
        values = []
        while index < len(tokens) and tokens[index][0] in ("value", "text"):
            values.append(tokens[index])
            index += 1
        yield tags, values


def _cif_atom_site(text):
    """Tags and rows of the `_atom_site` loop of an mmCIF stream."""
    tags = rows = None
    for loop_tags, values in _cif_loops(text):
        if not loop_tags[0].startswith("_atom_site."):
            continue
        if tags is not None:
            raise Rejected("More than one _atom_site loop")
        tags = loop_tags
        # A `;` field inside `_atom_site` is not read as a coordinate, so the
        # engine refuses the file instead of keeping the rows it did understand.
        if any(kind == "text" for kind, _ in values):
            raise Rejected("Multi-line values are not supported in _atom_site")
        if len(values) % len(tags):
            raise Rejected("Malformed _atom_site row")
        rows = [[value for _, value in values[start:start + len(tags)]]
                for start in range(0, len(values), len(tags))]
    if tags is None or not rows:
        raise Rejected("No _atom_site records found")
    return tags, rows


def _parse_cif(text, max_atoms):
    tags, rows = _cif_atom_site(text)
    # CIF tags are case-insensitive; the stream yields them lower-cased.
    column = {tag.split(".", 1)[1]: position for position, tag in enumerate(tags)}
    for name in ("Cartn_x", "Cartn_y", "Cartn_z"):
        if name.lower() not in column:
            raise Rejected(f"Missing _atom_site.{name}")

    def value(row, *names):
        for name in names:
            position = column.get(name.lower())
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

    # The numbering this file is read with is decided here, over every record,
    # and stored on every residue: a later reader must not re-guess it from one
    # residue, and a structure whose author numbering is only partly present
    # falls back to label numbering as a whole.
    author = all(r["auth_chain"] and r["auth_seq"] for r in records)
    label = all(r["label_chain"] and r["label_seq"] for r in records)
    if not (author or label):
        raise Rejected("Every residue needs author or label chain and sequence identifiers")
    authority = "auth" if author else "label"
    residues = {}
    previous = None
    for record in records:
        auth_seq = integer(record["auth_seq"], "author residue number") if record["auth_seq"] else None
        label_seq = integer(record["label_seq"], "label residue number") if record["label_seq"] else None
        if authority == "auth":
            chain, seq = record["auth_chain"], auth_seq
        else:
            chain, seq = record["label_chain"], label_seq
        key = (chain, f"{seq}{record['ins']}")
        if key not in residues:
            residues[key] = _entry(chain, key[1], record["resn"], record["ins"],
                                   record["auth_chain"], auth_seq,
                                   record["label_chain"], label_seq, authority)
        elif previous != key:
            raise Rejected("Repeated residue identifier")
        previous = key
        entry = residues[key]
        # Every atom of one residue must name the same residue: two atoms that
        # agree on the key but disagree on any other identifier would be two
        # residues the engine silently merged.
        if (entry["auth_chain"], entry["auth_seq"], entry["label_chain"], entry["label_seq"]) != (
                record["auth_chain"], auth_seq, record["label_chain"], label_seq):
            raise Rejected(f"Atoms of residue {chain}:{key[1]} carry different identifiers")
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
    """The numbering the parser chose for this structure, never re-guessed.

    Reading it off one residue would call a file author-numbered when only
    that residue carries author identifiers, and the label-to-PDB writeback
    gate would then trust the wrong numbering.
    """
    return entries[0]["authority"]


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


def accepted_parameters(operation, request):
    """Every parameter this operation accepts, at the value the engine used.

    A parameter the caller left out is reported at its default, so a reader
    compares the whole accepted set and never a subset of what one side
    happened to send. A parameter this operation does not accept cannot be
    anything but its default (`_validate_parameters` refuses the rest), so it
    is not part of the fingerprint.
    """
    out = {}
    for name in sorted(PARAMETERS[operation]):
        value = request.get(name, DEFAULTS[name])
        # A list default is shared module state; the result must not alias it.
        out[name] = list(value) if isinstance(value, list) else value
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


def _pose_atoms(pose):
    """Atom names and coordinates of every block, in block order."""
    offsets = pose.block_coord_offset64[0].tolist()
    counts = pose.n_ats_per_block[0].tolist()
    atoms = []
    for block in range(pose.max_n_blocks):
        names = [atom.name for atom in pose.block_type(0, block).atoms]
        start = offsets[block]
        coords = pose.coords[0, start:start + counts[block]].double().tolist()
        atoms.append(dict(names=names, coords=[tuple(xyz) for xyz in coords]))
    return atoms


def _verify_identity(refs, blocks):
    if len(refs) != len(blocks):
        return False, f"Residue count changed ({len(refs)} input, {len(blocks)} in the engine)"
    for position, (ref, block) in enumerate(zip(refs, blocks, strict=True)):
        if (ref["chain"], ref["resi"], ref["resn"]) != block:
            return False, (f"Residue {position + 1} is {block[0]}:{block[1]} {block[2]} in the engine "
                           f"but {ref['chain']}:{ref['resi']} {ref['resn']} in the input")
    return True, None


def _pair_matrix(size, first, second, values, diagonal):
    """Sparse residue-pair contributions, addressed by block index.

    `values` is the strict upper triangle, so it holds only the inter-residue
    part of the score; the intra-residue part is half of `diagonal`, which the
    per-residue scores count once per side. The whole pose therefore adds up to
    `sum_intra + sum_pairs`, `sum_kept` is how much of `sum_pairs` the kept
    entries carry, and `truncated` says whether pairs were dropped.
    """
    import torch

    keep = values.abs() >= PAIR_MATRIX_THRESHOLD
    kept = int(keep.sum().item())
    truncated = kept > PAIR_MATRIX_LIMIT
    if truncated:
        order = values.abs().topk(PAIR_MATRIX_LIMIT).indices
        keep = torch.zeros_like(keep)
        keep[order] = True
        kept = PAIR_MATRIX_LIMIT
    entries = [[a, b, value] for a, b, value in
               zip(first[keep].tolist(), second[keep].tolist(), values[keep].tolist(), strict=True)]
    return dict(size=size, threshold=PAIR_MATRIX_THRESHOLD, kept=kept,
                total=int(values.numel()), truncated=truncated,
                sum_kept=sum(entry[2] for entry in entries),
                sum_pairs=float(values.sum().item()),
                sum_intra=float(diagonal.sum().item()) / 2, entries=entries)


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
            pair_matrix=_pair_matrix(len(refs), first, second, values, pairs.diagonal()),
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


class _Trace:
    """Energy evaluations of every minimization run inside one operation."""

    def __init__(self):
        self.runs = []


@contextmanager
def _recorded(trace):
    """Record the energy of every L-BFGS closure evaluation.

    The optimizer keeps its own class and its reuse behaviour: swapping in a
    recording subclass makes the relax schedule rebuild its optimizer and
    changes the trajectory. Wrapping `step` for the duration of one operation
    only reads losses the optimizer already computed, and the worker runs one
    operation at a time, so nothing else observes the patch.
    """
    from tmol.optimization._lbfgs_armijo import LBFGS_Armijo

    original = LBFGS_Armijo.step

    def step(self, closure, value_only_closure=None):
        scores = []

        def recording():
            loss = closure()
            scores.append(float(loss.detach().double().sum().item()))
            return loss

        outcome = original(self, recording, value_only_closure)
        iterations = max((int(state.get("n_iter", 0)) for state in self.state.values()), default=0)
        trace.runs.append(dict(iterations=iterations, scores=scores))
        return outcome

    LBFGS_Armijo.step = step
    try:
        yield
    finally:
        LBFGS_Armijo.step = original


def _thin(points, limit):
    if len(points) <= limit:
        return points
    step = (len(points) - 1) / (limit - 1)
    picked = sorted({round(index * step) for index in range(limit)} | {len(points) - 1})
    return [points[index] for index in picked]


def _convergence(kind, trace):
    """Best energy so far per evaluation, one entry per minimization run."""
    runs = []
    for index, run in enumerate(trace.runs[:CONVERGENCE_RUNS]):
        best, floor = [], math.inf
        for step, score in enumerate(run["scores"], start=1):
            floor = min(floor, score)
            best.append([step, floor])
        runs.append(dict(index=index, iterations=run["iterations"], evaluations=len(run["scores"]),
                         points=_thin(best, CONVERGENCE_POINTS)))
    return dict(kind=kind, runs=runs, truncated=len(trace.runs) > CONVERGENCE_RUNS)


def _minimize(pose, function, blocks, space, max_iterations, trace):
    import torch
    from tmol.optimization._minimizers import run_cart_min, run_kin_min

    options = {"max_iter": max_iterations} if max_iterations else {}
    with _recorded(trace):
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


def _relax(pose, function, blocks, num_repeats, max_iterations, trace):
    from tmol.kinematics._move_map import CartesianMoveMap
    from tmol.relax import CartesianRelaxMinimizer, fast_relax
    from tmol.relax._fast_relax import default_relax_task_operation

    frozen = ~_block_mask(pose, blocks)
    minimizer = CartesianRelaxMinimizer(
        CartesianMoveMap(coord_mask=_atom_mask(pose, blocks)), max_iter=max_iterations)
    operations = [default_relax_task_operation(pose, function),
                  lambda task: task.disable_packing_by_block_mask(frozen)]
    with _recorded(trace):
        return fast_relax(pose, function, minimizer=minimizer, task_operations=operations,
                          num_repeats=num_repeats)


def _atom_postcondition(entries, prepared, final, movable):
    """Why the artifact's atoms are not the ones the engine built, or None.

    `final` is the pose the operation produced and `prepared` the pose it
    started from. The artifact must carry exactly the atoms of `final`, at the
    coordinates of `final`, and every residue outside `movable` must still sit
    where `prepared` had it.
    """
    if len(entries) != len(final):
        return "Residue count changed in the artifact"
    for position, (entry, block) in enumerate(zip(entries, final, strict=True)):
        atoms = entry["atoms"]
        name = f"{entry['chain']}:{entry['resi']}"
        names = block["names"]
        if set(atoms) != set(names):
            missing = sorted(set(names) - set(atoms))
            unexpected = sorted(set(atoms) - set(names))
            return (f"Residue {name} does not carry the atoms the engine built "
                    f"(missing {missing or 'none'}, unexpected {unexpected or 'none'})")
        for atom, xyz in zip(names, block["coords"], strict=True):
            found = atoms[atom]
            if not all(math.isfinite(value) for value in found):
                return f"Residue {name} atom {atom} is not a finite coordinate"
            if max(abs(a - b) for a, b in zip(found, xyz)) > WRITEBACK_TOLERANCE:
                return f"Residue {name} atom {atom} is not where the engine left it"
        if prepared is not None and position not in movable:
            before = prepared[position]
            if before["names"] != names:
                return f"Residue {name} changed its atoms, but the operation did not touch it"
            for atom, xyz in zip(before["names"], before["coords"], strict=True):
                if max(abs(a - b) for a, b in zip(atoms[atom], xyz)) > WRITEBACK_TOLERANCE:
                    return f"Residue {name} atom {atom} moved, but the operation did not touch it"
    return None


def _writeback(text, fmt, refs, design, authority, prepared=None, final=None, movable=None):
    """Judge whether the artifact may replace the caller's structure.

    Residue count, identifiers and names are necessary but not sufficient: an
    artifact with the right residues can still carry the wrong atoms. When the
    caller passes the poses it computed from, every atom of the artifact is
    checked against them as well.
    """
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
    if final is not None:
        reason = _atom_postcondition(entries, prepared, final, movable or set())
        if reason:
            return dict(safe=False, reason=reason, identity=authority, notes=[], residues=out)
    notes = []
    if authority == "auth" and any(ref["label_seq"] is not None for ref in refs):
        notes.append("Label numbering in the artifact is regenerated by the engine; "
                     "author numbering is preserved.")
    return dict(safe=True, reason=None, identity=authority, notes=notes, residues=out)


def _single(request, text, fmt, operation):
    import torch
    import tmol
    from time import monotonic

    seed = int(request.get("seed", 1))
    output_format = request.get("output_format", "pdb")
    # Reading the file is reported apart from the engine work, so a caller can
    # tell a slow parse from a slow energy evaluation.
    started = monotonic()
    _, entries = parse(text, fmt)
    parse_ms = round((monotonic() - started) * 1000, 2)
    refs = [_identity(entry) for entry in entries]
    authority = _authority(entries)
    index = _index(refs)
    pose = _build_pose(text, fmt, seed)
    # Residue identity is what every per-residue number and every write-back is
    # addressed by, so a pose that does not match the file is refused before
    # any work: mapping a score onto a reordered residue would be wrong and
    # would look right.
    verified, reason = _verify_identity(refs, _blocks(pose))
    if not verified:
        raise Rejected(f"The engine built a different structure: {reason}")

    design = {}
    result_refs = refs
    trace = _Trace()
    prepared = final = None
    if operation in EDIT_OPERATIONS:
        prepared = _pose_atoms(pose)
        function = tmol.beta2016_score_function(device=pose.device)
        if operation == "tmol.repack":
            blocks = _movable(request, refs, index, default_all=True)
            pose = _pack(pose, function, blocks, None, seed)
        elif operation == "tmol.minimize":
            blocks = _movable(request, refs, index, default_all=True)
            pose = _minimize(pose, function, blocks, request.get("space", "cartesian"),
                             request.get("max_iterations"), trace)
        elif operation == "tmol.relax":
            blocks = _movable(request, refs, index, default_all=True)
            pose = _relax(pose, function, blocks, int(request.get("num_repeats", 2)),
                          request.get("max_iterations"), trace)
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
        if not engine_ok:
            raise Rejected(f"The engine changed the residue identity: {engine_reason}")
        final = _pose_atoms(pose)

    scored = _score(pose, result_refs)
    result = dict(
        operation=operation, input_sha256=digest(text), input_format=fmt, seed=seed,
        device=str(pose.coords.device), tmol=version("tmol"), torch=str(torch.__version__),
        parse_ms=parse_ms,
        # The parameters this run accepted are part of the result, so a reader
        # can tell two runs of one operation apart without guessing from the
        # numbers they produced.
        parameters=accepted_parameters(operation, request),
        identity=dict(authority=authority, verified=True, reason=None),
        **scored,
    )
    scores = [row["score"] for row in scored["residues"]]
    if request.get("groups"):
        result["groups"] = _groups(result_refs, scores, request["groups"])
    if operation == "tmol.gradients":
        result.update(_gradients(pose, result_refs))
    if trace.runs:
        result["convergence"] = _convergence(
            "relax" if operation == "tmol.relax" else "minimize", trace)
    if operation in EDIT_OPERATIONS:
        artifact = tmol.file_from_pose_stack(pose, file_format=output_format)
        result["writeback"] = _writeback(artifact, output_format, refs, design, authority,
                                        prepared=prepared, final=final, movable=set(blocks))
        result["artifacts"] = [dict(name=f"final.{output_format}", text=artifact)]
    return result


def _batch(request):
    import copy

    import torch
    import tmol

    inputs = request["inputs"]
    batch_operation = request["batch_operation"]
    seed = int(request.get("seed", 1))
    results = []
    computed = {}
    duplicates = 0
    for position, item in enumerate(inputs):
        single = {key: value for key, value in request.items()
                  if key not in ("inputs", "batch_operation", "operation")}
        single["operation"] = batch_operation
        single["structure"] = item["structure"]
        single["input_format"] = item.get("input_format", "pdb")
        # Identical inputs in one batch are computed once; the same seed makes
        # the second copy the same result, so only the artifact names differ.
        key = (digest(item["structure"]), single["input_format"])
        entry = dict(index=position, ok=False, error=None, result=None)
        if key in computed:
            duplicates += 1
            entry.update(ok=True, result=copy.deepcopy(computed[key]))
        else:
            try:
                computed[key] = _single(single, item["structure"], single["input_format"], batch_operation)
                entry.update(ok=True, result=copy.deepcopy(computed[key]))
            except Rejected as exc:
                entry["error"] = str(exc)
            except Exception as exc:
                # One input that parses but makes TMol raise anything else is
                # still one input: it is reported on its own entry and the rest
                # of the batch runs, so a native fault on one structure never
                # aborts the batch or costs the worker its warm runtime.
                entry["error"] = f"{type(exc).__name__}: {exc}"
        for artifact in (entry["result"] or {}).get("artifacts", []):
            artifact["name"] = f"{position}-{artifact['name']}"
        results.append(entry)
    succeeded = sum(1 for entry in results if entry["ok"])
    if not succeeded:
        raise Rejected("Every batch input was refused: "
                       + "; ".join(entry["error"] for entry in results))
    return dict(
        operation="tmol.batch", batch_operation=batch_operation, seed=seed,
        device=str(_device()), tmol=version("tmol"), torch=str(torch.__version__),
        inputs_sha256=[digest(item["structure"]) for item in inputs],
        succeeded=succeeded, failed=len(results) - succeeded, duplicates=duplicates,
        results=results,
    )


def compute(request):
    """Run one validated request. Raises `Rejected` for a refused input."""
    if request.get("operation") == "tmol.batch":
        return _batch(request)
    return _single(request, request["structure"], request.get("input_format", "pdb"),
                   request["operation"])


# Three glycines: the smallest input that still builds a pose, scores it and
# runs the packer, which is what a first caller job would otherwise pay for.
WARMUP_PDB = """ATOM      1  N   GLY A   1       0.000   0.000   0.000  1.00  0.00           N
ATOM      2  CA  GLY A   1       1.460   0.000   0.000  1.00  0.00           C
ATOM      3  C   GLY A   1       2.000   1.420   0.000  1.00  0.00           C
ATOM      4  O   GLY A   1       1.320   2.400   0.200  1.00  0.00           O
ATOM      5  N   GLY A   2       3.290   1.510  -0.240  1.00  0.00           N
ATOM      6  CA  GLY A   2       4.000   0.300  -0.600  1.00  0.00           C
ATOM      7  C   GLY A   2       5.500   0.550  -0.400  1.00  0.00           C
ATOM      8  O   GLY A   2       6.000   1.660  -0.200  1.00  0.00           O
ATOM      9  N   GLY A   3       6.200  -0.560  -0.470  1.00  0.00           N
ATOM     10  CA  GLY A   3       7.640  -0.460  -0.260  1.00  0.00           C
ATOM     11  C   GLY A   3       8.200  -1.840   0.050  1.00  0.00           C
ATOM     12  O   GLY A   3       7.500  -2.860   0.100  1.00  0.00           O
END
"""


def warmup():
    """Build, score and pack one tiny pose so the first caller job is warm.

    Reports what happened instead of raising: a provider must still start when
    one stage cannot be warmed, and the caller can see that it was not.
    """
    from time import monotonic

    started = monotonic()
    try:
        import tmol

        _, entries = parse(WARMUP_PDB, "pdb")
        refs = [_identity(entry) for entry in entries]
        pose = _build_pose(WARMUP_PDB, "pdb", 1)
        _score(pose, refs)
        _pack(pose, tmol.beta2016_score_function(device=pose.device), list(range(len(refs))), None, 1)
        return dict(ok=True, error=None, ms=round((monotonic() - started) * 1000, 2))
    except Exception as exc:  # a warm-up must never keep the provider down
        return dict(ok=False, error=f"{type(exc).__name__}: {exc}",
                    ms=round((monotonic() - started) * 1000, 2))


if __name__ == "__main__":
    import json
    import sys

    print(json.dumps(compute(json.load(sys.stdin)), allow_nan=False))
