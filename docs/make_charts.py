"""Makes the README charts (light and dark SVG) from the aggregated numbers in docs/data/.

Reads only the CSV files next to this script (benchmark aggregates, compaction sizes and times, cost
assumptions), works out docs/data/cost.csv, and writes docs/<chart>-light.svg and -dark.svg.
No third-party packages: python docs/make_charts.py
"""
import csv
import os
from html import escape

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'data')
FONT = 'system-ui, -apple-system, &quot;Segoe UI&quot;, sans-serif'
W = 720

# Series colours (validated palette slots 1 and 2) and text inks per theme.
THEMES = {
    'light': dict(surface='#ffffff', ink='#191919', ink2='#666666', grid='#e7e7e7', axis='#c2c2c2',
                  better='#257de0', builtin='#f47230', neutral='#a3a3a3', border='rgba(11,11,11,0.10)'),
    'dark': dict(surface='#191919', ink='#efefef', ink2='#9c9c9c', grid='#303030', axis='#474747',
                 better='#338ced', builtin='#e76624', neutral='#6b6b6b', border='rgba(255,255,255,0.10)'),
}


def rows(name):
    with open(os.path.join(DATA, name), encoding='utf-8', newline='') as f:
        return list(csv.DictReader(f))


def text(t, x, y, s, size=12.5, fill='ink', weight=400, anchor='start'):
    return (f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" font-weight="{weight}" fill="{t[fill]}" '
            f'text-anchor="{anchor}" font-family="{FONT}">{escape(s)}</text>')


def frame(t, h, title, subtitle, body, desc):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{h}" viewBox="0 0 {W} {h}" role="img">'
            f'<title>{escape(title)}</title><desc>{escape(desc)}</desc>'
            f'<rect x="0.5" y="0.5" width="{W - 1}" height="{h - 1}" rx="10" fill="{t["surface"]}" stroke="{t["border"]}"/>'
            + text(t, 24, 34, title, 16, 'ink', 600) + text(t, 24, 54, subtitle, 12.5, 'ink2') + ''.join(body) + '</svg>')


def hbar(x0, y, length, h, r=4):
    """Horizontal bar, square at the baseline, 4px rounded data end."""
    if length <= 0.5:
        return ''
    r = min(r, length, h / 2)
    x1 = x0 + length
    return (f'M{x0:.1f},{y:.1f} H{x1 - r:.1f} Q{x1:.1f},{y:.1f} {x1:.1f},{y + r:.1f} V{y + h - r:.1f} '
            f'Q{x1:.1f},{y + h:.1f} {x1 - r:.1f},{y + h:.1f} H{x0:.1f} Z')


def vbar(x, y0, length, w, r=4):
    """Vertical bar standing on y0, 4px rounded top."""
    if length <= 0.5:
        return ''
    r = min(r, length, w / 2)
    y1 = y0 - length
    return (f'M{x:.1f},{y0:.1f} V{y1 + r:.1f} Q{x:.1f},{y1:.1f} {x + r:.1f},{y1:.1f} H{x + w - r:.1f} '
            f'Q{x + w:.1f},{y1:.1f} {x + w:.1f},{y1 + r:.1f} V{y0:.1f} Z')


def x_grid(t, left, plot_w, top, bottom, ticks, x_max, fmt):
    out = []
    for v in ticks:
        x = left + plot_w * v / x_max
        out.append(f'<line x1="{x:.1f}" y1="{top}" x2="{x:.1f}" y2="{bottom}" stroke="{t["axis"] if v == 0 else t["grid"]}" stroke-width="1"/>')
        out.append(text(t, x, bottom + 18, fmt(v), 11.5, 'ink2', anchor='middle'))
    return out


def legend(t, items, y=74, x=24):
    out = []
    for key, name in items:
        out.append(f'<rect x="{x}" y="{y}" width="12" height="12" rx="2" fill="{t[key]}"/>')
        out.append(text(t, x + 18, y + 10.5, name, 12.5, 'ink2'))
        x += 18 + len(name) * 7 + 22
    return out


