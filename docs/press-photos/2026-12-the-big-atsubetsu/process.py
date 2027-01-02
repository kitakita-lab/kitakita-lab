"""ザ・ビッグ厚別店（2026年9月）の広報用写真 D-2 案・B 案を、元画像から再現する（記録用。README.md の「加工」）。

    python3 -I process.py <元画像 IMG_1196.jpeg> <出力ディレクトリ>

- 生成 AI・生成塗りつぶし・生成拡張は使わない。人物・物・背景の追加や削除もしない。
- 処理は「プライバシー処理（参加者の横顔の頬・眼鏡の範囲だけ 7px のモザイク）→ 切り抜き → 明るさ・色の補正」の順。
- D-2 は全体の補正に加えて部分補正（作家の顔・上半身・手元、花材、テーブル上を柔らかいマスクで持ち上げる・
  白の上限を L* 97 に収める・花材の色を少し戻す）を行う。数値はこの写真に合わせたもので、ほかの写真に流用しない。
- 引き伸ばしはしない（切り抜いた範囲の画素数のまま書き出す）。EXIF などのメタデータは付けない。
- 必要: Pillow・NumPy
"""
import sys
import numpy as np
from PIL import Image, ImageFilter

# 元画像（2576×1932）の座標
MOSAIC = (1580, 1016, 1626, 1066)  # 参加者（キャップ）の横顔の頬・眼鏡の範囲。公式サイトの既存処理（PR #44〜#47）と同じ控えめな処理
BLOCK = 7
VARIANTS = {
    # 名前: (切り抜き範囲 x0, y0, x1, y1, 補正)
    # D-2（2026-12-19 採用）: 3:2・880×587。全体の補正 ＋ 部分補正
    'D-2_press': ((950, 850, 1830, 1437), dict(ev=0.75, shadows=1.0, subject=0.6, face=0.4, table=0.3, hi_cap=0.925,
                                                warm=0.035, sat=1.05, flower_vib=1.10)),
    # B（営業資料などの候補）: 16:9・1330×748（公式サイトの hero と同じ範囲）。全体の補正だけ
    'B_sales': ((700, 830, 2030, 1578), dict(ev=0.55, shadows=0.9, warm=0.025, sat=1.04)),
}
# 部分補正の範囲（D の切り抜きの座標）
REGIONS_D = {
    'face': (505, 50, 565, 120),        # 作家の顔
    'upper': (440, 40, 620, 300),       # 作家の上半身
    'hands': (465, 170, 560, 240),      # 作家の手元
    'flowers': (345, 215, 460, 325),    # 花材のかご
    'table': (280, 290, 720, 350),      # テーブル上
    'bottles': (470, 265, 610, 315),    # 見本のボトル・花材の瓶
}


def to_lin(a):
    a = a / 255.0
    return np.where(a <= 0.04045, a / 12.92, ((a + 0.055) / 1.055) ** 2.4)


def to_srgb(l):
    l = np.clip(l, 0, 1)
    a = np.where(l <= 0.0031308, l * 12.92, 1.055 * l ** (1 / 2.4) - 0.055)
    return np.clip(np.round(a * 255), 0, 255).astype(np.uint8)


def luma(lin):
    return 0.2126 * lin[..., 0] + 0.7152 * lin[..., 1] + 0.0722 * lin[..., 2]


def mosaic(img, box=MOSAIC, block=BLOCK):
    x0, y0, x1, y1 = box
    out = img.copy()
    for y in range(y0, y1, block):
        for x in range(x0, x1, block):
            blk = out[y:min(y + block, y1), x:min(x + block, x1)]
            blk[...] = blk.reshape(-1, 3).mean(0)
    return out


def lstar(y):
    return np.where(y > 216 / 24389, 116 * np.cbrt(y) - 16, (24389 / 27) * y)


