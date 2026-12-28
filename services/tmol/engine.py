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
DNA_NAMES = frozenset(("DA", "DC", "DG", "DT"))
SUPPORTED_IONS = frozenset(("ZN", "CA"))
WATER_NAMES = frozenset(("HOH", "WAT", "DOD", "OH2"))
ION_NAMES = frozenset(
    "ZN CA MG NA CL K BR I F LI RB CS SR BA MN FE FE2 FE3 CO NI CU CU1 CU2 HG CD PB AG AU PT GAD".split()
)
RNA_NAMES = frozenset(("A", "C", "G", "U", "I", "RA", "RC", "RG", "RU"))
COFACTOR_NAMES = frozenset(
    "HEM HEC HN NAD NAP NAI FAD FMN COA ATP ADP AMP GTP GDP PLP BTN TPP PQQ B12 HCO".split()
)
MODIFIED_NAMES = frozenset(
    "MSE SEP PTR TPO PYR CSO CSD OCS CSS KCX MLY M3L FME NLE ALY CME SMC HIC PSE PCA CYX CYM".split()
)
MISSING = ("", ".", "?")
_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

# Component classes shared with spike.REQUIRED_CLASSES and /v1/capabilities.
REQUIRED_CLASSES = (
    "protein", "water", "ion", "ligand", "cofactor", "modified residue", "nucleic acid",
)
_SINGLE_OPS = ("tmol.score", "tmol.gradients")
_ALL_SINGLE_OPS = _SINGLE_OPS + ("tmol.repack", "tmol.minimize", "tmol.relax", "tmol.edit")

COMPONENT_SUPPORT = {
    "protein": dict(
        status="supported", supported_operations=list(_ALL_SINGLE_OPS), batch_supported=True,
        scope="20 standard amino acids (ATOM) with complete N/CA/C/O backbone",
        reason="Full beta2016 amino-acid parameterization and rotamer/kinematics support.",
        energy_terms="All standard beta2016 protein terms apply; default solvent is excluded.",
    ),
    "water": dict(
        status="rejected", supported_operations=[], batch_supported=False,
        scope="HOH/WAT/DOD water instances are never admitted into a scored pose",
        reason=("Upstream default pose construction drops solvent waters (or refuses water-only "
                "inputs), so a reported score would silently omit solvent."),
        energy_terms="No water contribution is included; water-only input is rejected.",
    ),
    "ion": dict(
        status="partial", supported_operations=list(_SINGLE_OPS), batch_supported=True,
        scope=("Single-species frozen ZN or CA ions in an ATOM protein metalloprotein complex "
               "(tmol.batch allowed for score/gradients only, judged per input)"),
        reason=("Only ZN and CA co-occurring with protein (and not mixed with DNA or other ion "
                "species) pass pose bijection and atom verification; score and gradients only."),
        energy_terms="metal_coordination and fa_elec/lk_ball terms are active; virtual V* atoms stay internal.",
    ),
    "ligand": dict(
        status="rejected", supported_operations=[], batch_supported=False,
        scope="Organic ligands such as MK1 are explicitly rejected",
        reason=("Default pose construction drops ligands (producing a protein-only score); "
                "prepare_ligands=True fails with missing beta2016 Elec charge atom parameters."),
        energy_terms="No ligand terms are supported.",
    ),
    "cofactor": dict(
        status="rejected", supported_operations=[], batch_supported=False,
        scope="HEM/ATP/cofactor components are explicitly rejected",
        reason=("Default pose construction drops ATP or loses the HEM porphyrin ring and shifts FE2; "
                "prepared cofactors lack beta2016 Elec charge parameters."),
        energy_terms="No cofactor terms are supported.",
    ),
    "modified residue": dict(
        status="rejected", supported_operations=[], batch_supported=False,
        scope="MSE/SEP/PTR and non-standard or HETATM amino-acid residues are rejected",
        reason=("MSE is silently rewritten to MET with SE lost; SEP/PTR are dropped by default pose "
                "construction or lack beta2016 Elec charge parameters when prepared."),
        energy_terms="No modified-residue terms are supported; identity rewriting is forbidden.",
    ),
    "nucleic acid": dict(
        status="partial", supported_operations=list(_SINGLE_OPS), batch_supported=True,
        scope=("Strictly bijective canonical DNA (ATOM DA/DC/DG/DT with C1') alone or with protein "
               "(tmol.batch allowed for score/gradients only, judged per input)"),
        reason=("Canonical DNA passes atom and instance identity checks; RNA and non-bijective "
                "nucleic terminus mixes are rejected. Mutating operations are rejected on DNA."),
        energy_terms=("na_torsion and na_torsion_well plus general fa_*/hbond/cart_*/lk_ball*/ref terms "
                      "are non-zero; protein-specific rama/omega/dunbrack terms are zero on pure DNA."),
    ),
}

