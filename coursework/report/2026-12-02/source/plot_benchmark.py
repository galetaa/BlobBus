"""Draw exact paired main-v4 results; historical results retain their provenance."""
import hashlib
import json
import os
from fractions import Fraction
from pathlib import Path
import statistics

import matplotlib
matplotlib.use('Agg')
from matplotlib import pyplot as plt, font_manager
from build_report import REPO

ROOT = Path(__file__).resolve().parent
SOURCE = 'infra/evidence/main-research-2026-11-30/campaigns/release-v4/reports/1e1b3757ca8a8e2938a1544bb8a1be67ed33da609c974d689a48bb3b22e51ea5.json'
EXPECTED = '1e1b3757ca8a8e2938a1544bb8a1be67ed33da609c974d689a48bb3b22e51ea5'
data = (REPO / SOURCE).read_bytes()
assert hashlib.sha256(data).hexdigest() == EXPECTED
report = json.loads(data)
cell = report['core'][0]
assert cell['cell'] == 'W1-01/pseudorandom/medium'
contrast = cell['contrasts']['default:blobbus_v1-minus-edf_drr_auto_v1']

def fraction(value):
    return Fraction(int(value['numerator']), int(value['denominator']))

samples = sorted(contrast['samples'], key=lambda row: row['seed'])
seeds = [row['seed'] for row in samples]
values = [fraction(row['delta']['steadyConditionalP95Ms']) / 1000 for row in samples]
metric = contrast['intervals']['steadyConditionalP95Ms']
median = fraction(metric['medianPairedDifference']) / 1000
low, high = [fraction(v) / 1000 for v in metric['percentile95']]
assert seeds == list(range(2001, 2021))
assert statistics.median(values) == median == Fraction(-62311, 2000)
assert contrast['intervals']['wholeRunFinalCostWeiAtEqualCoverage']['definedPairs'] == 0

font_dir = os.environ.get('BLOBBUS_REPORT_FONT_DIR')
if font_dir:
    for path in Path(font_dir).iterdir():
        if path.suffix.lower() == '.ttf':
            font_manager.fontManager.addfont(str(path))
font_manager.findfont('Times New Roman', fallback_to_default=False)
plt.rcParams.update({'font.family': 'Times New Roman', 'font.size': 11,
                     'axes.labelsize': 11, 'legend.fontsize': 10})
fig, ax = plt.subplots(figsize=(6.3, 4.25), layout='constrained')
ax.axhspan(float(low), float(high), color='#dce6ec', alpha=1,
           label='95 % bootstrap-интервал медианы')
ax.axhline(float(median), color='#365d77', linewidth=1.5, linestyle='--',
           label='Медиана парных разностей: −31,1555 с')
ax.scatter(seeds, [float(v) for v in values], color='#203f55', s=28,
           edgecolor='white', linewidth=.5, zorder=3, label='Разность в одном seed')
ax.set_xticks(seeds[::2], [str(s) for s in seeds[::2]])
ax.set_xlim(2000.4, 2020.6)
ax.set_ylim(min(float(v) for v in values)-1.2, max(float(v) for v in values)+1.2)
ax.set_xlabel('Held-out seed')
ax.set_ylabel('p95(B7) − p95(B5), с')
ax.spines[['top','right']].set_visible(False)
ax.grid(axis='y', color='#dce0e4', linewidth=.5)
ax.set_axisbelow(True)
ax.legend(loc='lower left', bbox_to_anchor=(0, 1.01), frameon=False,
          handlelength=2.2, borderaxespad=0)
fig.savefig(ROOT / 'figures/benchmark_chart.png', dpi=250, facecolor='white')
fig.savefig(ROOT / 'figures/benchmark_chart.svg', facecolor='white')
metadata = {
    'schema': 'blobbus-course-report-main-chart-v1',
    'sourceDate': '2026-11-30',
    'source': 'SIMULATED_EXOGENOUS',
    'runtimeSha256': 'e483017511adf396b09bcf7a7f1cddc420789d121301b5dced01fdf1c4bd9e92',
    'cells': [{'file': SOURCE, 'sha256': EXPECTED, 'cell': cell['cell']}],
    'contrast': 'default:blobbus_v1-minus-edf_drr_auto_v1',
    'metric': 'steadyConditionalP95Ms',
    'units': 'seconds',
    'pairs': len(samples),
    'medianPairedDifferenceSeconds': str(median),
    'bootstrap95Seconds': [str(low), str(high)],
    'financialDefinedPairs': 0,
    'sourceSamples': [{'seed': s, 'differenceSeconds': str(v)} for s,v in zip(seeds,values)],
    'limitations': ['Conditional accepted-to-RPC metric; not finality latency.',
                    'One of 150 core cells; full G7 remains open.',
                    'All financial outcomes unresolved; no saving estimate.'],
}
(ROOT / 'benchmark_chart_evidence.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2))
print(json.dumps({'verified_source': EXPECTED, 'pairs': len(samples), 'median_seconds': str(median)}))
