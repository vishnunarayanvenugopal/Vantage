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


def render_entry_sync_card(payload: dict, out_path: str):
    W = 920
    PAD = 34
    BG = (11, 17, 32)
    CARD_BG = (20, 29, 49)
    HERO_BG = (24, 36, 62)
    CARD_BORDER = (38, 52, 82)
    HERO_BORDER = (56, 189, 248)
    TRACK_BG = (33, 45, 72)
    TEXT_MAIN = (241, 245, 249)
    TEXT_MUTED = (148, 163, 184)
    ACCENT = (56, 189, 248)
    GREEN = (34, 197, 94)
    AMBER = (245, 158, 11)

    f_kicker = load_font(15, bold=True)
    f_title = load_font(28, bold=True)
    f_sub = load_font(16, bold=False)
    f_hero_lbl = load_font(17, bold=True)
    f_hero_val = load_font(44, bold=True)
    f_delta = load_font(18, bold=True)
    f_lbl = load_font(15, bold=True)
    f_val = load_font(24, bold=True)
    f_small = load_font(14, bold=False)

    table_name = str(payload.get("tableName") or "Table").strip()
    rec_date = str(payload.get("recordedDate") or "").strip()
    rec_time = str(payload.get("recordedTime") or "").strip()
    source_lbl = str(payload.get("sourceLabel") or "Auto-Synced").strip()
    username = str(payload.get("username") or "").strip()
    labels = payload.get("labels") or []
    metrics = (payload.get("metrics") or [])[:15]

    hero = metrics[0] if metrics else None
    grid_metrics = metrics[1:] if len(metrics) > 1 else []
    grid_rows = math.ceil(len(grid_metrics) / 2)

    height = PAD + 72  # top header
    if labels:
        height += 38
    if hero:
        height += 136 + 16
    if grid_rows > 0:
        height += grid_rows * 102 + (grid_rows - 1) * 12 + 10
    if not hero and not labels:
        height += 96
    height += PAD + 8

    img = Image.new("RGB", (W, height), BG)
    draw = ImageDraw.Draw(img)

    # Header
    kicker = f"VANTAGE{' · ' + username.upper() if username else ''}  •  {source_lbl.upper()}"
    draw.text((PAD, PAD), kicker[:74], font=f_kicker, fill=ACCENT)
    draw.text((PAD, PAD + 24), f"{table_name} Recorded"[:42], font=f_title, fill=TEXT_MAIN)

    stamp = f"{rec_date}{' · ' + rec_time if rec_time else ''}"
    if stamp:
        bbox = draw.textbbox((0, 0), stamp, font=f_sub)
        sw = bbox[2] - bbox[0]
        draw.rounded_rectangle(
            (W - PAD - sw - 26, PAD + 18, W - PAD, PAD + 52),
            radius=12,
            fill=CARD_BG,
            outline=CARD_BORDER,
            width=1,
        )
        draw.text((W - PAD - sw - 13, PAD + 26), stamp, font=f_sub, fill=TEXT_MUTED)

    y = PAD + 72

    if labels:
        lbl_str = "   •   ".join(
            f"{str(it.get('label') or '')}: {str(it.get('value') or '')}" for it in labels[:4]
        )[:86]
        draw.text((PAD, y), lbl_str, font=f_sub, fill=TEXT_MAIN)
        y += 34

    def tone_color(tone: str):
        if tone == "good":
            return GREEN
        if tone == "warn":
            return AMBER
        return ACCENT

    if hero:
        hero_h = 136
        draw.rounded_rectangle(
            (PAD, y, W - PAD, y + hero_h),
            radius=18,
            fill=HERO_BG,
            outline=HERO_BORDER,
            width=2,
        )
        h_lbl = str(hero.get("label") or hero.get("field") or "").upper()
        h_val = str(hero.get("valueDisplay") or fmt_num(hero.get("value")))
        h_delta = str(hero.get("deltaDisplay") or "").strip()
        h_tone = tone_color(str(hero.get("deltaTone") or "neutral"))
        h_avg = str(hero.get("avg7Display") or "").strip()
        h_tgt = str(hero.get("targetDisplay") or "").strip()
        h_ratio = hero.get("progressRatio")

        draw.text((PAD + 24, y + 16), h_lbl[:38], font=f_hero_lbl, fill=ACCENT)
        draw.text((PAD + 24, y + 44), h_val[:24], font=f_hero_val, fill=TEXT_MAIN)

        # Delta pill next to hero value
        val_box = draw.textbbox((0, 0), h_val[:24], font=f_hero_val)
        vx1 = PAD + 24 + (val_box[2] - val_box[0]) + 18
        if h_delta:
            d_box = draw.textbbox((0, 0), h_delta, font=f_delta)
            dw = d_box[2] - d_box[0]
            pill_bg = (
                (17, 62, 43)
                if hero.get("deltaTone") == "good"
                else ((69, 45, 15) if hero.get("deltaTone") == "warn" else (19, 48, 74))
            )
            draw.rounded_rectangle(
                (vx1, y + 54, vx1 + dw + 26, y + 90),
                radius=11,
                fill=pill_bg,
                outline=h_tone,
                width=1,
            )
            draw.text((vx1 + 13, y + 61), h_delta, font=f_delta, fill=h_tone)

        # Right-side 7d avg & goal summary
        meta_lines = []
        if h_avg:
            meta_lines.append(f"7-day avg: {h_avg}")
        if h_tgt:
            meta_lines.append(f"Target: {h_tgt}")
        my = y + 24
        for ml in meta_lines:
            mb = draw.textbbox((0, 0), ml, font=f_sub)
            mw = mb[2] - mb[0]
            draw.text((W - PAD - 24 - mw, my), ml, font=f_sub, fill=TEXT_MUTED)
            my += 26

        # Optional progress track at bottom of hero card
        bx0 = PAD + 24
        bx1 = W - PAD - 24
        by0 = y + 108
        draw.rounded_rectangle((bx0, by0, bx1, by0 + 10), radius=5, fill=TRACK_BG)
        fill_r = float(h_ratio) if isinstance(h_ratio, (int, float)) else 0.72
        fill_r = max(0.08, min(1.0, fill_r))
        fw = max(12, int((bx1 - bx0) * fill_r))
        draw.rounded_rectangle((bx0, by0, bx0 + fw, by0 + 10), radius=5, fill=h_tone)

        y += hero_h + 16

    if grid_metrics:
        col_gap = 14
        col_w = (W - 2 * PAD - col_gap) // 2
        card_h = 102
        for idx, m in enumerate(grid_metrics):
            r = idx // 2
            c = idx % 2
            cx0 = PAD + c * (col_w + col_gap)
            cy0 = y + r * (card_h + 12)
            draw.rounded_rectangle(
                (cx0, cy0, cx0 + col_w, cy0 + card_h),
                radius=14,
                fill=CARD_BG,
                outline=CARD_BORDER,
                width=1,
            )
            m_lbl = str(m.get("label") or m.get("field") or "")[:26]
            m_val = str(m.get("valueDisplay") or fmt_num(m.get("value")))[:20]
            m_delta = str(m.get("deltaDisplay") or "").strip()
            m_tone = tone_color(str(m.get("deltaTone") or "neutral"))
            m_avg = str(m.get("avg7Display") or "").strip()
            m_tgt = str(m.get("targetDisplay") or "").strip()

            draw.text((cx0 + 16, cy0 + 12), m_lbl, font=f_lbl, fill=TEXT_MUTED)
            draw.text((cx0 + 16, cy0 + 36), m_val, font=f_val, fill=TEXT_MAIN)

            if m_delta:
                db = draw.textbbox((0, 0), m_delta, font=f_lbl)
                dw = db[2] - db[0]
                draw.text((cx0 + col_w - 16 - dw, cy0 + 41), m_delta, font=f_lbl, fill=m_tone)

            sub_parts = []
            if m_avg:
                sub_parts.append(f"7d avg {m_avg}")
            if m_tgt:
                sub_parts.append(f"Goal {m_tgt}")
            if sub_parts:
                sub_txt = "  ·  ".join(sub_parts)[:46]
                draw.text((cx0 + 16, cy0 + 72), sub_txt, font=f_small, fill=TEXT_MUTED)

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