HETEROGENEOUS_SCORE_CAVEAT = (
    "REU is the score unit of the energy function the provider reports; it is not an experimental "
    "ΔG and not a binding affinity. This score sums beta2016 terms over the verified mapped pose "
    "components only (solvent waters and unsupported ligands/cofactors/modified residues are not "
    "part of the pose); it does not estimate complex association thermodynamics."
)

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


def _classify(resn, group_pdb, atom_names):
    if group_pdb == "ATOM" and resn in STANDARD:
        return "protein"
    if resn in DNA_NAMES or resn in RNA_NAMES:
        return "nucleic acid"
    if resn in WATER_NAMES:
        return "water"
    if resn in ION_NAMES:
        return "ion"
    if resn in COFACTOR_NAMES:
        return "cofactor"
    if resn in MODIFIED_NAMES or resn in STANDARD or BACKBONE <= set(atom_names):
        return "modified residue"
    if group_pdb == "ATOM":
        return "modified residue"
    return "ligand"


def _entry(chain, resi, resn, ins_code, auth_chain, auth_seq, label_chain, label_seq, authority,
           group_pdb="ATOM", chem_comp_id=None, elements=None):
    atoms_group = group_pdb or "ATOM"
    kind = _classify(resn, atoms_group, ())
    return dict(chain=chain, resi=resi, resn=resn, ins_code=ins_code,
                auth_chain=auth_chain, auth_seq=auth_seq,
                label_chain=label_chain, label_seq=label_seq,
                authority=authority, group_pdb=atoms_group,
                chem_comp_id=chem_comp_id or resn, component_kind=kind,
                elements=dict(elements or {}), atoms={})


def _entry_rejection(entry):
    kind, resn = entry["component_kind"], entry["resn"]
    name = f"{entry['chain']}:{entry['resi']}"
    base = ("Remove non-protein components before computing"
            if entry["group_pdb"] != "ATOM" else "Only standard amino acids are supported")
    if kind == "water":
        detail = (f"water component {resn} ({name}) is dropped by upstream default pose construction, "
                  "so a reported score would silently omit solvent water; water-only poses are refused "
                  "by TMol. Remove water or use a solvent-aware model outside TMol.")
    elif kind == "ion":
        detail = (f"ion component {resn} ({name}) is not an admitted frozen context ion: only single-species "
                  "ZN or CA ions inside a protein metalloprotein complex are supported (score and gradients "
                  "only). Other ions (e.g. CL, NA, MG) were measured to be dropped or lose neighboring "
                  "nucleotides, breaking atom bijection.")
    elif kind == "cofactor":
        detail = (f"cofactor component {resn} ({name}) is unsupported: default pose construction drops ATP "
                  "or strips HEM down to a shifted FE2 ion while losing the porphyrin ring, and "
                  "prepare_ligands=True fails with missing beta2016 Elec charge atom parameters.")
    elif kind == "modified residue":
        if resn == "MSE":
            detail = (f"modified residue component {resn} ({name}) is unsupported: upstream pose "
                      "construction silently rewrites MSE to MET and drops the selenium SE atom, "
                      "which violates chemical identity and atom-level bijection.")
        else:
            detail = (f"modified residue component {resn} ({name}) is unsupported: default pose "
                      "construction drops non-standard modified residues (or non-ATOM standard residues), "
                      "and prepared blocks lack beta2016 Elec charge atom parameters.")
    elif kind == "nucleic acid":
        detail = (f"nucleic acid component {resn} ({name}) is outside the supported nucleic scope: only "
                  "canonical ATOM DNA (DA/DC/DG/DT) was verified bijective; RNA and non-polymer nucleic "
                  "components are unverified and rejected.")
    else:
        detail = (f"ligand component {resn} ({name}) is unsupported: default pose construction silently "
                  "drops organic ligands and returns a protein-only score, while prepare_ligands=True "
                  "fails with missing beta2016 Elec charge atom parameters (no ligand charge model).")
    return Rejected(f"{base}: {detail}")


