"""生成状态栏自定义 codicon 字体：单色 K + 右上圆点 + 右下“中”字镂空徽标（16px 优化）。"""

import os
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.ttGlyphPen import TTGlyphPen

UPM = 1000
CODEPOINT = 0xE001
GLYPH_NAME = "kimi-code-zh"


def signed_area(points):
    return sum(
        points[i][0] * points[(i + 1) % len(points)][1]
        - points[(i + 1) % len(points)][0] * points[i][1]
        for i in range(len(points))
    ) / 2.0


def draw_polygon(pen, points, clockwise=True):
    area = signed_area(points)
    if (clockwise and area > 0) or (not clockwise and area < 0):
        points = list(reversed(points))
    pen.moveTo(points[0])
    for pt in points[1:]:
        pen.lineTo(pt)
    pen.closePath()


def draw_rect_hole(pen, x0, y0, x1, y1):
    # 外轮廓为顺时针（负面积）；镂空内轮廓取逆时针（正面积），互不重叠
    draw_polygon(pen, [(x0, y0), (x1, y0), (x1, y1), (x0, y1)], clockwise=False)


def draw_rounded_rect_clockwise(pen, box, radius):
    x0, y0, x1, y1 = box
    r = radius
    k = 0.5522847498307936 * r
    pen.moveTo((x0 + r, y1))
    pen.lineTo((x1 - r, y1))
    pen.curveTo((x1 - r + k, y1), (x1, y1 - r + k), (x1, y1 - r))
    pen.lineTo((x1, y0 + r))
    pen.curveTo((x1, y0 + r - k), (x1 - r + k, y0), (x1 - r, y0))
    pen.lineTo((x0 + r, y0))
    pen.curveTo((x0 + r - k, y0), (x0, y0 + r - k), (x0, y0 + r))
    pen.lineTo((x0, y1 - r))
    pen.curveTo((x0, y1 - r + k), (x0 + r - k, y1), (x0 + r, y1))
    pen.closePath()


def draw_k(pen):
    pts = [
        (95, 920), (285, 920), (285, 585),
        (555, 920), (785, 920), (460, 495),
        (790, 80), (555, 80), (285, 420),
        (285, 80), (95, 80),
    ]
    draw_polygon(pen, [(x * 0.76 - 60, y) for x, y in pts], clockwise=True)


def draw_badge(tt_pen, cu_pen):
    draw_rounded_rect_clockwise(cu_pen, (590, 10, 1010, 470), 80)

    # “中”字负形笔画：相邻笔画只做边接触、不做面积重叠，符合 TrueType 非零环绕规则
    holes = [
        (650, 125, 715, 355),   # 口左竖
        (885, 125, 950, 355),   # 口右竖
        (715, 290, 885, 355),   # 口上横
        (715, 125, 885, 190),   # 口下横
        (765, 355, 835, 415),   # 中竖上伸
        (765, 190, 835, 290),   # 中竖内段
        (765, 65, 835, 125),    # 中竖下伸
    ]
    for rect in holes:
        draw_rect_hole(tt_pen, *rect)


def draw_brand_dot(pen):
    cx, cy, r = 850, 880, 92
    k = 0.5522847498307936 * r
    pen.moveTo((cx + r, cy))
    pen.curveTo((cx + r, cy + k), (cx + k, cy + r), (cx, cy + r))
    pen.curveTo((cx - k, cy + r), (cx - r, cy + k), (cx - r, cy))
    pen.curveTo((cx - r, cy - k), (cx - k, cy - r), (cx, cy - r))
    pen.curveTo((cx + k, cy - r), (cx + r, cy - k), (cx + r, cy))
    pen.closePath()


def build_font(out_path):
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    tt_pen = TTGlyphPen(None)
    cu_pen = Cu2QuPen(tt_pen, max_err=1.0)
    draw_k(tt_pen)
    draw_brand_dot(cu_pen)
    draw_badge(tt_pen, cu_pen)

    glyph_set = {
        ".notdef": TTGlyphPen(None).glyph(),
        GLYPH_NAME: tt_pen.glyph(),
    }
    fb = FontBuilder(UPM, isTTF=True)
    fb.setupGlyphOrder([".notdef", GLYPH_NAME])
    fb.setupCharacterMap({CODEPOINT: GLYPH_NAME})
    fb.setupGlyf(glyph_set)
    fb.setupHorizontalMetrics({
        ".notdef": (UPM, 0),
        GLYPH_NAME: (1040, 20),
    })
    fb.setupHorizontalHeader(ascent=UPM, descent=0)
    fb.setupOS2(sTypoAscender=UPM, sTypoDescender=0, usWinAscent=UPM, usWinDescent=0)
    fb.setupNameTable({
        "familyName": "Kimi Code Zh Status Icon",
        "styleName": "Regular",
        "uniqueFontIdentifier": "JiakeNiu.KimiCodeZh.StatusIcon.3",
        "fullName": "Kimi Code Zh Status Icon Regular",
        "psName": "KimiCodeZhStatusIcon-Regular",
        "version": "Version 1.2",
    })
    fb.setupPost()
    fb.setupMaxp()
    fb.save(out_path)
    print("已生成状态栏图标字体：", out_path)


if __name__ == "__main__":
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    build_font(os.path.join(root, "media", "kimi-code-zh-v4.ttf"))