def recall_chart(t):
    data = rows('recall.csv')
    left, right, top, row_h, bar_h = 220, 70, 80, 40, 20
    plot_w = W - left - right
    bottom = top + row_h * len(data)
    body = x_grid(t, left, plot_w, top - 6, bottom, (0, 25, 50, 75, 100), 100, lambda v: f'{v}%')
    color = {'builtin': 'builtin', 'better': 'better', 'full': 'neutral'}
    for i, r in enumerate(data):
        y = top + i * row_h + (row_h - bar_h) / 2
        v = float(r['recall_pct'])
        body.append(text(t, left - 12, y + 14.5, r['label'], 12.5, 'ink', 600 if r['variant'] == 'better' else 400, 'end'))
        body.append(f'<path d="{hbar(left, y, plot_w * v / 100, bar_h)}" fill="{t[color[r["variant"]]]}"/>')
        body.append(text(t, left + plot_w * v / 100 + 8, y + 14.5, f'{v:.0f}%', 12.5, 'ink', 600))
    desc = '; '.join(f"{r['label']}: {r['recall_pct']}%" for r in data)
    return frame(t, bottom + 42, 'What Claude still knows after a compaction',
                 'Share of 576 quiz questions about the session answered right, 12 compactions from my own sessions',
                 body, desc)


def dumbbell_chart(t, name, title, subtitle):
    data = rows(name)
    left, right, top, row_h = 200, 60, 104, 38
    plot_w = W - left - right
    bottom = top + row_h * len(data)
    body = legend(t, (('builtin', 'Built-in compaction'), ('better', 'better-compaction')))
    body += x_grid(t, left, plot_w, top - 8, bottom, (0, 25, 50, 75, 100), 100, lambda v: f'{v}%')
    for i, r in enumerate(data):
        y = top + i * row_h + row_h / 2
        a, b = float(r['builtin_pct']), float(r['better_pct'])
        xa, xb = left + plot_w * a / 100, left + plot_w * b / 100
        body.append(text(t, left - 12, y + 4.5, r['category'], 12.5, 'ink', anchor='end'))
        body.append(f'<line x1="{xa:.1f}" y1="{y:.1f}" x2="{xb:.1f}" y2="{y:.1f}" stroke="{t["axis"]}" stroke-width="2"/>')
        for x, key in ((xa, 'builtin'), (xb, 'better')):
            body.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="6" fill="{t[key]}" stroke="{t["surface"]}" stroke-width="2"/>')
        body.append(text(t, xa - 11, y + 4.5, f'{a:.0f}', 11.5, 'ink2', anchor='end'))
        body.append(text(t, xb + 11, y + 4.5, f'{b:.0f}', 11.5, 'ink', 600))
    desc = '; '.join(f"{r['category']}: built-in {r['builtin_pct']}%, better-compaction {r['better_pct']}%" for r in data)
    return frame(t, bottom + 42, title, subtitle, body, desc)