def _check_components(entries):
    for entry in entries:
        entry["component_kind"] = _classify(entry["resn"], entry["group_pdb"], entry["atoms"])
        kind = entry["component_kind"]
        if kind == "protein":
            continue
        if kind == "nucleic acid" and entry["resn"] in DNA_NAMES and entry["group_pdb"] == "ATOM":
            continue
        if kind == "ion" and entry["resn"] in SUPPORTED_IONS:
            continue
        raise _entry_rejection(entry)

    for entry in entries:
        if entry["component_kind"] == "protein":
            if not BACKBONE <= set(entry["atoms"]):
                raise Rejected("Incomplete backbone")
        elif entry["component_kind"] == "nucleic acid":
            if not ("C1'" in entry["atoms"] or "C1*" in entry["atoms"]):
                raise Rejected(f"Incomplete DNA backbone (missing C1') on canonical DNA residue "
                               f"{entry['chain']}:{entry['resi']} {entry['resn']}")

    ions = [entry for entry in entries if entry["component_kind"] == "ion"]
    has_dna = any(entry["component_kind"] == "nucleic acid" for entry in entries)
    has_protein = any(entry["component_kind"] == "protein" for entry in entries)
    if ions:
        if not has_protein or has_dna:
            raise Rejected("Remove non-protein components before computing: context ZN/CA ions are only "
                           "supported in protein metalloprotein complexes (not ion-only and not mixed "
                           "with nucleic acid components, whose pose mixes were measured non-bijective)")
        species = sorted({entry["resn"] for entry in ions})
        if len(species) > 1:
            raise Rejected("Remove non-protein components before computing: mixed metal ion species "
                           f"({', '.join(species)}) in one structure are outside the verified F1 scope; "
                           "only single-species ZN or single-species CA metalloproteins are supported")
        if any(entry["auth_chain"] is None or entry["auth_seq"] is None for entry in ions):
            raise Rejected("Every residue needs author or label chain and sequence identifiers: "
                           "context ions require author chain and sequence identifiers for write-back")

    seen = set()
    for entry in entries:
        key = (entry["chain"], entry["resi"])
        if key in seen:
            raise Rejected("Repeated residue identifier")
        seen.add(key)


