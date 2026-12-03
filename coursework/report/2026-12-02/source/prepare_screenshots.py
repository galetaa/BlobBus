"""Register original browser captures and document-only crop rectangles."""
from pathlib import Path
import hashlib
import json
from PIL import Image
from build_report import REPO
ROOT=Path(__file__).resolve().parent
BASE='infra/evidence/main-patch-review-2026-12-02/screenshots'
V=REPO/BASE
RELEASE='5b06fb32988fbd71d775a267f1e06cb251fd9619'
shots={}
def add(name,relative,route,scenario,crop=None,width=None,maxh=None,source='REAL_BFF_SQLITE_POSTGRES_SYNTHETIC_DATA'):
    path=V/relative
    if not path.exists():
        print('Pending capture:',name,relative)
        return
    im=Image.open(path)
    entry={'path':str(path),'evidence_path':BASE+'/'+relative,'route':route,'scenario':scenario,'source':source,'releaseCommit':RELEASE,'browser':'Chromium headless-shell 145.0.7632.6','capturedAt':'2026-12-02','provenanceLabel':'02.12.2026 / main 5b06fb3','sha256':hashlib.sha256(path.read_bytes()).hexdigest(),'pixels':list(im.size)}
    if crop:entry['crop_px']=crop
    if width:entry['width_cm']=width
    if maxh:entry['max_height_cm']=maxh
    shots[name]=entry
