"""Makes the README charts (light and dark SVG) from the aggregated numbers in docs/data/.

Reads only the CSV files next to this script (benchmark aggregates and cost assumptions), works out
the cost table (docs/data/cost.csv), and writes docs/*-light.svg and docs/*-dark.svg.
No third-party packages: python docs/make_charts.py
"""
import csv
import os
from html import escape

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'data')
FONT = 'system-ui, -apple-system, &quot;Segoe UI&quot;, sans-serif'

THEMES = {
    'light': dict(surface='#ffffff', ink='#191919', ink2='#666666', grid='#e7e7e7', axis='#c2c2c2', ring='#ffffff',
                  better='#257de0', builtin='#f47230', cleanlog='#00b894', neutral='#a3a3a3', border='rgba(11,11,11,0.10)'),
    'dark': dict(surface='#191919', ink='#efefef', ink2='#9c9c9c', grid='#303030', axis='#474747', ring='#191919',
                 better='#338ced', builtin='#e76624', cleanlog='#00a888', neutral='#6b6b6b', border='rgba(255,255,255,0.10)'),
}


def rows(name):
    with open(os.path.join(DATA, name), encoding='utf-8', newline='') as f:
        return list(csv.DictReader(f))


def text(x, y, s, size=12.5, fill='ink', weight=400, anchor='start', t=None):
    return (f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" font-weight="{weight}" fill="{t[fill]}" '
            f'text-anchor="{anchor}" font-family="{FONT}">{escape(s)}</text>')


def frame(w, h, title, subtitle, body, t, desc):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" role="img">'
            f'<title>{escape(title)}</title><desc>{escape(desc)}</desc>'
            f'<rect x="0.5" y="0.5" width="{w - 1}" height="{h - 1}" rx="10" fill="{t["surface"]}" stroke="{t["border"]}"/>'
            + text(24, 34, title, 16, 'ink', 600, t=t) + text(24, 54, subtitle, 12.5, 'ink2', t=t) + body + '</svg>')


def bar_path(x0, y, length, h, r=4):
    """Horizontal bar: square at the baseline, 4px rounded data end."""
    if length <= 0:
        return ''
    r = min(r, length, h / 2)
    x1 = x0 + length
    return (f'M{x0:.1f},{y:.1f} H{x1 - r:.1f} Q{x1:.1f},{y:.1f} {x1:.1f},{y + r:.1f} V{y + h - r:.1f} '
            f'Q{x1:.1f},{y + h:.1f} {x1 - r:.1f},{y + h:.1f} H{x0:.1f} Z')


def recall_chart(t):
    data = rows('recall.csv')
    color = {'builtin': 'builtin', 'better': 'better', 'cleanlog': 'cleanlog', 'full': 'neutral'}
    w, left, right = 720, 250, 80
    plot_w = w - left - right
    top, row_h, bar_h = 84, 40, 20
    h = top + row_h * len(data) + 44
    body = []
    for v in (0, 25, 50, 75, 100):
        x = left + plot_w * v / 100
        body.append(f'<line x1="{x:.1f}" y1="{top - 8}" x2="{x:.1f}" y2="{top + row_h * len(data)}" stroke="{t["grid"] if v else t["axis"]}" stroke-width="1"/>')
        body.append(text(x, top + row_h * len(data) + 18, f'{v}%', 11.5, 'ink2', anchor='middle', t=t))
    for i, r in enumerate(data):
        y = top + i * row_h + (row_h - bar_h) / 2
        val = float(r['recall_pct'])
        body.append(text(left - 12, y + bar_h / 2 + 4.5, r['label'], 12.5, 'ink', 600 if r['variant'] == 'better' else 400, 'end', t))
        body.append(f'<path d="{bar_path(left, y, plot_w * val / 100, bar_h)}" fill="{t[color[r["variant"]]]}"/>')
        body.append(text(left + plot_w * val / 100 + 8, y + bar_h / 2 + 4.5, f'{val:.0f}%', 12.5, 'ink', 600, t=t))
    desc = '; '.join(f"{r['label']}: {r['recall_pct']}%" for r in data)
    return frame(w, h, 'Recall after one compaction',
                 'Share of 576 quiz questions answered right after the compaction, 12 compaction points from my own sessions',
                 ''.join(body), t, desc)