def _finish(entries, atoms, max_atoms):
    if not 1 <= len(entries) <= MAX_RESIDUES:
        raise Rejected(f"Expected 1–{MAX_RESIDUES} residues")
    if max_atoms and atoms > max_atoms:
        raise Rejected(f"Atom limit exceeded ({atoms} > {max_atoms})")
    _check_components(entries)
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
        if kind not in ("ATOM", "HETATM"):
            continue
        group_pdb = kind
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
        element = line[76:78].strip().upper() if len(line) >= 78 else ""
        # Group by authority chain/sequence plus record kind so non-polymer HETATM
        # rows never collide with polymer ATOM rows, and label_seq_id is never used.
        key = (chain, f"{seq}{ins}", group_pdb)
        if key in residues and previous != key:
            raise Rejected("Repeated residue identifier")
        previous = key
        if key not in residues:
            residues[key] = _entry(chain, key[1], resn, ins, chain, seq, None, None, "auth",
                                   group_pdb=group_pdb)
        entry = residues[key]
        if entry["resn"] != resn or atom in entry["atoms"]:
            raise Rejected("Ambiguous residue or atom")
        entry["atoms"][atom] = xyz
        entry["elements"][atom] = element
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
        group = value(row, "group_PDB") or "ATOM"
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
        try:
            xyz = tuple(float(value(row, name)) for name in ("Cartn_x", "Cartn_y", "Cartn_z"))
        except TypeError:
            raise Rejected("Missing coordinate") from None
        except ValueError:
            raise Rejected("Malformed coordinate") from None
        if not all(math.isfinite(coordinate) for coordinate in xyz):
            raise Rejected("Non-finite coordinate")
        records.append(dict(resn=resn, chem_comp_id=value(row, "label_comp_id") or resn,
                            group_pdb=group, atom=atom, xyz=xyz,
                            type_symbol=value(row, "type_symbol") or "",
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
    # falls back to label numbering as a whole. `label` is already False when
    # non-polymer label_seq_id cells are missing, so label numbering is never
    # None on an admitted entry.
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
        key = (chain, f"{seq}{record['ins']}", record["group_pdb"])
        if key not in residues:
            residues[key] = _entry(chain, key[1], record["resn"], record["ins"],
                                   record["auth_chain"], auth_seq,
                                   record["label_chain"], label_seq, authority,
                                   group_pdb=record["group_pdb"],
                                   chem_comp_id=record["chem_comp_id"])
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
        entry["elements"][record["atom"]] = record["type_symbol"].upper()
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
                label_seq=entry["label_seq"],
                chem_comp_id=entry.get("chem_comp_id", entry["resn"]),
                group_pdb=entry.get("group_pdb", "ATOM"),
                component_kind=entry.get("component_kind", "protein"))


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


def _check_operation_support(entries, operation):
    """Operation policy per component kind, applied in preflight and compute.

    `parse` already rejects unsupported component classes; what remains is
    canonical DNA and frozen ZN/CA ions in protein context, which are scored in
    place (`score`/`gradients`) but never mutated by pack/minimize/relax/edit.
    """
    hetero = [entry for entry in entries if entry["component_kind"] != "protein"]
    if not hetero:
        return
    if operation in EDIT_OPERATIONS:
        kinds = sorted({entry["component_kind"] for entry in hetero})
        detail = ("DNA packer/editing semantics are unverified (repack is a heavy-atom no-op and edit "
                  "cannot build amino-acid rotamers on DNA)") if "nucleic acid" in kinds else (
                  "frozen metal ions would be exposed to Cartesian side-chain/minimization moves or "
                  "unverified rotamer contexts")
        raise Rejected(f"Operation {operation} is not supported on structures with {', '.join(kinds)} "
                       f"components ({detail}); use tmol.score or tmol.gradients with hetero components "
                       "and run mutating operations on protein-only structures.")


def _validate_selectors(text, fmt, operation, request):
    _, entries = parse(text, fmt)
    _check_operation_support(entries, operation)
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
    try:
        pose = tmol.pose_stack_from_file(io.StringIO(text), fmt, device=device,
                                         optimize_hydrogens=True, packer_seed=seed)
    except Exception as exc:
        # Pose construction failures (unrecognized blocks, terminus ambiguity,
        # broken chemistry) are caller-input refusals, never worker-fatal faults.
        raise Rejected(f"Could not build a TMol pose from the input {fmt} structure: "
                       f"{type(exc).__name__}: {exc}") from None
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


def _is_virtual_name(name):
    return bool(re.fullmatch(r"V\d+", name))


def _is_hydrogen_name(name):
    return name.lstrip("0123456789").upper().startswith("H")


def _without_virtual(block):
    pairs = [(name, xyz) for name, xyz in zip(block["names"], block["coords"], strict=True)
             if not _is_virtual_name(name)]
    return dict(names=[name for name, _ in pairs], coords=[xyz for _, xyz in pairs])


def _verify_pose_atoms(entries, pose_atoms):
    """Every input heavy atom must survive under its own name in its pose block.

    Catches silent side-chain/atom loss (e.g. Se dropped or ring atoms dropped)
    even when block count and (chain, resi, resn) happen to line up. Ions must
    also carry exactly their single non-virtual heavy atom and no extra heavy
    surrogate. TMol may add terminal OXT hydrogens etc., which are allowed.
    """
    if len(entries) != len(pose_atoms):
        return (f"Residue count changed in the engine pose ({len(pose_atoms)} pose blocks, "
                f"{len(entries)} input instances)")
    for position, (entry, block) in enumerate(zip(entries, pose_atoms, strict=True)):
        pose_heavy = [name for name in block["names"]
                      if not _is_virtual_name(name) and not _is_hydrogen_name(name)]
        input_heavy = []
        for name in entry["atoms"]:
            element = (entry.get("elements") or {}).get(name, "").upper()
            is_h = element in ("H", "D") if element else _is_hydrogen_name(name)
            if not is_h:
                input_heavy.append(name)
        missing = sorted(set(input_heavy) - set(pose_heavy))
        name = f"{entry['chain']}:{entry['resi']}"
        if missing:
            return (f"Residue {name} {entry['resn']} lost or renamed heavy atoms in the engine pose "
                    f"(missing {missing[:8]})")
        if entry["component_kind"] == "ion" and len(pose_heavy) != len(input_heavy):
            return f"Ion {name} {entry['resn']} pose block carries unexpected heavy atoms {pose_heavy}"
    return None


def _hetero_metadata(entries, scored):
    kinds = sorted({entry["component_kind"] for entry in entries})
    resn_counts = {}
    for entry in entries:
        resn_counts[entry["resn"]] = resn_counts.get(entry["resn"], 0) + 1
    terms = {row["name"]: row["value"] for row in scored["terms"]}
    nonzero = sorted(name for name, value in terms.items() if abs(value) > 1e-6)
    coverage = dict(
        component_kinds=kinds,
        instance_counts=resn_counts,
        nonzero_terms=nonzero,
        na_torsion=terms.get("na_torsion", 0.0),
        na_torsion_well=terms.get("na_torsion_well", 0.0),
        metal_coordination=terms.get("metal_coordination", 0.0),
        solvent_included=False,
        note=("beta2016 potential energy in REU over the verified mapped pose components; "
              "solvent waters are excluded and the score does not estimate complex association "
              "thermodynamics."),
    )
    scope = "heterogeneous-mapped-pose-potential-energy"
    return dict(score_scope=scope, energy_coverage=coverage, score_caveat=HETEROGENEOUS_SCORE_CAVEAT)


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


def _score(pose, refs, entries=None):
    import torch
    import tmol

    # Guard before indexing: refs must describe exactly these blocks in order
    # (never a subset, superset, swapped list or MSE->MET surrogate identity).
    if len(refs) != pose.max_n_blocks:
        raise Rejected(f"Score reference count mismatch: {len(refs)} references for "
                       f"{pose.max_n_blocks} pose blocks (score refused)")
    verified, identity_reason = _verify_identity(refs, _blocks(pose))
    if not verified:
        raise Rejected(f"The engine built a different structure: {identity_reason} (score refused)")
    if entries is not None:
        atom_reason = _verify_pose_atoms(entries, _pose_atoms(pose))
        if atom_reason:
            raise Rejected(atom_reason)

    function = tmol.beta2016_score_function(device=pose.device)
    with torch.no_grad():
        terms = function.render_whole_pose_scoring_module(pose)(pose.coords, sum_terms=False)[:, 0].double()
        matrix = function.render_block_pair_scoring_module(pose)(pose.coords)[0].double()
        if tuple(matrix.shape) != (len(refs), len(refs)):
            raise Rejected(f"Inconsistent score decomposition: pair matrix shape {tuple(matrix.shape)} "
                           f"for {len(refs)} references")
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

    if len(refs) != pose.max_n_blocks:
        raise Rejected(f"Gradient reference count mismatch: {len(refs)} references for "
                       f"{pose.max_n_blocks} pose blocks")
    verified, identity_reason = _verify_identity(refs, _blocks(pose))
    if not verified:
        raise Rejected(f"The engine built a different structure: {identity_reason} (gradients refused)")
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
    clean_final = [_without_virtual(block) for block in final]
    clean_prepared = [_without_virtual(block) for block in prepared] if prepared is not None else None
    for position, (entry, block) in enumerate(zip(entries, clean_final, strict=True)):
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
        if clean_prepared is not None and position not in movable:
            before = clean_prepared[position]
            if before["names"] != names:
                return f"Residue {name} changed its atoms, but the operation did not touch it"
            for atom, xyz in zip(before["names"], before["coords"], strict=True):
                if max(abs(a - b) for a, b in zip(atoms[atom], xyz)) > WRITEBACK_TOLERANCE:
                    return f"Residue {name} atom {atom} moved, but the operation did not touch it"
    return None


def _export_artifact(pose, output_format):
    import tmol

    if output_format not in FORMATS:
        raise Rejected(f"Unsupported output format: {output_format}")
    try:
        artifact = tmol.file_from_pose_stack(pose, file_format=output_format)
    except Exception as exc:
        hint = ("; use output_format='cif' (mmCIF) for multi-character chain IDs or large serials"
                if output_format == "pdb" else "")
        raise Rejected(f"Could not export the engine pose as {output_format}{hint} "
                       f"({type(exc).__name__}: {exc})") from None
    if not isinstance(artifact, str) or not artifact.strip():
        raise Rejected(f"The engine produced an empty {output_format} artifact")
    return artifact


def _cif_cell(value):
    if value is None or value == "" or value in (".", "?"):
        return value if value in (".", "?") else "?"
    if (" " in value or "\t" in value or value[0] in "'\""
            or value.lower().startswith(("_", "loop_", "data_", "save_"))):
        if "'" not in value:
            return f"'{value}'"
        return f'"{value}"'
    return value


def _find_cif_loop(lines, prefix):
    """Locate `(start, stop, raw_tags)` of a looped category in raw CIF lines."""
    index = 0
    while index < len(lines):
        if lines[index].strip() != "loop_":
            index += 1
            continue
        cursor = index + 1
        tags = []
        while cursor < len(lines) and lines[cursor].strip().startswith("_"):
            tags.append(lines[cursor].strip())
            cursor += 1
        if not tags:
            index += 1
            continue
        if tags[0].lower().startswith(prefix):
            while cursor < len(lines):
                stripped = lines[cursor].strip()
                if (not stripped or stripped.startswith(("#", "_", ";"))
                        or stripped.lower().split()[0] in ("loop_", "stop_", "global_")
                        or stripped.lower().startswith(("data_", "save_"))):
                    break
                cursor += 1
            return index, cursor, tags
        index = cursor
    return None, None, None


def _struct_conn_dicts(text):
    out = []
    for tags, values in _cif_loops(text):
        if not tags[0].startswith("_struct_conn."):
            continue
        if any(kind == "text" for kind, _ in values):
            continue
        width = len(tags)
        for start in range(0, len(values), width):
            chunk = values[start:start + width]
            if len(chunk) != width:
                continue
            out.append({tag.split(".", 1)[1]: val for tag, (_, val) in zip(tags, chunk, strict=True)})
    return out


def _metalc_signatures(cif_text):
    """Order-independent metal coordination endpoint pairs from `_struct_conn`."""
    out = set()
    for row in _struct_conn_dicts(cif_text):
        if row.get("conn_type_id") != "metalc":
            continue
        ends = []
        for side in ("1", "2"):
            chain = row.get(f"ptnr{side}_auth_asym_id") or row.get(f"ptnr{side}_label_asym_id")
            seq = row.get(f"ptnr{side}_auth_seq_id") or row.get(f"ptnr{side}_label_seq_id")
            atom = row.get(f"ptnr{side}_label_atom_id") or row.get(f"ptnr{side}_auth_atom_id")
            comp = row.get(f"ptnr{side}_auth_comp_id") or row.get(f"ptnr{side}_label_comp_id")
            ins = row.get(f"pdbx_ptnr{side}_pdb_ins_code") or "?"
            ends.append((chain, seq, ins, atom, comp))
        out.add(frozenset(ends))
    return out


def _merge_struct_conn(source_text, exported_text):
    """Carry source `_struct_conn` bonds whose partner atoms survive into a mmCIF.

    TMol's CIF writer drops some coordination records (measured on Zn). Rows
    carried from the source have their label columns rewritten from the
    exported `_atom_site` (which regenerates label numbering) and are merged
    with exported rows without duplicating identical coordination pairs.
    """
    try:
        source_rows = _struct_conn_dicts(source_text)
    except Rejected:
        return exported_text
    if not source_rows:
        return exported_text

    tags, rows = _cif_atom_site(exported_text)
    col = {tag.split(".", 1)[1]: position for position, tag in enumerate(tags)}

    def cell(row, name):
        position = col.get(name)
        return row[position] if position is not None else "?"

    by_atom = {}
    for row in rows:
        rec = {name: cell(row, name) for name in (
            "label_asym_id", "label_seq_id", "label_comp_id", "label_atom_id",
            "auth_asym_id", "auth_seq_id", "auth_comp_id")}
        for atom in {rec["label_atom_id"], cell(row, "auth_atom_id")}:
            key = (rec["auth_asym_id"], rec["auth_seq_id"], atom)
            by_atom.setdefault(key, rec)

    def find_partner(source_row, side):
        ac = source_row.get(f"ptnr{side}_auth_asym_id")
        aseq = source_row.get(f"ptnr{side}_auth_seq_id")
        for atom in (source_row.get(f"ptnr{side}_label_atom_id"),
                     source_row.get(f"ptnr{side}_auth_atom_id")):
            if ac and ac not in MISSING and aseq and aseq not in MISSING and atom and atom not in MISSING:
                found = by_atom.get((ac, aseq, atom))
                if found is not None:
                    return found
        return None

    lines = exported_text.splitlines()
    start, stop, out_raw_tags = _find_cif_loop(lines, "_struct_conn.")
    source_raw_tags = _find_cif_loop(source_text.splitlines(), "_struct_conn.")[2] or [
        f"_struct_conn.{name}" for name in (
            "id", "conn_type_id", "pdbx_leaving_atom_flag", "pdbx_pdb_id",
            "ptnr1_label_asym_id", "ptnr1_label_comp_id", "ptnr1_label_seq_id", "ptnr1_label_atom_id",
            "pdbx_ptnr1_label_alt_id", "pdbx_ptnr1_pdb_ins_code", "pdbx_ptnr1_standard_comp_id",
            "ptnr1_symmetry", "ptnr2_label_asym_id", "ptnr2_label_comp_id", "ptnr2_label_seq_id",
            "ptnr2_label_atom_id", "pdbx_ptnr2_label_alt_id", "pdbx_ptnr2_pdb_ins_code",
            "pdbx_ptnr1_auth_asym_id", "pdbx_ptnr1_auth_comp_id", "pdbx_ptnr1_auth_seq_id",
            "pdbx_ptnr2_auth_asym_id", "pdbx_ptnr2_auth_comp_id", "pdbx_ptnr2_auth_seq_id",
        )]
    if out_raw_tags is None:
        out_raw_tags = source_raw_tags
    # Prefer the wider tag set so metadata like pdbx_dist_value is not lost.
    raw_tags = list(out_raw_tags)
    seen_lower = {t.lower() for t in raw_tags}
    for tag in source_raw_tags:
        if tag.lower() not in seen_lower:
            raw_tags.append(tag)
            seen_lower.add(tag.lower())
    suffixes = [tag.split(".", 1)[1].lower() for tag in raw_tags]

    existing = _struct_conn_dicts(exported_text)

    def signature(rec, source_row, side):
        if rec is not None:
            return (rec["auth_asym_id"], rec["auth_seq_id"], rec["label_atom_id"])
        return (source_row.get(f"ptnr{side}_auth_asym_id"),
                source_row.get(f"ptnr{side}_auth_seq_id"),
                source_row.get(f"ptnr{side}_label_atom_id"))

    merged = []
    dedupe = set()

    def add_candidate(source_row):
        rec1, rec2 = find_partner(source_row, "1"), find_partner(source_row, "2")
        if rec1 is None or rec2 is None:
            return
        key = (source_row.get("conn_type_id"),
               tuple(sorted((signature(rec1, source_row, "1"), signature(rec2, source_row, "2")))))
        if key in dedupe:
            return
        dedupe.add(key)
        out = {suffix: source_row.get(suffix, "?") for suffix in suffixes}
        for side, rec in (("1", rec1), ("2", rec2)):
            out[f"ptnr{side}_label_asym_id"] = rec["label_asym_id"]
            out[f"ptnr{side}_label_seq_id"] = rec["label_seq_id"]
            out[f"ptnr{side}_label_comp_id"] = rec["label_comp_id"]
            out[f"ptnr{side}_label_atom_id"] = rec["label_atom_id"]
            out[f"ptnr{side}_auth_asym_id"] = rec["auth_asym_id"]
            out[f"ptnr{side}_auth_seq_id"] = rec["auth_seq_id"]
            out[f"ptnr{side}_auth_comp_id"] = rec["auth_comp_id"]
        merged.append(out)

    for row in source_rows:
        add_candidate(row)
    # Retain any additional exported rows whose partners also resolve.
    for row in existing:
        add_candidate(row)
    if not merged:
        raise Rejected("None of the source _struct_conn partner atoms survived in the exported mmCIF")

    loop_lines = ["loop_"] + raw_tags
    for number, row in enumerate(merged, start=1):
        row = dict(row, id=str(number))
        loop_lines.append(" ".join(_cif_cell(row.get(suffix, "?")) for suffix in suffixes))
    loop_lines.append("#")
    if start is None:
        new_lines = lines + ["#"] + loop_lines
    else:
        new_lines = lines[:start] + loop_lines + lines[stop:]
    result = "\n".join(new_lines) + "\n"
    _cif_atom_site(result)
    return result


def _writeback(text, fmt, refs, design, authority, prepared=None, final=None, movable=None,
               source_text=None, source_fmt=None):
    """Judge whether the artifact may replace the caller's structure.

    Residue count, identifiers and names are necessary but not sufficient: an
    artifact with the right residues can still carry the wrong atoms. When the
    caller passes the poses it computed from, every atom of the artifact is
    checked against them as well. Virtual pose atoms (`V1..Vn`) never appear in
    exported files and are filtered out of pose-side comparisons.
    """
    if authority == "label" and fmt == "pdb":
        return dict(safe=False, reason="PDB cannot carry label numbering",
                    identity=authority, notes=[], residues=[])
    if fmt == "pdb" and any(len(ref["chain"]) > 1 for ref in refs):
        return dict(safe=False, reason="PDB format cannot carry multi-character chain IDs; "
                                       "use mmCIF (output_format='cif')",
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
    if fmt == "cif" and source_text and (source_fmt or ("cif" if source_text.lstrip().startswith("data_") else "pdb")) == "cif":
        expected_metalc = _metalc_signatures(source_text)
        if expected_metalc and not expected_metalc <= _metalc_signatures(text):
            return dict(safe=False, reason="Metal coordination (_struct_conn metalc) records "
                                           "were lost or altered in the artifact",
                        identity=authority, notes=[], residues=out)
    notes = []
    if authority == "auth" and any(ref["label_seq"] is not None for ref in refs):
        notes.append("Label numbering in the artifact is regenerated by the engine; "
                     "author numbering is preserved.")
    if fmt == "pdb" and any(ref["resn"] not in STANDARD for ref in refs):
        notes.append("Heterogeneous PDB export: use mmCIF (output_format='cif') to retain typed "
                     "_struct_conn metal coordination records.")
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
    _check_operation_support(entries, operation)
    parse_ms = round((monotonic() - started) * 1000, 2)
    refs = [_identity(entry) for entry in entries]
    authority = _authority(entries)
    index = _index(refs)
    hetero = any(entry["component_kind"] != "protein" for entry in entries)
    pose = _build_pose(text, fmt, seed)
    # Residue identity is what every per-residue number and every write-back is
    # addressed by, so a pose that does not match the file is refused before
    # any work: mapping a score onto a reordered residue would be wrong and
    # would look right.
    verified, reason = _verify_identity(refs, _blocks(pose))
    if not verified:
        raise Rejected(f"The engine built a different structure: {reason}")
    atom_reason = _verify_pose_atoms(entries, _pose_atoms(pose))
    if atom_reason:
        raise Rejected(atom_reason)

    score_coords_before = pose.coords.clone() if hetero else None
    score_prepared = _pose_atoms(pose) if hetero else None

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

    # Pose heavy-atom input comparison applies to frozen hetero components only:
    # edit operations legitimately replace amino-acid side-chain atoms by design.
    scored = _score(pose, result_refs, entries=entries if hetero else None)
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
        artifact = _export_artifact(pose, output_format)
        result["writeback"] = _writeback(artifact, output_format, refs, design, authority,
                                        prepared=prepared, final=final, movable=set(blocks),
                                        source_text=text, source_fmt=fmt)
        result["artifacts"] = [dict(name=f"final.{output_format}", text=artifact)]
    elif hetero:
        # Frozen hetero components: prove scoring/gradient evaluation left the
        # pose untouched, export with _struct_conn preservation, and verify the
        # exported artifact against pose and source identities.
        if not torch.equal(pose.coords, score_coords_before):
            raise Rejected("Engine pose coordinates changed during hetero scoring")
        final = _pose_atoms(pose)
        artifact = _export_artifact(pose, output_format)
        if output_format == "cif":
            artifact = _merge_struct_conn(text, artifact)
        result.update(_hetero_metadata(entries, scored))
        result["writeback"] = _writeback(artifact, output_format, refs, {}, authority,
                                        prepared=score_prepared, final=final, movable=set(),
                                        source_text=text, source_fmt=fmt)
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
