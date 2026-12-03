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