add('setup','setup/first-admin.png','/jobs — первый запуск','Создание первого owner без ранее созданных пользователей',[365,25,1000,930],maxh=19.8,source='REAL_POSTGRES_BFF_CHROMIUM')
add('login','jobs/sc-001-login.png','/jobs — вход','SC-001',[455,140,910,610],width=11.8)
add('users','jobs/sc-002-users.png','/users','SC-002',[250,100,1335,380])
add('user_create','jobs/sc-003-new-account.png','/users — новая запись','SC-003',[255,160,995,1100],maxh=19.8)
add('profile','jobs/sc-007-profile.png','/profile','SC-007',[255,160,995,710])
add('jobs_list','jobs/sc-008-jobs.png','/jobs','SC-008')
add('job_new','jobs/sc-009-new-draft.png','/jobs/new','SC-009',[255,105,1025,1200],maxh=19.8)
add('job_saved','jobs/sc-011-reread.png','/jobs/:draftId','SC-011',[255,355,995,800])
add('job_edit','jobs/sc-013-reread.png','/jobs/:draftId','SC-013',[250,100,1335,800])
add('job_delete','jobs/sc-014-delete-review.png','/jobs/:draftId — удаление','SC-014',[285,715,965,1005])
add('job_deleted','jobs/sc-015-absent-after-restart.png','/jobs','SC-015',[255,200,1335,785])
add('job_publish','jobs/sc-016-publication.png','/jobs/:draftId — публикация','SC-016',[285,715,965,1265])
add('job_published','jobs/sc-017-published.png','/jobs/:draftId','SC-017',[285,1070,965,1415])
add('job_delivery','jobs/job-stages-panel.png','/jobs/:draftId — журнал','Журнал передачи: текущая промежуточная стадия')
add('job_finality','jobs-guards/job-waiting-for-finality-panel.png','/jobs/:draftId — журнал','Воспроизведение сохранённого наблюдения reader в UI-тесте',source='RECORDED_READER_OBSERVATION_REPLAY')
shots['job_finality'].update({'liveNetworkObservation':False,'capturedAt':'2026-12-02T02:17:42.912Z','provenanceLabel':'02.12.2026 / main 5b06fb3 / UI replay','provenanceFile':BASE+'/jobs-guards/job-waiting-for-finality-provenance.json'})
add('streams','course/reader/SC-020.png','/events/lane/:laneId','SC-020',[10,62,350,800],width=8.0,maxh=17.3,source='REAL_BFF_POSTGRES_CONTROLLED_READER_FIXTURE')
add('policy','course/policy/SC-021.png','/streams/policy?version=2','SC-021',[10,305,350,800],width=10.0,source='REAL_BFF_POSTGRES_CONTROLLED_POLICY_FIXTURE')
add('runtime','policy/runtime-review.png','/streams/policy — управление','Подтверждение возобновления отправки',[19,40,341,760],width=9.0,maxh=19.0,source='REAL_BFF_POSTGRES_CONTROLLED_POLICY_FIXTURE')
add('events','reader/search-event.png','/events','Результат поиска события',width=8.0,maxh=19.0,source='REAL_BFF_POSTGRES_CONTROLLED_READER_FIXTURE')
add('event_detail','course/reader/SC-024.png','/events/publication/:publicationId','SC-024',width=8.5,maxh=18.8,source='REAL_BFF_POSTGRES_CONTROLLED_READER_FIXTURE')
add('event_problem','course/reader/SC-025.png','/events/lane/:laneId','SC-025',[10,340,350,735],width=10.0,maxh=18.8,source='REAL_BFF_POSTGRES_CONTROLLED_READER_FIXTURE')
add('recovery','course/reader/SC-026.png','/events/publication/:publicationId — retrieval','SC-026',[0,0,360,789],width=8.5,maxh=18.8,source='REAL_BFF_POSTGRES_CONTROLLED_READER_FIXTURE')
add('delivery_retry','reader/delivery-replay.png','/deliveries/:subscriptionId','Квитанция повтора из DLQ',[10,390,350,1260],width=8.0,maxh=19.0,source='REAL_BFF_POSTGRES_CONTROLLED_READER_FIXTURE')
add('workspace','cloud/SC-027.png','/profile — профиль пространства','SC-027',[255,80,995,725],source='REAL_TLS_POSTGRES_TWO_BROWSER_CONTEXTS')
add('workspace_edit','cloud/SC-028.png','/workspaces — представления','SC-028',[255,160,995,645],source='REAL_TLS_POSTGRES_TWO_BROWSER_CONTEXTS')
add('workspace_conflict','cloud/SC-030.png','/profile — конфликт revision','SC-030',width=8.5,maxh=18.8,source='REAL_TLS_POSTGRES_TWO_BROWSER_CONTEXTS')
add('workspace_outage','cloud/SC-031.png','/profile — общая БД недоступна','SC-031',[285,135,965,695],source='REAL_TLS_POSTGRES_CONTROLLED_OUTAGE')
add('benchmark_lab','jobs/research-workspace-desktop-full.png','/benchmarks','Общий экран исследования',[0,0,1366,500],source='REAL_BFF_POSTGRES_MODEL_UI')
add('research_design','jobs/research-catalog-desktop.png','/benchmarks/research','Выбор вопроса и фактора',[255,570,995,1195],source='REAL_BFF_POSTGRES_MODEL_UI')
add('benchmark_preflight','course/jobs/SC-033.png','/benchmarks — проверка','SC-033',[255,0,995,768],source='REAL_BFF_POSTGRES_SIMULATED_EXOGENOUS')
add('benchmark_progress','course/jobs/SC-034.png','/benchmarks/:runId','SC-034',[255,350,995,725],source='REAL_BFF_POSTGRES_SIMULATED_EXOGENOUS')
add('benchmark_result','research/research-result-desktop.png','/benchmarks/research/:runId','Независимое воспроизведение',[255,212,995,780],source='REAL_BFF_POSTGRES_DETACHED_MODEL_REPLAY')
add('benchmark_compare','course/jobs/SC-036.png','/benchmarks/:runId','SC-036',[255,20,1335,690],source='REAL_BFF_POSTGRES_SIMULATED_EXOGENOUS')
add('benchmark_export','jobs/research-zip-mobile.png','/benchmarks/:runId — экспорт','SC-037',width=8.0,maxh=19.0,source='REAL_BFF_POSTGRES_SIMULATED_EXOGENOUS')
add('mobile','jobs/jobs-mobile.png','/jobs','SC-038',width=8.5,maxh=18.9)
add('validation','course/jobs/SC-039.png','/jobs/new','SC-039',[285,255,995,500])
live=REPO/'infra/evidence/main-integration-2026-12-02/admission-receipt.png'
shots['live_receipt']={'path':str(live),'evidence_path':str(live.relative_to(REPO)),'route':'/jobs/:draftId — admission','scenario':'Browser-to-consumer live Electra','source':'USER_SUPPLIED_LIVE_ELECTRA_BROWSER_CAPTURE','releaseCommit':None,'capturedAt':'2026-12-02','provenanceLabel':'02.12.2026 / приложенный live-прогон','sha256':hashlib.sha256(live.read_bytes()).hexdigest(),'pixels':list(Image.open(live).size),'width_cm':15.5,'max_height_cm':12.5}
assert shots['live_receipt']['sha256']=='7c6ae9b7471c221d1dd31db765ab4dd29ffc73f3f69069ad7fdfd8b3d0dca365'
for name,entry in shots.items():
    p=Path(entry['path'])
    assert p.is_file()
    if entry.get('crop_px'):
        l,t,r,b=entry['crop_px'];w,h=entry['pixels']
        if not (0<=l<r<=w and 0<=t<b<=h):raise ValueError((name,entry['crop_px'],entry['pixels']))
(ROOT/'screenshots.json').write_text(json.dumps(shots,ensure_ascii=False,indent=2))
print(f'{len(shots)} captures registered')
