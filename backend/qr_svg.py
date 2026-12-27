"""
Générateur de QR Code ISO/IEC 18004 en SVG 100 % bibliothèque standard Python.

- Mode Byte (UTF-8), niveaux de correction d'erreur L (7 %) et M (15 %).
- Versions 1 à 6 (couvre jusqu'à 134 octets en niveau L et 106 octets en niveau M).
- Masquage optimal (évaluation des 8 masques selon les 4 règles de pénalité ISO).
- Rendu SVG vectoriel net (`shape-rendering="crispEdges"`) avec quiet zone de 4 modules.
- Zéro dépendance externe, zéro appel réseau.
"""

from __future__ import annotations

from typing import List, Optional, Tuple

# GF(256) avec polynôme primitif 0x11D (x^8 + x^4 + x^3 + x^2 + 1)
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256


def _init_gf_tables() -> None:
    x = 1
    for i in range(255):
        _GF_EXP[i] = x
        _GF_LOG[x] = i
        x <<= 1
        if x & 0x100:
            x ^= 0x11D
    for i in range(255, 512):
        _GF_EXP[i] = _GF_EXP[i - 255]


_init_gf_tables()


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator_poly(degree: int) -> List[int]:
    poly = [1]
    for i in range(degree):
        root = _GF_EXP[i]
        nxt = [0] * (len(poly) + 1)
        for j, coef in enumerate(poly):
            nxt[j] ^= coef
            nxt[j + 1] ^= _gf_mul(coef, root)
        poly = nxt
    return poly


def _rs_remainder(data: List[int], ec_count: int) -> List[int]:
    gen = _rs_generator_poly(ec_count)
    rem = [0] * ec_count
    for byte in data:
        factor = byte ^ rem[0]
        rem = rem[1:] + [0]
        if factor != 0:
            for i in range(ec_count):
                rem[i] ^= _gf_mul(gen[i + 1], factor)
    return rem


# (total_data_cw, ec_per_block, blocks_g1, data_cw_g1, blocks_g2, data_cw_g2)
_RS_TABLE = {
    "L": {
        1: (19, 7, 1, 19, 0, 0),
        2: (34, 10, 1, 34, 0, 0),
        3: (55, 15, 1, 55, 0, 0),
        4: (80, 20, 1, 80, 0, 0),
        5: (108, 26, 1, 108, 0, 0),
        6: (136, 18, 2, 68, 0, 0),
    },
    "M": {
        1: (16, 10, 1, 16, 0, 0),
        2: (28, 16, 1, 28, 0, 0),
        3: (44, 26, 1, 44, 0, 0),
        4: (64, 18, 2, 32, 0, 0),
        5: (86, 24, 2, 43, 0, 0),
        6: (108, 16, 4, 27, 0, 0),
    },
}

_ALIGNMENT_COORDS = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
}

# Indicateur EC 2 bits ISO/IEC 18004 (L=01, M=00)
_EC_FORMAT_BITS = {"L": 0b01, "M": 0b00}


def _choose_version(payload_len: int, ec_level: str) -> Tuple[int, str]:
    lvl = ec_level.upper()
    if lvl not in _RS_TABLE:
        raise ValueError(f"Niveau de correction QR non supporté : {ec_level} (attendu 'L' ou 'M')")

    # En mode Byte v1..v6 : 4 bits mode + 8 bits longueur = 12 bits = 2 octets d'overhead max
    needed_cw = payload_len + 2
    for ver in range(1, 7):
        if _RS_TABLE[lvl][ver][0] >= needed_cw:
            return ver, lvl

    # Repli automatique vers niveau L si la chaîne dépasse M v6 mais tient en L v6
    if lvl == "M":
        for ver in range(1, 7):
            if _RS_TABLE["L"][ver][0] >= needed_cw:
                return ver, "L"

    raise ValueError(
        f"Données trop longues pour QR v1..v6 ({payload_len} octets, max 134 en niveau L)."
    )


def _encode_codewords(payload: bytes, version: int, ec_level: str) -> List[int]:
    total_data_cw, ec_per_blk, blk_g1, cw_g1, blk_g2, cw_g2 = _RS_TABLE[ec_level][version]

    bits: List[int] = []

    def append_bits(val: int, count: int) -> None:
        for shift in range(count - 1, -1, -1):
            bits.append((val >> shift) & 1)

    # Mode Byte (0100) + longueur sur 8 bits (v1..v9)
    append_bits(0b0100, 4)
    append_bits(len(payload), 8)
    for b in payload:
        append_bits(b, 8)

    max_bits = total_data_cw * 8
    term_len = min(4, max_bits - len(bits))
    append_bits(0, term_len)
    while len(bits) % 8 != 0:
        bits.append(0)

    data_cw: List[int] = []
    for i in range(0, len(bits), 8):
        byte_val = 0
        for b in bits[i : i + 8]:
            byte_val = (byte_val << 1) | b
        data_cw.append(byte_val)

    pad_bytes = (0xEC, 0x11)
    pad_idx = 0
    while len(data_cw) < total_data_cw:
        data_cw.append(pad_bytes[pad_idx % 2])
        pad_idx += 1

    # Découpage en blocs RS et calcul EC
    data_blocks: List[List[int]] = []
    ec_blocks: List[List[int]] = []
    offset = 0
    for _ in range(blk_g1):
        blk = data_cw[offset : offset + cw_g1]
        offset += cw_g1
        data_blocks.append(blk)
        ec_blocks.append(_rs_remainder(blk, ec_per_blk))
    for _ in range(blk_g2):
        blk = data_cw[offset : offset + cw_g2]
        offset += cw_g2
        data_blocks.append(blk)
        ec_blocks.append(_rs_remainder(blk, ec_per_blk))

    # Entrelacement ISO : codewords de données puis codewords EC
    interleaved: List[int] = []
    max_data_len = max(len(b) for b in data_blocks)
    for i in range(max_data_len):
        for blk in data_blocks:
            if i < len(blk):
                interleaved.append(blk[i])
    for i in range(ec_per_blk):
        for ec in ec_blocks:
            interleaved.append(ec[i])

    return interleaved