def line_chart(t, data, value_key, title, subtitle, y_max, y_ticks, fmt, series, desc_unit):
    w, left, right = 720, 64, 230
    top, plot_h = 84, 230
    plot_w = w - left - right
    h = top + plot_h + 56
    xs = {1: left + 30, 2: left + plot_w / 2, 3: left + plot_w - 30}
    ys = lambda v: top + plot_h - plot_h * v / y_max
    body = []
    for v in y_ticks:
        y = ys(v)
        body.append(f'<line x1="{left}" y1="{y:.1f}" x2="{left + plot_w}" y2="{y:.1f}" stroke="{t["grid"] if v else t["axis"]}" stroke-width="1"/>')
        body.append(text(left - 10, y + 4, fmt(v), 11.5, 'ink2', anchor='end', t=t))
    for k, x in xs.items():
        body.append(text(x, top + plot_h + 22, f'After compaction {k}', 11.5, 'ink2', anchor='middle', t=t))
    by = {}
    for r in data:
        by.setdefault(r['variant'], []).append((int(r['after_compaction']), float(r[value_key]), r['label']))
    labels = []
    for variant, style in series:
        pts = sorted(by[variant])
        col = t[style] if style != 'ref' else t['ink2']
        d = ' '.join(f'{"M" if i == 0 else "L"}{xs[k]:.1f},{ys(v):.1f}' for i, (k, v, _) in enumerate(pts))
        dash = ' stroke-dasharray="6 4" stroke-width="1.5"' if style == 'ref' else ' stroke-width="2"'
        body.append(f'<path d="{d}" fill="none" stroke="{col}"{dash} stroke-linejoin="round" stroke-linecap="round"/>')
        if style != 'ref':
            for k, v, _ in pts:
                body.append(f'<circle cx="{xs[k]:.1f}" cy="{ys(v):.1f}" r="4.5" fill="{col}" stroke="{t["ring"]}" stroke-width="2"/>')
        k, v, label = pts[-1]
        labels.append((ys(v), label, fmt(v), col, style))
    # End labels: a short colored key, then the name and the last value in text ink.
    labels.sort()
    placed = []
    for y, label, val, col, style in labels:
        y = max(y, placed[-1] + 18) if placed else y
        placed.append(y)
        x = xs[3] + 16
        dash = ' stroke-dasharray="6 4"' if style == 'ref' else ''
        body.append(f'<line x1="{x:.1f}" y1="{y:.1f}" x2="{x + 14:.1f}" y2="{y:.1f}" stroke="{col}" stroke-width="2"{dash}/>')
        body.append(text(x + 20, y + 4.5, f'{label}  {val}', 12.5, 'ink', t=t))
    desc = '; '.join(f'{lab}: ' + ', '.join(fmt(v) for _, v, _ in sorted(by[var])) for var, _ in series for lab in [by[var][0][2]]) + f' ({desc_unit})'
    return frame(w, h, title, subtitle, ''.join(body), t, desc)


def cost_table():
    a = {r['name']: float(r['value']) for r in rows('cost_assumptions.csv')}
    point, first, extra = a['auto_compact_point'], a['first_call_after_builtin'], a['extra_after_compaction']
    calls, cached = a['calls_per_cycle'], a['cached_prefix']
    read, write, out = a['price_cache_read'] / 1e6, a['price_cache_write'] / 1e6, a['price_output'] / 1e6
    work = point - first  # context growth per built-in cycle: one "stretch of work"

    def cycle(start, summaries):
        n = work / (point - start)  # compactions per stretch of work
        reads = calls * (start + point) / 2 * read
        writes = work * write + n * (start - cached) * write
        return {'compactions': n, 'cache_reads': reads, 'cache_writes': writes, 'output': a['output_per_cycle'] * out,
                'core_summary': n * a['core_summary_usd'], 'tier_summaries': summaries,
                'room': (point - start) / work}

    base = cycle(first, 0.0)
    base_total = sum(v for k, v in base.items() if k not in ('compactions', 'room'))
    out_rows = [('builtin', 'Built-in compaction', base, base_total)]
    for key, label in (('sonnet', 'Sonnet summaries (default)'), ('haiku', 'Haiku summaries'), ('script', 'Script summaries (no model call)')):
        c = cycle(first + extra, a[f'summaries_{key}_usd'])
        out_rows.append((key, label, c, sum(v for k, v in c.items() if k not in ('compactions', 'room'))))
    with open(os.path.join(DATA, 'cost.csv'), 'w', encoding='utf-8', newline='') as f:
        wr = csv.writer(f)
        wr.writerow(['variant', 'label', 'total_usd', 'extra_usd', 'extra_pct', 'extra_context_usd', 'tier_summaries_usd',
                     'compactions_per_stretch', 'room_vs_builtin'])
        for key, label, c, total in out_rows:
            ctx = (c['cache_reads'] + c['cache_writes'] + c['core_summary']) - (base['cache_reads'] + base['cache_writes'] + base['core_summary'])
            wr.writerow([key, label, f'{total:.2f}', f'{total - base_total:.2f}', f'{100 * (total - base_total) / base_total:.1f}',
                         f'{ctx:.2f}', f'{c["tier_summaries"]:.2f}', f'{c["compactions"]:.3f}', f'{c["room"]:.3f}'])
    return rows('cost.csv')


