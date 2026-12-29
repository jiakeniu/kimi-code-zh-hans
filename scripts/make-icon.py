"""生成扩展图标：黑色圆角方块 + 白色大 K + 右上蓝点 + 右下蓝底白字“中”字徽标。"""

import math
import os
from PIL import Image, ImageDraw, ImageFont

SIZE = 512
BG = (10, 10, 12, 255)
WHITE = (255, 255, 255, 255)
BLUE = (10, 132, 255, 255)
BORDER = (44, 44, 48, 255)

SEGOE_BLACK = "C:/Windows/Fonts/seguibl.ttf"
CJK_CANDIDATES = [
    "C:/Windows/Fonts/msyhbd.ttc",   # 微软雅黑 Bold
    "C:/Windows/Fonts/simhei.ttf",   # 黑体
    "C:/Windows/Fonts/simsun.ttc",   # 宋体（兜底）
]

# 主圆角方块几何：box=(12,12,500,500), radius=112
MAIN_BOX = (12.0, 12.0, 500.0, 500.0)
MAIN_RADIUS = 112.0
# 徽章外圈（含深色镂空描边）几何
BADGE_OUTER = (292.0, 292.0, 464.0, 464.0)
BADGE_OUTER_RADIUS = 44.0
BADGE_RING = 8.0
MIN_SAFE_MARGIN = 14.0


def signed_inside_distance(px, py):
    """点 (px, py) 在主圆角矩形内部的距离（越大越靠内，<0 表示已出界）。"""
    x0, y0, x1, y1 = MAIN_BOX
    r = MAIN_RADIUS
    # 到内部非圆角矩形核心的偏移，再用圆角半径修正（标准圆角矩形 SDF 的相反数）
    cx = max(x0 + r, min(px, x1 - r))
    cy = max(y0 + r, min(py, y1 - r))
    return r - math.hypot(px - cx, py - cy)


def rounded_rect_perimeter_points(box, radius, step_deg=5):
    x0, y0, x1, y1 = box
    centers = [
        (x1 - radius, y0 + radius, -90, 0),    # 右上
        (x1 - radius, y1 - radius, 0, 90),     # 右下
        (x0 + radius, y1 - radius, 90, 180),   # 左下
        (x0 + radius, y0 + radius, 180, 270),  # 左上
    ]
    pts = []
    for cx, cy, a0, a1 in centers:
        deg = a0
        while deg <= a1:
            rad = math.radians(deg)
            pts.append((cx + radius * math.cos(rad), cy + radius * math.sin(rad)))
            deg += step_deg
    # 直线边中点抽样
    for i in range(1, 20):
        t = i / 20.0
        pts.extend([
            (x0 + radius + t * (x1 - x0 - 2 * radius), y0),
            (x1, y0 + radius + t * (y1 - y0 - 2 * radius)),
            (x0 + radius + t * (x1 - x0 - 2 * radius), y1),
            (x0, y0 + radius + t * (y1 - y0 - 2 * radius)),
        ])
    return pts


def assert_badge_inside_main():
    pts = rounded_rect_perimeter_points(BADGE_OUTER, BADGE_OUTER_RADIUS)
    min_margin = min(signed_inside_distance(x, y) for x, y in pts)
    assert min_margin >= MIN_SAFE_MARGIN, (
        f"徽章超出主圆角安全边距：当前最小内边距 {min_margin:.2f}px < {MIN_SAFE_MARGIN}px"
    )
    print(f"几何校验通过：徽章外圈距主圆角弧最小内边距 {min_margin:.1f}px")


def font(path, size):
    return ImageFont.truetype(path, size)


def draw_centered_text(draw, text, fnt, cx, cy, fill):
    bbox = draw.textbbox((0, 0), text, font=fnt)
    w = bbox[2] - bbox[0]
    h = bbox[3] - bbox[1]
    x = cx - w / 2 - bbox[0]
    y = cy - h / 2 - bbox[1]
    draw.text((x, y), text, font=fnt, fill=fill)


def main():
    assert_badge_inside_main()

    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(here)

    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 圆角方块底
    d.rounded_rectangle(MAIN_BOX, radius=MAIN_RADIUS, fill=BG, outline=BORDER, width=3)

    # 白色大 K（居中偏左一点，让右下徽章有位置；整体视觉均衡）
    k_font = font(SEGOE_BLACK, 330)
    draw_centered_text(d, "K", k_font, cx=226, cy=228, fill=WHITE)

    # 右上蓝点（延续品牌识别）
    dot_x, dot_y, dot_r = 386, 82, 26
    d.ellipse((dot_x - dot_r, dot_y - dot_r, dot_x + dot_r, dot_y + dot_r), fill=BLUE)

    # 右下“中”字徽标：外圈深色环与主底色融为一体（只切分压在 K 上的部分），内圈纯蓝
    d.rounded_rectangle(BADGE_OUTER, radius=BADGE_OUTER_RADIUS, fill=BG)
    inner = (
        BADGE_OUTER[0] + BADGE_RING,
        BADGE_OUTER[1] + BADGE_RING,
        BADGE_OUTER[2] - BADGE_RING,
        BADGE_OUTER[3] - BADGE_RING,
    )
    inner_r = BADGE_OUTER_RADIUS - BADGE_RING
    d.rounded_rectangle(inner, radius=inner_r, fill=BLUE)

    cjk_path = next((p for p in CJK_CANDIDATES if os.path.exists(p)), None)
    if not cjk_path:
        raise RuntimeError("找不到可用的中文字体文件")
    zh_font = font(cjk_path, 104)
    draw_centered_text(d, "中", zh_font, cx=(inner[0] + inner[2]) / 2, cy=(inner[1] + inner[3]) / 2, fill=WHITE)

    img.save(os.path.join(root, "icon.png"))
    img.resize((128, 128), Image.LANCZOS).save(os.path.join(root, "icon-128.png"))
    preview_path = os.path.join(here, "_icon48_preview.png")
    img.resize((48, 48), Image.LANCZOS).save(preview_path)
    print("icon.png / icon-128.png 已生成，CJK 字体：", cjk_path)


if __name__ == "__main__":
    main()