def _format_bits_15(ec_level: str, mask_id: int) -> int:
    data = (_EC_FORMAT_BITS[ec_level] << 3) | (mask_id & 0x07)
    rem = data << 10
    for shift in range(4, -1, -1):
        if rem & (1 << (shift + 10)):
            rem ^= 0x537 << shift
    return ((data << 10) | rem) ^ 0x5412


def _create_base_matrix(version: int) -> Tuple[List[List[Optional[bool]]], List[List[bool]]]:
    size = 17 + 4 * version
    grid: List[List[Optional[bool]]] = [[None] * size for _ in range(size)]
    is_func: List[List[bool]] = [[False] * size for _ in range(size)]

    def set_func(r: int, c: int, val: bool) -> None:
        if 0 <= r < size and 0 <= c < size:
            grid[r][c] = val
            is_func[r][c] = True

    # 3 motifs finder 7x7 + séparateurs blancs
    for top, left in ((0, 0), (0, size - 7), (size - 7, 0)):
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = top + dr, left + dc
                if not (0 <= r < size and 0 <= c < size):
                    continue
                if 0 <= dr <= 6 and 0 <= dc <= 6:
                    dark = (
                        dr in (0, 6)
                        or dc in (0, 6)
                        or (2 <= dr <= 4 and 2 <= dc <= 4)
                    )
                    set_func(r, c, dark)
                else:
                    set_func(r, c, False)

    # Motifs de synchronisation (timing patterns)
    for i in range(8, size - 8):
        dark = (i % 2) == 0
        if not is_func[6][i]:
            set_func(6, i, dark)
        if not is_func[i][6]:
            set_func(i, 6, dark)

    # Motifs d'alignement 5x5 (v2..v6)
    coords = _ALIGNMENT_COORDS[version]
    for r_center in coords:
        for c_center in coords:
            if is_func[r_center][c_center]:
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    dark = max(abs(dr), abs(dc)) != 1
                    set_func(r_center + dr, c_center + dc, dark)

    # Module noir fixe ISO
    set_func(4 * version + 9, 8, True)

    # Réserver les zones d'information de format (15 bits x 2)
    for i in range(9):
        if not is_func[8][i]:
            set_func(8, i, False)
        if not is_func[i][8]:
            set_func(i, 8, False)
    for i in range(8):
        if not is_func[8][size - 1 - i]:
            set_func(8, size - 1 - i, False)
        if not is_func[size - 1 - i][8]:
            set_func(size - 1 - i, 8, False)

    return grid, is_func


def _place_codewords(
    grid: List[List[Optional[bool]]],
    is_func: List[List[bool]],
    codewords: List[int],
) -> None:
    size = len(grid)
    bit_stream: List[bool] = []
    for cw in codewords:
        for shift in range(7, -1, -1):
            bit_stream.append(bool((cw >> shift) & 1))

    bit_idx = 0
    col = size - 1
    upward = True
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for dc in (0, -1):
                c = col + dc
                if not is_func[r][c]:
                    grid[r][c] = bit_stream[bit_idx] if bit_idx < len(bit_stream) else False
                    bit_idx += 1
        upward = not upward
        col -= 2