def cost_chart(t, table):
    data = [r for r in table if r['variant'] != 'builtin']
    base = next(r for r in table if r['variant'] == 'builtin')
    w, left, right = 720, 250, 130
    plot_w = w - left - right
    top, row_h, bar_h = 104, 40, 20
    x_max = 1.5
    h = top + row_h * len(data) + 44
    body = []
    # Legend (two components), one row above the plot.
    lx = 24
    for key, name in (('better', 'Bigger context after each compaction'), ('cleanlog', 'Tier summaries')):
        body.append(f'<rect x="{lx}" y="72" width="12" height="12" rx="2" fill="{t[key]}"/>')
        body.append(text(lx + 18, 82.5, name, 12.5, 'ink2', t=t))
        lx += 18 + len(name) * 6.9 + 24
    for v in (0, 0.5, 1.0, 1.5):
        x = left + plot_w * v / x_max
        body.append(f'<line x1="{x:.1f}" y1="{top - 8}" x2="{x:.1f}" y2="{top + row_h * len(data)}" stroke="{t["grid"] if v else t["axis"]}" stroke-width="1"/>')
        body.append(text(x, top + row_h * len(data) + 18, f'${v:.2f}', 11.5, 'ink2', anchor='middle', t=t))
    for i, r in enumerate(data):
        y = top + i * row_h + (row_h - bar_h) / 2
        ctx, summ = float(r['extra_context_usd']), float(r['tier_summaries_usd'])
        body.append(text(left - 12, y + bar_h / 2 + 4.5, r['label'], 12.5, 'ink', anchor='end', t=t))
        w1 = plot_w * ctx / x_max
        w2 = plot_w * summ / x_max
        if summ > 0.005:
            body.append(f'<rect x="{left:.1f}" y="{y:.1f}" width="{w1:.1f}" height="{bar_h}" fill="{t["better"]}"/>')
            body.append(f'<path d="{bar_path(left + w1 + 2, y, max(w2 - 2, 0.5), bar_h)}" fill="{t["cleanlog"]}"/>')
        else:
            body.append(f'<path d="{bar_path(left, y, w1, bar_h)}" fill="{t["better"]}"/>')
        tot = float(r['extra_usd'])
        body.append(text(left + w1 + w2 + 8, y + bar_h / 2 + 4.5, f'+${tot:.2f} (+{float(r["extra_pct"]):.0f}%)', 12.5, 'ink', 600, t=t))
    desc = '; '.join(f"{r['label']}: +${r['extra_usd']} (+{r['extra_pct']}%)" for r in data) + f"; built-in cycle ${base['total_usd']}"
    return frame(w, h, 'Extra usage compared with built-in compaction',
                 f'Per stretch of work between two built-in compactions (about ${float(base["total_usd"]):.2f} of Opus usage at list prices)',
                 ''.join(body), t, desc)


def main():
    table = cost_table()
    pct = lambda v: f'{v:.0f}%'
    kt = lambda v: f'{v:.0f}k'
    for mode, t in THEMES.items():
        charts = {
            'recall': recall_chart(t),
            'chain-recall': line_chart(t, rows('chain_recall.csv'), 'first_stretch_recall_pct', 'Recall of the first stretch after each compaction',
                                       'Same questions about the first stretch, asked again after compactions 1, 2 and 3 (two chains)',
                                       100, (0, 25, 50, 75, 100), pct, [('full', 'ref'), ('better', 'better'), ('builtin', 'builtin')], 'percent'),
            'context-size': line_chart(t, rows('chain_size.csv'), 'context_k_tokens', 'Context size right after each compaction',
                                       'Same chains, thousands of tokens of conversation (system prompt and tools not counted)',
                                       160, (0, 40, 80, 120, 160), kt, [('cleanlog', 'cleanlog'), ('better', 'better'), ('builtin', 'builtin')], 'thousand tokens'),
            'cost': cost_chart(t, table),
        }
        for name, svg in charts.items():
            with open(os.path.join(HERE, f'{name}-{mode}.svg'), 'w', encoding='utf-8') as f:
                f.write(svg)
    print('wrote', ', '.join(sorted(n for n in os.listdir(HERE) if n.endswith('.svg'))))
    for r in table:
        print(r)


if __name__ == '__main__':
    main()
