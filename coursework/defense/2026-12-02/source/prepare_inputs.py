#!/usr/bin/env python3
"""Freeze real screenshots and declared main verification evidence for the deck."""
import argparse,hashlib,json,re,shutil
from pathlib import Path
from PIL import Image

parser=argparse.ArgumentParser()
parser.add_argument('repository',type=Path)
args=parser.parse_args()
repo=args.repository.resolve()
source=Path(__file__).resolve().parent
evidence=source/'evidence'
assets=source/'assets'
evidence.mkdir(exist_ok=True)
assets.mkdir(exist_ok=True)
review=repo/'infra/evidence/main-patch-review-2026-12-02'
commit='5b06fb32988fbd71d775a267f1e06cb251fd9619'
sha=lambda p: hashlib.sha256(p.read_bytes()).hexdigest()

suites=['build','lint','typecheck','docs','unit','integration','contracts','protocol-vectors',
        'setup-browser','jobs-headless','cloud-browser','policy-browser','reader-browser',
        'research-browser','jobs-finality-guards','setup-lost-response','cloud-rls']
records=[]
(evidence/'fresh-checks').mkdir(exist_ok=True)
for name in suites:
    meta=review/'checks'/f'{name}.json'
    result=json.loads(meta.read_text())
    if result['status']!='PASS' or result['exitCode']!=0 or result['sourceCommit']!=commit:
        raise ValueError(f'Unexpected current evidence: {name}')
    log=review/result['log']
    shutil.copy2(meta,evidence/'fresh-checks'/meta.name)
    shutil.copy2(log,evidence/'fresh-checks'/log.name)
    records.append({'name':name,'status':'PASS','exitCode':0,'sourceCommit':commit,
      'command':result['command'],'startedAt':result['startedAt'],'finishedAt':result['finishedAt'],
      'metadataSha256':sha(meta),'logSha256':sha(log),
      'sourceMetadata':str(meta.relative_to(repo)),'sourceLog':str(log.relative_to(repo)),
      'trackedChangedFiles':result.get('trackedChangedFiles',[])})
unit=(review/'checks/unit.log').read_text()
integration=(review/'checks/integration.log').read_text()
contracts=(review/'checks/contracts.log').read_text()
counts={'nodeUnit':sum(map(int,re.findall(r'# pass (\d+)',unit))),
        'pythonUnit':sum(map(int,re.findall(r'Ran (\d+) tests',unit))),
        'nodeIntegration':sum(map(int,re.findall(r'# pass (\d+)',integration))),
        'foundry':int(re.search(r': (\d+) tests passed, 0 failed',contracts)[1]),
        'successfulBrowserInvocations':8,'distinctBrowserScenarios':7,'additionalJobsGuardSuite':1}
if counts!={'nodeUnit':232,'pythonUnit':30,'nodeIntegration':50,'foundry':6,
            'successfulBrowserInvocations':8,'distinctBrowserScenarios':7,'additionalJobsGuardSuite':1}:
    raise ValueError(f'Count drift: {counts}')
previous=review/'checks/jobs-browser.json'
shutil.copy2(previous,evidence/'fresh-checks'/previous.name)
shutil.copy2(review/'checks/jobs-browser.log',evidence/'fresh-checks/jobs-browser.log')
verification={
  'schema':'blobbus.presentation.verification.v1','complete':True,
  'finalCodeCommit':commit,'origin':'OBSERVED_IN_CURRENT_WORKSPACE',
  'regressionTestCommit':'9876ce84375af2b8395cf9133e2bdffa6cfe8072',
  'scope':'These listed checks and screenshots; not full R1 acceptance.',
  'counts':counts,'checks':records,
  'preservedEarlierAttempt':{'name':'jobs-browser','status':json.loads(previous.read_text())['status'],
      'reason':'Full Chromium could not initialize platform AF_UNIX sockets before page load. The official same-version headless shell completed the browser suite.',
      'successfulReplacement':'jobs-headless'},
  'runtime':{'node':'22.21.1','pnpm':'10.18.3','postgres':'17.12','chromium':'145.0.7632.6',
      'browserFlavor':'official chrome-headless-shell','postgresTestTransport':'loopback TCP/SCRAM'},
  'notRerunHere':['private Electra full delivery','stale-sender live-network recovery','physical two-machine deployment','complete G6/G7'],
  'notes':[
    'Текущая проверка на исходном приложении main 5b06fb3: 232 Node.js unit, 30 Python unit, 50 integration и 6 Foundry tests; все перечисленные suite metadata содержат PASS/exitCode 0.',
    'Семь браузерных сценариев и дополнительный повтор Jobs guards (восемь успешных запусков) выполнены официальным Chromium headless-shell 145.0.7632.6 с настоящими BFF, PostgreSQL и SQLite. Первый полный Chromium не инициализировал AF_UNIX до загрузки страницы; этот отказ сохранён отдельно, не скрыт.',
    'Дополнительная Jobs suite имеет только тестовое изменение browser.test.mjs. Она воспроизводит записанное reader observation; снимок ожидания финальности не является новой сетевой публикацией. Код job-delivery.tsx соответствует 5b06fb3.',
  ],
}
(evidence/'final-verification.json').write_text(json.dumps(verification,ensure_ascii=False,indent=2)+'\n')
shutil.copy2(review/'verification.json',evidence/'canonical-main-verification.json')
shutil.copy2(review/'targeted/discovery-regression.log',evidence/'discovery-regression.log')