def _mask_condition(mask_id: int, r: int, c: int) -> bool:
    if mask_id == 0:
        return (r + c) % 2 == 0
    if mask_id == 1:
        return r % 2 == 0
    if mask_id == 2:
        return c % 3 == 0
    if mask_id == 3:
        return (r + c) % 3 == 0
    if mask_id == 4:
        return ((r // 2) + (c // 3)) % 2 == 0
    if mask_id == 5:
        return ((r * c) % 2) + ((r * c) % 3) == 0
    if mask_id == 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0
    return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0


def _apply_format_bits(mat: List[List[bool]], ec_level: str, mask_id: int) -> None:
    size = len(mat)
    fmt = _format_bits_15(ec_level, mask_id)

    def bit(idx: int) -> bool:
        return bool((fmt >> idx) & 1)

    # Copie 1 : autour du finder haut-gauche
    coords_tl = [
        (8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 7), (8, 8),
        (7, 8), (5, 8), (4, 8), (3, 8), (2, 8), (1, 8), (0, 8),
    ]
    for i, (r, c) in enumerate(coords_tl):
        mat[r][c] = bit(14 - i)

    # Copie 2 : bas-gauche (bits 14..8) et haut-droite (bits 7..0)
    for i in range(7):
        mat[size - 1 - i][8] = bit(14 - i)
    for i in range(8):
        mat[8][size - 8 + i] = bit(7 - i)


def _penalty_score(mat: List[List[bool]]) -> int:
    size = len(mat)
    score = 0

    # Règle 1 : séries de >= 5 modules identiques (lignes & colonnes)
    for r in range(size):
        run_color = mat[r][0]
        run_len = 1
        for c in range(1, size):
            if mat[r][c] == run_color:
                run_len += 1
            else:
                if run_len >= 5:
                    score += 3 + (run_len - 5)
                run_color = mat[r][c]
                run_len = 1
        if run_len >= 5:
            score += 3 + (run_len - 5)

    for c in range(size):
        run_color = mat[0][c]
        run_len = 1
        for r in range(1, size):
            if mat[r][c] == run_color:
                run_len += 1
            else:
                if run_len >= 5:
                    score += 3 + (run_len - 5)
                run_color = mat[r][c]
                run_len = 1
        if run_len >= 5:
            score += 3 + (run_len - 5)

    # Règle 2 : blocs 2x2 de même couleur
    for r in range(size - 1):
        for c in range(size - 1):
            v = mat[r][c]
            if mat[r][c + 1] == v and mat[r + 1][c] == v and mat[r + 1][c + 1] == v:
                score += 3

    # Règle 3 : motif finder-like 1:1:3:1:1 entouré de 4 blancs
    pat1 = (True, False, True, True, True, False, True, False, False, False, False)
    pat2 = (False, False, False, False, True, False, True, True, True, False, True)
    for r in range(size):
        row = mat[r]
        for c in range(size - 10):
            sl = tuple(row[c : c + 11])
            if sl == pat1 or sl == pat2:
                score += 40
    for c in range(size):
        for r in range(size - 10):
            sl = tuple(mat[r + k][c] for k in range(11))
            if sl == pat1 or sl == pat2:
                score += 40

    # Règle 4 : équilibre modules sombres / clairs
    dark_count = sum(1 for row in mat for cell in row if cell)
    ratio = (dark_count * 100) / (size * size)
    score += int(abs(ratio - 50) // 5) * 10

    return score


def generate_qr_matrix(data: str, ec_level: str = "M") -> List[List[bool]]:
    """Génère la matrice booléenne (True = noir) d'un QR Code ISO/IEC 18004."""
    payload = str(data or "").encode("utf-8")
    version, eff_ec = _choose_version(len(payload), ec_level)
    codewords = _encode_codewords(payload, version, eff_ec)
    base_grid, is_func = _create_base_matrix(version)
    _place_codewords(base_grid, is_func, codewords)

    size = len(base_grid)
    best_mat: Optional[List[List[bool]]] = None
    best_score = 10**9

    for mask_id in range(8):
        cand: List[List[bool]] = []
        for r in range(size):
            row: List[bool] = []
            for c in range(size):
                val = bool(base_grid[r][c])
                if not is_func[r][c] and _mask_condition(mask_id, r, c):
                    val = not val
                row.append(val)
            cand.append(row)
        _apply_format_bits(cand, eff_ec, mask_id)
        sc = _penalty_score(cand)
        if sc < best_score:
            best_score = sc
            best_mat = cand

    assert best_mat is not None
    return best_mat


def generate_qr_svg(
    data: str,
    ec_level: str = "M",
    size_px: int = 200,
    quiet_zone: int = 4,
    dark_color: str = "#111827",
    light_color: str = "#ffffff",
) -> str:
    """
    Génère un QR Code SVG haute netteté (`shape-rendering="crispEdges"`)
    avec quiet zone réglementaire de 4 modules (100 % hors-ligne).
    """
    mat = generate_qr_matrix(data, ec_level=ec_level)
    n = len(mat)
    qz = max(4, int(quiet_zone))
    total = n + 2 * qz
    px = max(64, int(size_px))

    path_cmds: List[str] = []
    for r, row in enumerate(mat):
        y = r + qz
        c = 0
        while c < n:
            if row[c]:
                start = c
                while c < n and row[c]:
                    c += 1
                width = c - start
                path_cmds.append(f"M{start + qz} {y}h{width}v1h-{width}z")
            else:
                c += 1

    path_d = "".join(path_cmds)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" '
        f'width="{px}" height="{px}" shape-rendering="crispEdges" role="img" aria-label="SoundStash LAN QR Code">'
        f'<rect width="100%" height="100%" fill="{light_color}"/>'
        f'<path fill="{dark_color}" d="{path_d}"/>'
        f"</svg>"
    )
