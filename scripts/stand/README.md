# Проверка локального рабочего каталога

Для инженерного прогона используйте существующий приватный каталог с подкаталогами `study` и `environment`. Владелец всех трёх каталогов — текущий пользователь. Чтобы посмотреть оценки и доступное место, выполните из корня репозитория

```bash
python3 -B scripts/stand/plan_preflight.py --workspace /путь/к/.blobbus-stand
```

Команда читает поставленный план R1 и проверяет SHA-256 его исходных байтов. В нём 5024 группы. Поле `logicalOutputEstimateBytes` содержит историческую оценку суммарного объёма результатов. Поле `filesystemPools[].physicalFreeBytes` показывает доступное сейчас место на каждой файловой системе. Два каталога на общей файловой системе дают одну строку со свободным местом.

До измерения пилотов `retainedCompactForecastBytes` и `nextUnitPeakBytes` имеют значение `null`. `READY_ENGINEERING` означает, что каталоги доступны для инженерной работы. Команда выполняет только чтение. Для подробной карты путей используйте `python3 -B scripts/stand/storage_inventory.py --workspace /путь/к/.blobbus-stand`.

## Repeatable engineering preflight

Run from the clean candidate checkout. Pick an operator-owned directory for the workspace and a new label per commit. On the local BlobBus machine, the workspace is in the coursework working directory.

```bash
ws=../BlobBus/.blobbus-stand
python3 -B scripts/stand/engineering.py init --workspace "$ws" --run-label engineering-01
python3 -B scripts/stand/engineering.py run --workspace "$ws" --run-label engineering-01 --max-units 1
python3 -B scripts/stand/engineering.py status --workspace "$ws" --run-label engineering-01
python3 -B scripts/stand/engineering.py run --workspace "$ws" --run-label engineering-01
python3 -B scripts/stand/engineering.py verify --workspace "$ws" --run-label engineering-01
```

The engineering preflight creates private study and environment directories on demand. It records the candidate commit, each command, exit code, output, timestamps and digest in `study/<label>/engineering.sqlite`. A repeat run skips successful checks and keeps previous failures and interrupted attempts. The checks cover frozen inputs, specification consistency, workspace storage and the pinned research plan. `PREFLIGHT_CHECKED` describes these four local checks. The scientific simulation, live-network acceptance and storage capacity pilots have separate requirements in the stand specification.

## Full simulation

From the repository root, use `make run` to start the full 5024-group simulation in the background. The first launch builds and captures the runtime and records the plan SHA-256. Subsequent launches use that same capture. Closing the terminal leaves the worker running.

| Command | Effect |
| --- | --- |
| `make run` | Start or resume the campaign. Repeating the command while it runs shows its status. |
| `make run-status` | Show verified groups, the next unverified group, its progress and whether a worker is active. |
| `make stop` | Request a checkpoint and wait for the worker to release its lock. If the command reports `PAUSING`, use `make run-status` to check when the pause finishes. |
| `make demo-stop` | Stop the dashboard and demo services independently of the campaign. |

A verified group has a receipt after independent replay. Within an unfinished group the runner saves its simulation position and output journals. A pause during verification may require repeating that verification. Repeating `make run` keeps existing results and resumes the same plan.

The default location is `.blobbus-stand` next to the repository's shared Git directory. On this machine it is in the BlobBus working directory. Plans, runs, receipts and the worker log are under `study/full-r1`; the captured code and fixtures are under `environment/full-r1-runtime`. The capture uses the installed Node dependencies on this machine. Keep those dependencies and both storage directories across pauses. A custom root can be selected with `STAND_WORKSPACE=/absolute/path` on all three campaign commands.

Disk space is allocated as results arrive. The worker checks space for the next group and its replay, and monitors free space during execution with a 2 GiB floor. If storage stops the campaign, free space on the workspace filesystem before resuming. Counts and durations refer to the local simulation.

By default, `make run-status` prints a terminal summary. Use `make run-status FORMAT=json` for the detailed machine-readable output. Read `overallPercent` as the percentage of planned groups with an independent verification receipt. Each group counts once, even though their runtimes vary. `stage.percent` uses only the current plan section, identified by `kind` and `split`. For example, core training has 750 groups. Use `watch -n 5 make run-status` for a live view.

Within a group, `phaseProgress.modelTimePercent` tracks the frozen model clock through the generation or drain window. The operation is `RUN` for the original simulation and `VERIFY` for its independent replay. When paused within a run, the percentage uses the durable checkpoint. Writing, auditing and finalizing have no measured phase percentage.

`speed.offeredEventsPerSecond` measures generated events per wall-clock second over up to 30 seconds in the same generator invocation. The output includes the measured interval and sample time. `speed.verifiedGroupsLastHour` counts newly published group receipts in the previous 60 minutes, including any pauses within that hour.

`Group time left (est.)` includes the remaining run and independent verification. `Campaign left (est.)` sums the current group and all remaining groups assuming continuous execution. Both use wall-clock run and verification durations from up to five recent timed receipts per workload, preset and experiment. The current estimate accounts for time already spent in the active phase and uses the model clock as an approximation of progress within a resumed simulation. A verification restarted after a pause needs a full replay. A phase exceeding its estimate is flagged.

For unseen profiles, durations are scaled by the frozen plan’s estimated output bytes relative to the nearest observed profile, preferring the same scenario. The display counts these extrapolated groups. Pauses, resource outages, training selection and final report generation are outside the timing model. JSON durations are in seconds under `eta`.