def ellipse_mask(boxes, sigma, w, h):
    """範囲（楕円）を 1、外を 0 にし、半径 sigma でぼかした柔らかいマスク（境界に光やムラを出さない）。"""
    yy, xx = np.mgrid[0:h, 0:w]
    m = np.zeros((h, w))
    for (x0, y0, x1, y1) in boxes:
        cx, cy, rx, ry = (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2
        m = np.maximum(m, (((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2 <= 1).astype(float))
    img = Image.fromarray((m * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(sigma))
    return np.asarray(img).astype(float) / 255.0


def tone(rgb, ev=0.0, shadows=0.0, shadow_radius=60, warm=0.0, sat=1.0,
         subject=0.0, face=0.0, table=0.0, hi_cap=None, knee=0.62, flower_vib=1.0, regions=None):
    """ev: 公式サイトと同じ露出の曲線（scripts/lib/photo-tone.mjs。黒と白は動かさず中間調を持ち上げる）。
    shadows: 半径 shadow_radius でぼかした輝度が暗い領域だけ、輝度の倍率を上げる（黒い服など被写体そのものの黒は黒のまま）。
    subject / face / table: 部分補正。regions の範囲を柔らかいマスクで持ち上げる。明るさの段階で量を変え、
      L* 4 未満の黒と L* 82 以上の白はほぼ動かさない。
    hi_cap: 輝度 knee より上を tanh で滑らかに圧縮し、上限を hi_cap（0.925 ≒ L* 97）に収める（白飛びの防止）。
    warm: リニアの R を (1+warm) 倍・B を (1-warm) 倍（わずかに暖かく）。sat: 輝度を保って色差を sat 倍。
    flower_vib: 花材の範囲で、色の薄い画素ほど色差を少し広げる（色の自然な回復）。
    輝度の倍率は RGB に同じ倍率で掛けるので、色相（肌色など）は変えない。"""
    lin = to_lin(rgb.astype(np.float64))
    h, w = lin.shape[:2]
    y = luma(lin)
    g = 2 ** ev
    y2 = g * y / (1 + (g - 1) * y)
    if shadows:
        base = np.asarray(Image.fromarray(to_srgb(np.repeat(y[..., None], 3, -1))[..., 0]).filter(
            ImageFilter.GaussianBlur(shadow_radius))).astype(np.float64) / 255.0
        wt = np.clip(1 - base / 0.62, 0, 1) ** 1.5
        y2 = np.minimum(y2 * (1 + shadows * wt), 1.0)
    if subject or table:
        r = regions
        L = lstar(y2)
        tw = np.clip((L - 4) / 14, 0, 1) * np.clip((82 - L) / 30, 0, 1)
        ms = ellipse_mask([r['upper'], r['hands'], r['flowers']], 28, w, h)
        mf = ellipse_mask([r['face']], 18, w, h)
        mt = ellipse_mask([r['table']], 24, w, h)
        y2 = y2 * (1 + tw * (subject * np.maximum(ms, mf) + face * mf + table * mt))
    if hi_cap:
        y2 = np.where(y2 > knee, knee + (hi_cap - knee) * np.tanh((y2 - knee) / (hi_cap - knee)), y2)
    k = np.where(y > 0, y2 / np.maximum(y, 1e-9), 1)
    out = lin * k[..., None]
    if warm:
        out[..., 0] *= 1 + warm
        out[..., 2] *= 1 - warm
    if sat != 1.0:
        yy = luma(out)[..., None]
        out = yy + (out - yy) * sat
    if flower_vib != 1.0:
        mfl = ellipse_mask([regions['flowers'], regions['bottles']], 20, w, h)[..., None]
        yy = luma(out)[..., None]
        mx, mn = out.max(-1, keepdims=True), out.min(-1, keepdims=True)
        satn = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1e-9), 0)
        out = yy + (out - yy) * (1 + (flower_vib - 1) * (1 - satn) * mfl)
    out = out / np.maximum(out.max(-1, keepdims=True), 1.0)  # 色相を保って 1 に収める
    return to_srgb(out)


def main(src_path, out_dir):
    src = np.asarray(Image.open(src_path).convert('RGB'))
    if src.shape[:2] != (1932, 2576):
        sys.exit(f'元画像の大きさが記録（2576×1932）と違う: {src.shape[1]}×{src.shape[0]}')
    src = mosaic(src)
    for name, ((x0, y0, x1, y1), params) in VARIANTS.items():
        out = tone(src[y0:y1, x0:x1], regions=REGIONS_D, **params)
        path = f'{out_dir}/the-big-atsubetsu-2026-09_{name}.jpg'
        Image.fromarray(out).save(path, 'JPEG', quality=92, subsampling=0, optimize=True)
        print(path, f'{x1 - x0}x{y1 - y0}')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
