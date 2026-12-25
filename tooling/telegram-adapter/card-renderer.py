#!/usr/bin/env python3
"""
Generic Dark-Mode Visual Summary Card Renderer for Vantage Channel Adapters.
Reads a generic workspace snapshot JSON from stdin and writes a crisp PNG card.
Code knows shapes; data knows subjects.
"""

import json
import math
import os
import sys
from PIL import Image, ImageDraw, ImageFont


def load_font(size: int, bold: bool = False):
    candidates = (
        [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
            "/System/Library/Fonts/SFNS.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/System/Library/Fonts/SFNS.ttf",
        ]
    )
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                pass
    return ImageFont.load_default()


def fmt_num(val) -> str:
    if val is None:
        return "—"
    try:
        f = float(val)
        if not math.isfinite(f):
            return "—"
        if abs(f - round(f)) < 0.01:
            return f"{int(round(f)):,}"
        return f"{f:,.1f}"
    except Exception:
        return str(val)


def goal_bar_spec(goal: dict):
    actual = float(goal.get("actual") or 0.0)
    target = float(goal.get("target") or 0.0)
    high = goal.get("valueHigh")
    comp = str(goal.get("comparator") or "at-least")
    unit = str(goal.get("unit") or "").strip()
    unit_suffix = f" {unit}" if unit else ""

    denom = float(high) if (comp == "between" and high) else (target if target > 0 else max(actual, 1.0))
    ratio = max(0.0, min(1.25, actual / denom if denom > 0 else 0.0))
    fill_ratio = min(1.0, ratio)

    if comp == "between" and high is not None:
        target_txt = f"{fmt_num(target)}–{fmt_num(high)}{unit_suffix}"
        ok = target <= actual <= float(high)
        color = (34, 197, 94) if ok else (245, 158, 11)
        rem_txt = "In zone" if ok else ("Below zone" if actual < target else "Above zone")
    elif comp in ("at-most", "less-than", "<=", "<"):
        target_txt = f"≤ {fmt_num(target)}{unit_suffix}"
        if actual <= target * 0.92:
            color = (56, 189, 248)  # sky blue
        elif actual <= target * 1.02:
            color = (34, 197, 94)  # green right on ceiling
        else:
            color = (239, 68, 68)  # red over ceiling
        diff = target - actual
        rem_txt = f"{fmt_num(diff)}{unit_suffix} left" if diff >= 0 else f"+{fmt_num(abs(diff))}{unit_suffix} over"
    else:
        target_txt = f"≥ {fmt_num(target)}{unit_suffix}"
        if actual >= target * 0.98:
            color = (34, 197, 94)
        elif actual >= target * 0.65:
            color = (56, 189, 248)
        else:
            color = (245, 158, 11)
        diff = target - actual
        rem_txt = "Goal met ✓" if diff <= 0 else f"{fmt_num(diff)}{unit_suffix} to go"

    pct = int(round((actual / target) * 100)) if target > 0 else 0
    actual_txt = f"{fmt_num(actual)}{unit_suffix}"
    return fill_ratio, color, actual_txt, target_txt, rem_txt, f"{pct}%"


