import datetime,json,os,pathlib,subprocess,sys,time
base=pathlib.Path('/workspace/scratch/988189d51dc5/work');repo=base/'BlobBus-unlib';out=base/'verification'
name=sys.argv[1];cmd=sys.argv[2:];started=datetime.datetime.now(datetime.timezone.utc).isoformat();tic=time.monotonic()
record={'name':name,'command':cmd,'startedAt':started,'commit':subprocess.check_output(['git','rev-parse','HEAD'],cwd=repo,text=True).strip(),'nextBuildId':(repo/'apps/dashboard/web/.next/BUILD_ID').read_text().strip()}
with (out/(name+'.log')).open('w') as log:
 code=subprocess.run(cmd,cwd=repo,stdout=log,stderr=subprocess.STDOUT).returncode
record.update(exitCode=code,status='PASS' if code==0 else 'FAIL',durationSeconds=round(time.monotonic()-tic,3),log=name+'.log')
(out/(name+'.check.json')).write_text(json.dumps(record,indent=2)+'\n');print(json.dumps(record));sys.exit(code)
