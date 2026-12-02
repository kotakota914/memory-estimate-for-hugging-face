"""棒グラフのアイコン(PNG)を作り直すスクリプト。

使い方:  python3 tools/make_icons.py
外部ライブラリは使わず、Python に最初から入っている機能だけで PNG を書き出す。

絵の意味: 4本の棒は fp32 / fp16 / 8-bit / 4-bit の必要メモリ。精度を落とすほど低くなる。
右の2本(緑)は「自分のメモリに収まる」ものを表している。
"""
import math
import struct
import zlib
from pathlib import Path

BACKGROUND = (49, 46, 129)  # 藍色
TOO_BIG = (255, 255, 255)  # 白
FITS = (110, 231, 183)  # 明るい緑
SUPERSAMPLE = 4  # 1ピクセルを 4x4 に分けて計算し、ふちをなめらかにする

# (画像の一辺, 周囲の透明な余白)。
# Chrome ウェブストアの規定で、128px のアイコンは絵の部分を 96px にして
# 周囲に 16px ずつ透明な余白を取る。小さいサイズは余白なしで全面に描く。
SIZES = [(16, 0), (48, 0), (128, 16)]

# 棒の位置。(左端, 上端, 色)。幅と下端は共通。値はすべて、絵の一辺を 1 としたときの割合。
# 16px に縮めたときに棒と隙間がピクセルの境目にそろうよう、1/16 の倍数にしている。
BAR_WIDTH = 2 / 16
BAR_BOTTOM = 13 / 16
BARS = [
    (3 / 16, 3 / 16, TOO_BIG),
    (6 / 16, 6 / 16, TOO_BIG),
    (9 / 16, 9 / 16, FITS),
    (12 / 16, 11 / 16, FITS),
]


def color_at(x, y):
    """絵の中の位置 (x, y)(どちらも 0〜1)の色を (赤, 緑, 青, 不透明度) で返す。"""
    if not (0 <= x <= 1 and 0 <= y <= 1):
        return (0, 0, 0, 0)
    corner = 0.22  # 角の丸み
    cx, cy = min(max(x, corner), 1 - corner), min(max(y, corner), 1 - corner)
    if math.hypot(x - cx, y - cy) > corner:
        return (0, 0, 0, 0)  # 角の外側は透明
    for left, top, color in BARS:
        if left <= x <= left + BAR_WIDTH and top <= y <= BAR_BOTTOM:
            return (*color, 255)
    return (*BACKGROUND, 255)


def render(size, padding=0):
    """size x size ピクセル分の色データを作る。"""
    art = size - 2 * padding  # 絵の部分の一辺
    rows = []
    for py in range(size):
        row = bytearray([0])  # PNG では各行の先頭に「フィルタ種別」を置く(0 = なし)
        for px in range(size):
            total = [0, 0, 0, 0]
            for sy in range(SUPERSAMPLE):
                for sx in range(SUPERSAMPLE):
                    x = (px + (sx + 0.5) / SUPERSAMPLE - padding) / art
                    y = (py + (sy + 0.5) / SUPERSAMPLE - padding) / art
                    r, g, b, a = color_at(x, y)
                    total[0] += r * a
                    total[1] += g * a
                    total[2] += b * a
                    total[3] += a
            alpha = total[3] // (SUPERSAMPLE * SUPERSAMPLE)
            rgb = [total[i] // total[3] if total[3] else 0 for i in range(3)]
            row += bytes([*rgb, alpha])
        rows.append(bytes(row))
    return b"".join(rows)


def chunk(kind, data):
    """PNG ファイルを構成する1区画(長さ + 種類 + 中身 + 検査用の値)。"""
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))


def write_png(path, size, padding=0):
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(render(size, padding), 9))
    png += chunk(b"IEND", b"")
    Path(path).write_bytes(png)


if __name__ == "__main__":
    icons = Path(__file__).resolve().parent.parent / "icons"
    for size, padding in SIZES:
        write_png(icons / f"icon{size}.png", size, padding)
        print(f"icons/icon{size}.png を書き出しました")