def size_chart(t):
    data = rows('builtin_sizes.csv')
    left, right, top, plot_h = 56, 24, 104, 200
    plot_w = W - left - right
    x_max, y_max = 110, 30
    base = top + plot_h
    xs = lambda k: left + plot_w * k / x_max
    body = legend(t, (('builtin', 'Built-in compaction, my last 99'), ('better', 'better-compaction, up to 45k')))
    for v in (0, 10, 20, 30):
        y = base - plot_h * v / y_max
        body.append(f'<line x1="{left}" y1="{y:.1f}" x2="{left + plot_w}" y2="{y:.1f}" stroke="{t["axis"] if v == 0 else t["grid"]}" stroke-width="1"/>')
        body.append(text(t, left - 10, y + 4, str(v), 11.5, 'ink2', anchor='end'))
    for k in range(0, 111, 10):
        body.append(text(t, xs(k), base + 18, f'{k}k', 11.5, 'ink2', anchor='middle'))
    for r in data:
        a, b, n = float(r['bin_from_k']), float(r['bin_to_k']), int(r['compactions'])
        if n:
            body.append(f'<path d="{vbar(xs(a) + 1, base, plot_h * n / y_max, xs(b) - xs(a) - 2)}" fill="{t["builtin"]}"/>')
    x45 = xs(45)
    body.append(f'<line x1="{x45:.1f}" y1="{top - 4}" x2="{x45:.1f}" y2="{base}" stroke="{t["better"]}" stroke-width="2"/>')
    body.append(text(t, x45 + 8, top + 10, '45k', 12.5, 'ink', 600))
    body.append(text(t, left, base + 38, 'Tokens left right after the compaction (the conversation part, system prompt and tools not counted)', 11.5, 'ink2'))
    total = sum(int(r['compactions']) for r in data)
    desc = f'{total} built-in compactions: ' + ', '.join(f"{r['bin_from_k']}k to {r['bin_to_k']}k: {r['compactions']}" for r in data if int(r['compactions'])) + '. better-compaction: up to 45k.'
    return frame(t, base + 56, 'How much is left after a compaction',
                 'Number of compactions by size. The built-in one varies a lot, median 26k', body, desc)


def time_chart(t):
    data = rows('compaction_time.csv')
    left, right, top, row_h = 250, 40, 80, 44
    plot_w = W - left - right
    bottom = top + row_h * len(data)
    x_max = 300
    plot_w -= 50
    xs = lambda v: left + plot_w * v / x_max
    body = x_grid(t, left, plot_w, top - 6, bottom, (0, 60, 120, 180, 240, 300), x_max, lambda v: f'{v} s')
    for i, r in enumerate(data):
        y = top + i * row_h + row_h / 2
        col = t[r['color']]
        lo, q1, med, q3, hi = (float(r[k]) for k in ('min_s', 'p25_s', 'median_s', 'p75_s', 'max_s'))
        body.append(text(t, left - 12, y - 2, r['label'], 12.5, 'ink', anchor='end'))
        body.append(text(t, left - 12, y + 13, r['note'], 11.5, 'ink2', anchor='end'))
        body.append(f'<line x1="{xs(lo):.1f}" y1="{y:.1f}" x2="{xs(hi):.1f}" y2="{y:.1f}" stroke="{col}" stroke-width="2"/>')
        if q3 > q1:
            body.append(f'<rect x="{xs(q1):.1f}" y="{y - 7:.1f}" width="{xs(q3) - xs(q1):.1f}" height="14" rx="4" fill="{col}"/>')
        body.append(f'<circle cx="{xs(med):.1f}" cy="{y:.1f}" r="6" fill="{t["surface"]}" stroke="{col}" stroke-width="3"/>')
        body.append(text(t, max(xs(hi), xs(q3)) + 10, y + 4.5, f'{med:.0f} s', 12.5, 'ink', 600))
        body.append(text(t, max(xs(hi), xs(q3)) + 10, y + 19, f'worst {hi:.0f} s', 11.5, 'ink2'))
    body.append(text(t, left, bottom + 38, 'The dot is the median, the thick part the middle half, the line goes from fastest to slowest', 11.5, 'ink2'))
    desc = '; '.join(f"{r['label']} ({r['note']}): median {r['median_s']} s, from {r['min_s']} to {r['max_s']} s" for r in data)
    return frame(t, bottom + 56, 'How long a compaction takes', 'Seconds from the start of the compaction until you can go on', body, desc)


