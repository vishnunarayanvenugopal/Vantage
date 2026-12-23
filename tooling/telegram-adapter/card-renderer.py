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


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: card-renderer.py <output.png>\n")
        sys.exit(2)
    out_path = sys.argv[1]
    data = json.loads(sys.stdin.read() or "{}")
    render_card(data, out_path)


if __name__ == "__main__":
    main()