def render_card(payload: dict, out_path: str):
    W = 920
    PAD = 34
    BG = (11, 17, 32)
    CARD_BG = (20, 29, 49)
    CARD_BORDER = (38, 52, 82)
    TRACK_BG = (33, 45, 72)
    TEXT_MAIN = (241, 245, 249)
    TEXT_MUTED = (148, 163, 184)
    ACCENT = (56, 189, 248)

    f_title = load_font(28, bold=True)
    f_sub = load_font(17, bold=False)
    f_sec = load_font(20, bold=True)
    f_lbl = load_font(17, bold=True)
    f_val = load_font(16, bold=False)
    f_small = load_font(14, bold=False)

    username = str(payload.get("username") or "Workspace").strip()
    local_date = str(payload.get("localDate") or "").strip()
    headline = str(payload.get("headline") or "Live Workspace Snapshot").strip()
    tables = [
        t
        for t in (payload.get("tables") or [])
        if (t.get("todayCount") or 0) > 0
    ]

    # Measure dynamic height
    height = PAD + 74  # header
    if not tables:
        height += 110
    for t in tables:
        goals = (t.get("goals") or [])[:6]
        rows = (t.get("todayRows") or [])[-7:]
        block_h = 56
        if goals:
            block_h += len(goals) * 58 + 10
        if rows:
            block_h += 32 + len(rows) * 32 + 12
        height += block_h + 20
    height += PAD + 14

    img = Image.new("RGB", (W, height), BG)
    draw = ImageDraw.Draw(img)

    # Top header bar
    draw.text((PAD, PAD), f"VANTAGE · {username.upper()}", font=f_title, fill=TEXT_MAIN)
    date_badge = f"{local_date}  •  {headline}"
    draw.text((PAD, PAD + 38), date_badge[:78], font=f_sub, fill=ACCENT)

    y = PAD + 82
    if not tables:
        draw.rounded_rectangle(
            (PAD, y, W - PAD, y + 86), radius=16, fill=CARD_BG, outline=CARD_BORDER, width=2
        )
        draw.text(
            (PAD + 24, y + 32),
            "No entries recorded yet for today. Send any message, photo, or voice note to log.",
            font=f_val,
            fill=TEXT_MUTED,
        )
        y += 106

    for t in tables:
        t_name = str(t.get("name") or "Table")
        t_count = int(t.get("todayCount") or 0)
        goals = (t.get("goals") or [])[:6]
        rows = (t.get("todayRows") or [])[-7:]
        key_field = t.get("keyField")
        qty_field = t.get("qtyField")
        unit_field = t.get("unitField")
        fields = t.get("fields") or []
        num_fields = [
            f
            for f in fields
            if f.get("type") in ("number", "count", "money", "percent", "duration")
            and f.get("name") not in (t.get("timeField"), qty_field)
        ][:4]

        block_h = 56
        if goals:
            block_h += len(goals) * 58 + 10
        if rows:
            block_h += 32 + len(rows) * 32 + 12

        draw.rounded_rectangle(
            (PAD, y, W - PAD, y + block_h), radius=18, fill=CARD_BG, outline=CARD_BORDER, width=2
        )
        draw.text((PAD + 22, y + 16), t_name, font=f_sec, fill=TEXT_MAIN)
        cnt_txt = f"{t_count} logged today"
        draw.text((W - PAD - 175, y + 19), cnt_txt, font=f_small, fill=TEXT_MUTED)

        cy = y + 54
        if goals:
            bar_x0 = PAD + 22
            bar_x1 = W - PAD - 22
            bar_w = bar_x1 - bar_x0
            for g in goals:
                fill_ratio, color, actual_txt, target_txt, rem_txt, pct_txt = goal_bar_spec(g)
                lbl = str(g.get("label") or g.get("field") or "")
                draw.text((bar_x0, cy), lbl[:28], font=f_lbl, fill=TEXT_MAIN)
                right_summary = f"{actual_txt} / {target_txt}   ({rem_txt} · {pct_txt})"
                bbox = draw.textbbox((0, 0), right_summary, font=f_small)
                rw = bbox[2] - bbox[0]
                draw.text((bar_x1 - rw, cy + 2), right_summary, font=f_small, fill=TEXT_MUTED)

                by0 = cy + 27
                by1 = by0 + 14
                draw.rounded_rectangle((bar_x0, by0, bar_x1, by1), radius=7, fill=TRACK_BG)
                if fill_ratio > 0.008:
                    fw = max(14, int(bar_w * fill_ratio))
                    draw.rounded_rectangle((bar_x0, by0, bar_x0 + fw, by1), radius=7, fill=color)
                cy += 58
            cy += 6

        if rows:
            draw.line((PAD + 22, cy, W - PAD - 22, cy), fill=CARD_BORDER, width=1)
            cy += 10
            draw.text((PAD + 22, cy), "RECENT TODAY", font=f_small, fill=ACCENT)
            cy += 22
            for r in rows:
                vals = r.get("values") or {}
                tm = str(vals.get("at_time") or "").strip()
                if key_field and vals.get(key_field) is not None:
                    title = str(vals.get(key_field))
                    if qty_field and vals.get(qty_field) is not None:
                        u = str(vals.get(unit_field) or "").strip() if unit_field else ""
                        title += f"  ({fmt_num(vals.get(qty_field))}{' ' + u if u else ''})"
                else:
                    title = t_name
                left_txt = f"{tm + '  ' if tm else ''}{title}"[:44]
                draw.text((PAD + 22, cy), left_txt, font=f_val, fill=TEXT_MAIN)

                metrics = []
                for nf in num_fields:
                    v = vals.get(nf["name"])
                    if v is not None and v != "":
                        u = str(nf.get("unit") or "").strip()
                        lbl_short = str(nf.get("label") or nf["name"])[:10]
                        metrics.append(f"{lbl_short}: {fmt_num(v)}{u}")
                m_txt = "  ·  ".join(metrics)[:52]
                if m_txt:
                    bbox = draw.textbbox((0, 0), m_txt, font=f_small)
                    mw = bbox[2] - bbox[0]
                    draw.text((W - PAD - 22 - mw, cy + 2), m_txt, font=f_small, fill=TEXT_MUTED)
                cy += 32

        y += block_h + 20

    img.save(out_path, format="PNG", optimize=True)