def cost_table():
    a = {r['name']: float(r['value']) for r in rows('cost_assumptions.csv')}
    point, first, extra = a['auto_compact_point'], a['first_call_after_builtin'], a['extra_after_compaction']
    calls, cached = a['calls_per_cycle'], a['cached_prefix']
    read, write, out = a['price_cache_read'] / 1e6, a['price_cache_write'] / 1e6, a['price_output'] / 1e6
    work = point - first  # context growth per built-in cycle: one stretch of work

    def cycle(start, summaries, per_compaction):
        n = work / (point - start)  # compactions per stretch of work
        return {'reads': calls * (start + point) / 2 * read, 'writes': work * write + n * (start - cached) * write,
                'output': a['output_per_cycle'] * out, 'compaction': n * per_compaction, 'summaries': summaries, 'n': n}

    total = lambda c: sum(v for k, v in c.items() if k != 'n')
    base = cycle(first, 0.0, a['core_summary_usd'])
    variants = [
        ('sonnet-skip', 'Default (Sonnet summaries)', a['summaries_sonnet_usd'], a['tail_core_usd'], a['recall_sonnet_pct']),
        ('sonnet', 'Sonnet, full built-in summary kept', a['summaries_sonnet_usd'], a['core_summary_usd'], a['recall_sonnet_pct']),
        ('haiku', 'Haiku summaries', a['summaries_haiku_usd'], a['tail_core_usd'], a['recall_haiku_pct']),
        ('script', 'Script summaries (no model)', 0.0, a['tail_core_usd'], a['recall_script_pct']),
    ]
    out_rows = []
    for key, label, summ, per_comp, recall in variants:
        c = cycle(first + extra, summ, per_comp)
        d = total(c) - total(base)
        out_rows.append({'variant': key, 'label': label, 'builtin_usd': f'{total(base):.2f}', 'extra_usd': f'{d:.2f}',
                         'extra_pct': f'{100 * d / total(base):.1f}', 'recall_pct': f'{recall:.1f}',
                         'compactions_per_stretch': f'{c["n"]:.3f}'})
    with open(os.path.join(DATA, 'cost.csv'), 'w', encoding='utf-8', newline='') as f:
        wr = csv.DictWriter(f, fieldnames=list(out_rows[0].keys()))
        wr.writeheader()
        wr.writerows(out_rows)
    return out_rows


def cost_chart(t, table):
    left, right, top, row_h, bar_h = 250, 130, 80, 44, 20
    plot_w = W - left - right
    bottom = top + row_h * len(table)
    x_max = 1.5
    body = x_grid(t, left, plot_w, top - 6, bottom, (0, 0.5, 1.0, 1.5), x_max, lambda v: f'+${v:.2f}')
    for i, r in enumerate(table):
        y = top + i * row_h + (row_h - bar_h) / 2
        v = float(r['extra_usd'])
        body.append(text(t, left - 12, y + 8, r['label'], 12.5, 'ink', anchor='end'))
        body.append(text(t, left - 12, y + 23, f"recall {float(r['recall_pct']):.1f}%", 11.5, 'ink2', anchor='end'))
        body.append(f'<path d="{hbar(left, y, plot_w * v / x_max, bar_h)}" fill="{t["better"]}"/>')
        body.append(text(t, left + plot_w * v / x_max + 8, y + 14.5, f'+${v:.2f} (+{float(r["extra_pct"]):.0f}%)', 12.5, 'ink', 600))
    base = float(table[0]['builtin_usd'])
    desc = '; '.join(f"{r['label']}: +${r['extra_usd']} (+{r['extra_pct']}%), recall {r['recall_pct']}%" for r in table)
    return frame(t, bottom + 42, 'Extra usage compared with built-in compaction',
                 f'Per stretch of work between two compactions, Opus 5.5 list prices, built-in costs about ${base:.2f}', body, desc)


def main():
    table = cost_table()
    for mode, t in THEMES.items():
        charts = {
            'recall': recall_chart(t),
            'by-type': dumbbell_chart(t, 'by_type.csv', 'Recall by kind of question',
                                      'Same 576 questions, split by what they ask about'),
            'by-age': dumbbell_chart(t, 'by_age.csv', 'Recall by how old the info is',
                                     'Thirds of the stretch just compacted, and stretches compacted once or twice before'),
            'size': size_chart(t),
            'time': time_chart(t),
            'cost': cost_chart(t, table),
        }
        for name, svg in charts.items():
            with open(os.path.join(HERE, f'{name}-{mode}.svg'), 'w', encoding='utf-8') as f:
                f.write(svg)
    for r in table:
        print(r)


if __name__ == '__main__':
    main()