# Native image crop coordinates select real UI details inside the original
# template's fixed panoramic frames. Original PNG bytes remain unchanged.
aspect2=449.28/131.52
aspect4=330.24/96.96
entries={
 'prepared':('jobs/sc-016-publication.png',(264,132,760,760/aspect2),
   'Черновик перед подтверждением публикации. Реальный BFF/SQLite UI.',False),
 'accepted':('jobs/sc-017-published.png',(292,1080,666,666/aspect2),
   'Команда принята локально, outbox PENDING_SIGNATURE; подпись ещё готовится.',False),
 'draft':('jobs/sc-009-new-draft.png',(296,320,550,550/aspect4),
   'Поля создания нового черновика.',False),
 'confirmation':('jobs/sc-016-publication.png',(310,1110,550,550/aspect4),
   'Причина и кнопка подтверждения публикации.',False),
 'stages':('jobs-guards/job-waiting-for-finality-panel.png',(536,88,502,502/aspect4),
   'Проверка подлинности и ожидание применения. Состояние воспроизведено в UI-тесте.',True),
}
images={}
for key,(rel,rect,alt,replay) in entries.items():
    orig=review/'screenshots'/rel
    name='ui-'+Path(rel).name
    dest=assets/name
    shutil.copy2(orig,dest)
    w,h=Image.open(orig).size
    x,y,rw,rh=rect
    if x<0 or y<0 or x+rw>w or y+rh>h:raise ValueError(f'Invalid crop {key}: {rect} of {w}×{h}')
    crop={'left':x/w,'top':y/h,'right':1-(x+rw)/w,'bottom':1-(y+rh)/h}
    images[key]={'path':'assets/'+name,'sha256':sha(orig),'sourcePath':str(orig.relative_to(repo)),
      'sourceCommit':commit,'applicationCodeCommit':commit,'browser':'145.0.7632.6',
      'origin':'RECORDED_READER_OBSERVATION_REPLAY' if replay else 'LOCAL_CHROMIUM_REAL_BFF_SQLITE_POSTGRES',
      'liveNetworkObservation':False,'fit':'cover','crop':crop,'cropPixels':list(rect),
      'originalSize':[w,h],'alt':alt,'pixelsEdited':False}
manifest={'schema':'blobbus.presentation.screenshots.v1','complete':True,'images':images,
  'note':'All captures are actual application UI. Replay caption is visible on slide 4. Native PPTX cropping only; original PNG bytes and source hashes are retained.'}
(evidence/'screenshots.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n')
for src,dest in [
    (review/'screenshots/jobs-guards/job-waiting-for-finality-provenance.json',evidence/'waiting-for-finality-provenance.json'),
    (review/'screenshots/course/jobs/manifest.json',evidence/'jobs-browser-source-manifest.json')]:
    shutil.copy2(src,dest)

research=repo/'infra/evidence/main-research-2026-11-30'
for src,dest in [('campaigns/release-v4/status.json','historical-core-v4-status.json'),
                 ('campaigns/variants-v4/status.json','historical-variants-v4-status.json'),
                 ('proofs/current-core-check.json','historical-core-v4-audit.json')]:
    shutil.copy2(research/src,evidence/dest)
print(json.dumps({'counts':counts,'screenshots':len(images),'applicationCodeCommit':commit,'complete':True}))