def draw_sparkline(draw, x0: int, y0: int, x1: int, y1: int, points: list, line_color: tuple, fill_color: tuple):
    """Draw a smooth mini trend sparkline with soft gradient fill and endpoint highlight."""
    vals = []
    for p in points:
        try:
            fv = float(p)
            if math.isfinite(fv):
                vals.append(fv)
        except Exception:
            pass
    if len(vals) < 2:
        return
    lo = min(vals)
    hi = max(vals)
    span = hi - lo
    w = max(1, x1 - x0)
    h = max(1, y1 - y0)
    coords = []
    for i, v in enumerate(vals):
        px = x0 + (w * i) / (len(vals) - 1)
        if span < 1e-6:
            py = y0 + h * 0.5
        else:
            py = y1 - ((v - lo) / span) * h
        coords.append((px, py))

    # Subtle shaded area beneath sparkline
    poly = [(x0, y1)] + coords + [(x1, y1)]
    draw.polygon(poly, fill=fill_color)

    # Trend line
    for i in range(len(coords) - 1):
        draw.line([coords[i], coords[i + 1]], fill=line_color, width=3)

    # Endpoint halo + dot
    ex, ey = coords[-1]
    draw.ellipse((ex - 5, ey - 5, ex + 5, ey + 5), fill=fill_color, outline=line_color, width=2)
    draw.ellipse((ex - 2.5, ey - 2.5, ex + 2.5, ey + 2.5), fill=(255, 255, 255))


