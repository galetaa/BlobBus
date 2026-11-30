import hashlib
import json
from pathlib import Path
from decimal import Decimal, ROUND_HALF_UP
from build_report import REPO
import matplotlib
matplotlib.use('Agg')
from matplotlib import pyplot as plt, font_manager
import numpy as np

ROOT=Path(__file__).resolve().parent
data=json.loads((ROOT/'benchmark_chart_evidence.json').read_text())
for cell in data['cells']:
    assert hashlib.sha256((REPO/cell['file']).read_bytes()).hexdigest()==cell['sha256']
font_manager.findfont('Times New Roman',fallback_to_default=False)
plt.rcParams.update({'font.family':'Times New Roman','font.size':12,'axes.titlesize':12,'axes.labelsize':12,'legend.fontsize':11})
fig,ax=plt.subplots(figsize=(6.25,3.4),layout='constrained')
x=np.arange(3);w=.31
a=[c['medianP95Seconds']['B5'] for c in data['cells']]
b=[c['medianP95Seconds']['B7'] for c in data['cells']]
r1=ax.bar(x-w/2,a,w,label='B5: EDF/DRR auto',color='#a7afb8',edgecolor='#48515a',linewidth=.6)
r2=ax.bar(x+w/2,b,w,label='B7: BlobBus',color='#365d77',edgecolor='#29485e',linewidth=.6)
for bars in [r1,r2]:
    for r in bars:
        label=str(Decimal(str(r.get_height())).quantize(Decimal('0.01'),rounding=ROUND_HALF_UP)).replace('.',',')
        ax.text(r.get_x()+r.get_width()/2,r.get_height()+1.3,label,ha='center',va='bottom',fontsize=11)
ax.set_xticks(x,['low','medium','high']);ax.set_xlabel('Уровень fee trace')
ax.set_ylabel('Медиана p95 отправки, с');ax.set_ylim(0,72)
ax.spines[['top','right']].set_visible(False)
ax.set_axisbelow(True);ax.grid(axis='y',color='#dce0e4',linewidth=.5)
ax.legend(loc='upper center',ncols=2,frameon=False,bbox_to_anchor=(.5,1.13))
fig.savefig(ROOT/'figures'/'benchmark_chart.png',dpi=250,facecolor='white')
fig.savefig(ROOT/'figures'/'benchmark_chart.svg',facecolor='white')
print('Verified 3 source checksums; chart exported')