def render_entry_sync_card(payload: dict, out_path: str):
    W = 980
    PAD = 36
    BG = (10, 15, 29)
    CARD_BG = (18, 26, 45)
    CARD_COMPACT_BG = (15, 22, 39)
    HERO_BG = (22, 34, 60)
    CARD_BORDER = (38, 53, 84)
    HERO_BORDER = (56, 189, 248)
    TRACK_BG = (32, 45, 72)
    TEXT_MAIN = (244, 247, 252)
    TEXT_MUTED = (148, 163, 184)
    TEXT_DIM = (107, 124, 152)
    ACCENT = (56, 189, 248)
    GREEN = (34, 197, 94)
    AMBER = (245, 158, 11)

    f_kicker = load_font(14, bold=True)
    f_title = load_font(30, bold=True)
    f_sub = load_font(15, bold=False)
    f_sec = load_font(13, bold=True)
    f_hero_lbl = load_font(16, bold=True)
    f_hero_val = load_font(50, bold=True)
    f_delta = load_font(17, bold=True)
    f_badge = load_font(13, bold=True)
    f_lbl = load_font(14, bold=True)
    f_val = load_font(25, bold=True)
    f_val_sm = load_font(20, bold=True)
    f_small = load_font(13, bold=False)

    table_name = str(payload.get("tableName") or "Table").strip()
    rec_date = str(payload.get("recordedDate") or "").strip()
    rec_time = str(payload.get("recordedTime") or "").strip()
    source_lbl = str(payload.get("sourceLabel") or "Auto-Synced").strip()
    username = str(payload.get("username") or "").strip()
    labels = payload.get("labels") or []
    all_metrics = list(payload.get("metrics") or [])

    hero = all_metrics[0] if all_metrics else None
    rest = all_metrics[1:] if len(all_metrics) > 1 else []

    # Tiered hierarchy: up to 6 key spotlight cards (2-col with mini sparklines + goal bars),
    # then remaining metrics cleanly organized in a compact 3-column summary grid (up to 15 more).
    key_metrics = rest[:6]
    extra_metrics = rest[6:21]
    hidden_count = max(0, len(rest) - 21)

    key_rows = math.ceil(len(key_metrics) / 2)
    extra_rows = math.ceil(len(extra_metrics) / 3)

    # Calculate exact canvas height
    height = PAD + 76  # top header + divider
    if labels:
        height += 36
    if hero:
        height += 162 + 20
    if key_rows > 0:
        height += 26 + key_rows * 116 + (key_rows - 1) * 14 + 20
    if extra_rows > 0:
        height += 26 + extra_rows * 76 + (extra_rows - 1) * 10 + 16
    if hidden_count > 0:
        height += 24
    if not hero and not labels:
        height += 96
    height += PAD + 6

    img = Image.new("RGB", (W, height), BG)
    draw = ImageDraw.Draw(img)

    # Subtle top accent bar
    draw.rectangle((0, 0, W, 5), fill=ACCENT)

    # Header
    kicker = f"VANTAGE{' · ' + username.upper() if username else ''}  •  {source_lbl.upper()}"
    draw.text((PAD, PAD), kicker[:78], font=f_kicker, fill=ACCENT)
    draw.text((PAD, PAD + 22), f"{table_name} Summary"[:40], font=f_title, fill=TEXT_MAIN)

    stamp = f"{rec_date}{'  ·  ' + rec_time if rec_time else ''}"
    if stamp:
        bbox = draw.textbbox((0, 0), stamp, font=f_sub)
        sw = bbox[2] - bbox[0]
        draw.rounded_rectangle(
            (W - PAD - sw - 28, PAD + 16, W - PAD, PAD + 52),
            radius=13,
            fill=CARD_BG,
            outline=CARD_BORDER,
            width=1,
        )
        draw.text((W - PAD - sw - 14, PAD + 25), stamp, font=f_sub, fill=TEXT_MAIN)

    y = PAD + 74

    if labels:
        lbl_str = "   •   ".join(
            f"{str(it.get('label') or '')}: {str(it.get('value') or '')}" for it in labels[:4]
        )[:92]
        draw.text((PAD, y), lbl_str, font=f_sub, fill=TEXT_MAIN)
        y += 34

    def tone_colors(tone: str):
        if tone == "good":
            return GREEN, (16, 55, 39), (19, 46, 38)
        if tone == "warn":
            return AMBER, (66, 43, 14), (48, 36, 20)
        return ACCENT, (18, 46, 72), (20, 42, 66)

    if hero:
        hero_h = 162
        h_tone_name = str(hero.get("deltaTone") or "neutral")
        h_tone, h_pill_bg, h_spark_fill = tone_colors(h_tone_name)
        draw.rounded_rectangle(
            (PAD, y, W - PAD, y + hero_h),
            radius=20,
            fill=HERO_BG,
            outline=HERO_BORDER,
            width=2,
        )
        # Left colored accent stripe inside hero card
        draw.rounded_rectangle((PAD + 10, y + 18, PAD + 16, y + hero_h - 18), radius=3, fill=h_tone)

        h_lbl = str(hero.get("label") or hero.get("field") or "").upper()
        h_val = str(hero.get("valueDisplay") or fmt_num(hero.get("value")))
        h_delta = str(hero.get("deltaDisplay") or "").strip()
        h_status = str(hero.get("statusLabel") or "").strip()
        h_avg = str(hero.get("avg7Display") or "").strip()
        h_tgt = str(hero.get("targetDisplay") or "").strip()
        h_ratio = hero.get("progressRatio")
        h_spark = hero.get("sparkline") or []

        draw.text((PAD + 30, y + 16), h_lbl[:34], font=f_hero_lbl, fill=ACCENT)

        # Status badge next to label
        if h_status:
            lb = draw.textbbox((0, 0), h_lbl[:34], font=f_hero_lbl)
            sx = PAD + 30 + (lb[2] - lb[0]) + 14
            sb = draw.textbbox((0, 0), h_status.upper(), font=f_badge)
            sw_b = sb[2] - sb[0]
            draw.rounded_rectangle((sx, y + 14, sx + sw_b + 18, y + 36), radius=9, fill=h_pill_bg, outline=h_tone, width=1)
            draw.text((sx + 9, y + 18), h_status.upper(), font=f_badge, fill=h_tone)

        draw.text((PAD + 30, y + 44), h_val[:20], font=f_hero_val, fill=TEXT_MAIN)

        # Delta pill next to hero value
        val_box = draw.textbbox((0, 0), h_val[:20], font=f_hero_val)
        vx1 = PAD + 30 + (val_box[2] - val_box[0]) + 18
        if h_delta:
            d_box = draw.textbbox((0, 0), h_delta, font=f_delta)
            dw = d_box[2] - d_box[0]
            draw.rounded_rectangle(
                (vx1, y + 58, vx1 + dw + 24, y + 92),
                radius=11,
                fill=h_pill_bg,
                outline=h_tone,
                width=1,
            )
            draw.text((vx1 + 12, y + 65), h_delta, font=f_delta, fill=h_tone)

        # Right side of hero: trend sparkline + 7d avg & goal
        spark_x0 = W - PAD - 236
        spark_x1 = W - PAD - 26
        if len(h_spark) >= 2:
            draw_sparkline(draw, spark_x0, y + 22, spark_x1, y + 74, h_spark, h_tone, h_spark_fill)
            meta_y = y + 84
        else:
            meta_y = y + 26

        meta_parts = []
        if h_avg:
            meta_parts.append(f"7d avg: {h_avg}")
        if h_tgt:
            meta_parts.append(f"Goal: {h_tgt}")
        if meta_parts:
            meta_line = "   ·   ".join(meta_parts)
            mb = draw.textbbox((0, 0), meta_line, font=f_sub)
            mw = mb[2] - mb[0]
            draw.text((W - PAD - 26 - mw, meta_y), meta_line, font=f_sub, fill=TEXT_MUTED)

        # Progress bar at bottom of hero card
        bx0 = PAD + 30
        bx1 = W - PAD - 26
        by0 = y + 126
        draw.rounded_rectangle((bx0, by0, bx1, by0 + 12), radius=6, fill=TRACK_BG)
        fill_r = float(h_ratio) if isinstance(h_ratio, (int, float)) else 0.72
        fill_r = max(0.08, min(1.0, fill_r))
        fw = max(14, int((bx1 - bx0) * fill_r))
        draw.rounded_rectangle((bx0, by0, bx0 + fw, by0 + 12), radius=6, fill=h_tone)

        y += hero_h + 20

    if key_metrics:
        draw.text((PAD, y), "KEY METRICS", font=f_sec, fill=TEXT_DIM)
        y += 24
        col_gap = 14
        col_w = (W - 2 * PAD - col_gap) // 2
        card_h = 116
        for idx, m in enumerate(key_metrics):
            r = idx // 2
            c = idx % 2
            cx0 = PAD + c * (col_w + col_gap)
            cy0 = y + r * (card_h + 14)
            m_tone_name = str(m.get("deltaTone") or "neutral")
            m_tone, m_pill_bg, m_spark_fill = tone_colors(m_tone_name)
            border_c = m_tone if m_tone_name in ("good", "warn") else CARD_BORDER

            draw.rounded_rectangle(
                (cx0, cy0, cx0 + col_w, cy0 + card_h),
                radius=15,
                fill=CARD_BG,
                outline=CARD_BORDER,
                width=1,
            )
            # Subtle left accent bar on each spotlight card
            draw.rounded_rectangle((cx0 + 6, cy0 + 16, cx0 + 10, cy0 + card_h - 16), radius=2, fill=border_c)

            m_lbl = str(m.get("label") or m.get("field") or "")[:24]
            m_val = str(m.get("valueDisplay") or fmt_num(m.get("value")))[:18]
            m_delta = str(m.get("deltaDisplay") or "").strip()
            m_avg = str(m.get("avg7Display") or "").strip()
            m_tgt = str(m.get("targetDisplay") or "").strip()
            m_ratio = m.get("progressRatio")
            m_spark = m.get("sparkline") or []

            draw.text((cx0 + 20, cy0 + 12), m_lbl, font=f_lbl, fill=TEXT_MUTED)
            draw.text((cx0 + 20, cy0 + 36), m_val, font=f_val, fill=TEXT_MAIN)

            # Right side: delta badge at top-right + mini sparkline below it
            if m_delta:
                db = draw.textbbox((0, 0), m_delta, font=f_badge)
                dw = db[2] - db[0]
                draw.rounded_rectangle(
                    (cx0 + col_w - 16 - dw - 16, cy0 + 11, cx0 + col_w - 16, cy0 + 33),
                    radius=8,
                    fill=m_pill_bg,
                    outline=m_tone,
                    width=1,
                )
                draw.text((cx0 + col_w - 16 - dw - 8, cy0 + 15), m_delta, font=f_badge, fill=m_tone)

            if len(m_spark) >= 2:
                draw_sparkline(draw, cx0 + col_w - 122, cy0 + 42, cx0 + col_w - 18, cy0 + 70, m_spark, m_tone, m_spark_fill)

            # Bottom subtitle (7d avg + goal) and thin progress bar when goal exists
            sub_parts = []
            if m_avg:
                sub_parts.append(f"7d {m_avg}")
            if m_tgt:
                sub_parts.append(f"Goal {m_tgt}")
            if sub_parts:
                sub_txt = "  ·  ".join(sub_parts)[:46]
                draw.text((cx0 + 20, cy0 + 76), sub_txt, font=f_small, fill=TEXT_MUTED)

            if isinstance(m_ratio, (int, float)):
                pb_x0 = cx0 + 20
                pb_x1 = cx0 + col_w - 18
                pb_y0 = cy0 + 99
                draw.rounded_rectangle((pb_x0, pb_y0, pb_x1, pb_y0 + 6), radius=3, fill=TRACK_BG)
                fr = max(0.08, min(1.0, float(m_ratio)))
                draw.rounded_rectangle((pb_x0, pb_y0, pb_x0 + max(10, int((pb_x1 - pb_x0) * fr)), pb_y0 + 6), radius=3, fill=m_tone)

        y += key_rows * card_h + (key_rows - 1) * 14 + 20

    if extra_metrics:
        draw.text((PAD, y), "ADDITIONAL BREAKDOWN", font=f_sec, fill=TEXT_DIM)
        y += 24
        col_gap = 12
        col_w = (W - 2 * PAD - 2 * col_gap) // 3
        card_h = 76
        for idx, m in enumerate(extra_metrics):
            r = idx // 3
            c = idx % 3
            cx0 = PAD + c * (col_w + col_gap)
            cy0 = y + r * (card_h + 10)
            m_tone_name = str(m.get("deltaTone") or "neutral")
            m_tone, _, _ = tone_colors(m_tone_name)

            draw.rounded_rectangle(
                (cx0, cy0, cx0 + col_w, cy0 + card_h),
                radius=12,
                fill=CARD_COMPACT_BG,
                outline=CARD_BORDER,
                width=1,
            )
            m_lbl = str(m.get("label") or m.get("field") or "")[:20]
            m_val = str(m.get("valueDisplay") or fmt_num(m.get("value")))[:15]
            m_delta = str(m.get("deltaDisplay") or "").strip()

            draw.text((cx0 + 14, cy0 + 10), m_lbl, font=f_small, fill=TEXT_MUTED)
            draw.text((cx0 + 14, cy0 + 32), m_val, font=f_val_sm, fill=TEXT_MAIN)

            if m_delta:
                db = draw.textbbox((0, 0), m_delta, font=f_small)
                dw = db[2] - db[0]
                draw.text((cx0 + col_w - 14 - dw, cy0 + 36), m_delta, font=f_small, fill=m_tone)

        y += extra_rows * card_h + (extra_rows - 1) * 10 + 12

    if hidden_count > 0:
        draw.text((PAD, y), f"+ {hidden_count} more metrics available in Vantage Mini App", font=f_small, fill=TEXT_DIM)

    img.save(out_path, format="PNG", optimize=True)


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: card-renderer.py <output.png>\n")
        sys.exit(2)
    out_path = sys.argv[1]
    data = json.loads(sys.stdin.read() or "{}")
    if data.get("mode") == "entry_sync":
        render_entry_sync_card(data, out_path)
    else:
        render_card(data, out_path)


if __name__ == "__main__":
    main()
