# Приложение F. Доказательства выполнения курсовой и рабочие чек-листы

**Версия: 1.1.0. Статус: план будущих доказательств.** Перечень связывает полный R1 с критериями ГУАП, отчётом и защитой. На момент подготовки ТЗ приложение не содержит результатов испытаний, снимков работающего продукта, подтверждения подачи или оценки. Пустая запись, заранее присвоенный идентификатор либо хороший макет не означают PASS.

Связанные документы: [22_COURSEWORK_ALIGNMENT.md](../docs/22_COURSEWORK_ALIGNMENT.md), [23_REPORT_AND_DEFENSE.md](../docs/23_REPORT_AND_DEFENSE.md), [16_ACCEPTANCE.md](../docs/16_ACCEPTANCE.md), [24_LOCAL_CRUD_AND_CLOUD.md](../docs/24_LOCAL_CRUD_AND_CLOUD.md). Идентификаторы ниже стабильны; физический путь будущего артефакта заполняется после его появления.

В рабочем дереве появился первый набор фактических кадров по EV-COURSE-011. Для сценариев local CRUD доступны браузерный тест, SQL-проверка после удаления и два независимых восстановления опубликованного задания. Наблюдения и ограничения каждого шага перечислены отдельно от исходного плана. [Индекс кадров и сквозной прогон](../infra/evidence/dashboard.md)

## F.1. Семантика записей

| Статус | Значение | Что запрещено |
| --- | --- | --- |
| PLANNED | Определены предмет, метод и ожидаемый артефакт, работа ещё не выполнена | Представлять запись как фактическое подтверждение |
| NOT_RUN | Испытание/проверка ещё не проводилась | Считать его прошедшим на основании компиляции или чтения кода |
| PASS | Наблюдаемое условие выполнено и доступно проверяющему по evidence | Ставить PASS без digest/release/даты/проверяющего |
| FAIL | Проверка выявила конкретное несоответствие | Скрывать её удалением строки или изменением thresholds задним числом |
| BLOCKED | Испытание невозможно закончить по конкретной внешней/технической причине | Приравнивать к PASS или заменять реальную зависимость mock успехом |
| NOT_DONE | Внешнее действие, например подача/защита, ещё не состоялось | Заполнять предполагаемую дату как фактическую |
| OPTIONAL_NOT_IMPLEMENTED | Необязательная AI-функция отсутствует | Заявлять бонус за использование помощника при разработке |

`N/A` допустим только с обоснованием применимости к действительно опциональному/P2 материалу. Ни один из 12 базовых критериев курсовой нельзя исключить таким способом. Требования полного R1 также сохраняются. Правила базовых критериев и бонусов: [COURSE-2026, с. 20–21].

## F.2. Реестр доказательств

Для каждого EV-COURSE создать фактический evidence record при выполнении работы. В колонке «Артефакт» указан **план**, а не наличие файла в архиве ТЗ.

| ID | Предмет доказательства | Планируемый артефакт / точный наблюдаемый результат | Связь | Исходный статус |
| --- | --- | --- | --- | --- |
| EV-COURSE-001 | Реквизиты и официальный бланк | Course metadata, фактическая форма подразделения, source URL/date, заполненный титульный лист | REQ-COURSE-002, REQ-COURSE-004; T-COURSE-001 | PLANNED |
| EV-COURSE-002 | Структура и навигация отчёта | Финальный DOCX/PDF с девятью элементами, auto TOC и протоколом перехода по его записям | REQ-COURSE-003, REQ-COURSE-005; T-COURSE-001 | PLANNED |
| EV-COURSE-003 | Календарь и тема | Реальное согласование темы, подразделение, слот защиты, точный срок подачи; неизвестное помечено | REQ-COURSE-002; C0 | PLANNED |
| EV-COURSE-004 | Оформление | Style audit, все page renders, список найденных/исправленных дефектов верстки, финальный PDF hash | REQ-COURSE-018; T-COURSE-001 | PLANNED |
| EV-COURSE-005 | Введение | Цель, задачи, актуальность, структура; map задачи→требования→evidence→вывод | REQ-COURSE-006; T-COURSE-002 | PLANNED |
| EV-COURSE-006 | Аналоги и prior art | Матрица минимум трёх программных решений с источниками/commit, разделение прямых/смежных аналогов и собственных claims | REQ-COURSE-007; T-COURSE-003 | PLANNED |
| EV-COURSE-007 | UML | Class и sequence sources, readable SVG/PNG exports, explanatory paragraphs, сверка с фактическим release | REQ-COURSE-008; T-COURSE-004 | PLANNED |
| EV-COURSE-008 | Схемы local/cloud DB | Таблицы полей/типов/ключей/relations, migration hashes, ownership/transaction/access explanation | REQ-COURSE-009; T-COURSE-004 | PLANNED |
| EV-COURSE-009 | Проектирование UI | Design tokens, screen map, rationale палитры/типографики/spacing, desktop/mobile reference views | REQ-COURSE-010; T-COURSE-004, T-COURSE-008 | PLANNED |
| EV-COURSE-010 | Самостоятельная инструкция | Глава 3 со всеми реализованными маршрутами, шагами и результатами; проверка другим читателем | REQ-COURSE-011; T-COURSE-005 | PLANNED |
| EV-COURSE-011 | Screenshot provenance | Индекс SC-001…SC-045 и дополнительных кадров, release/config/role/viewport/step/caption/checksum | REQ-COURSE-014; T-COURSE-005 | PLANNED |
| EV-COURSE-012 | Заключение | Goal-to-result matrix, фактические трудности/решения, ограничения и future work | REQ-COURSE-015; T-COURSE-006 | PLANNED |
| EV-COURSE-013 | Библиография | First-citation order audit, ГОСТ entries, reference map S-ID→report number, работоспособные URLs/DOIs | REQ-COURSE-016; T-COURSE-007 | PLANNED |
| EV-COURSE-014 | Приложение кода | Excerpts из actual commit, paths/symbols/file hashes, local/cloud connections и содержательная логика; redaction audit | REQ-COURSE-017; T-COURSE-007 | PLANNED |
| EV-COURSE-015 | UI quality и responsive | Проверка ноутбука/телефона, keyboard/focus/contrast, form/error/empty/loading states; defects и исправления | REQ-COURSE-010; T-COURSE-008 | NOT_RUN |
| EV-COURSE-016 | Полнота экранов/навигации | Route coverage, последовательность переходов меню/кнопками, refresh/back/forward, screen independence | REQ-COURSE-010, REQ-COURSE-011; T-COURSE-009 | NOT_RUN |
| EV-COURSE-017 | Полный local CRUD | UI create→refresh/read→update→refresh/read→delete→restart/read; draft ID/revision и отсутствие удалённой строки | REQ-COURSE-012; T-COURSE-010 | NOT_RUN |
| EV-COURSE-018 | Неизменность после публикации | Другой draft опубликован; edit/delete отвергнуты; snapshot/outbox/eventId/history не изменились | REQ-COURSE-012; T-COURSE-010 | NOT_RUN |
| EV-COURSE-019 | Реальная cloud DB и два устройства | Sanitized remote deployment reference, record ID, write revision A и прочитанная revision B, browser/device timestamps | REQ-COURSE-013; T-COURSE-011 | NOT_RUN |
| EV-COURSE-020 | Cloud conflict/outage/access | Stale revision отказ, cross-scope запрет, реальная недоступность adapter, отсутствие ложного save success и mock data | REQ-COURSE-013; T-COURSE-011 | NOT_RUN |
| EV-COURSE-021 | Презентация | Исходный файл и export, source/evidence notes к claims, readable figures и release identity | REQ-COURSE-019; T-COURSE-012 | PLANNED |
| EV-COURSE-022 | Runnable стенд | Clean-launch record, config without secrets, actual local/cloud probes, безопасные аккаунты/fixtures, runbook | REQ-COURSE-001, REQ-COURSE-019; T-COURSE-012 | NOT_RUN |
| EV-COURSE-023 | Репетиция | Дата/участники/версия, фактическая длительность, выполненные сценарии, вопросы и устранённые проблемы | REQ-COURSE-019; T-COURSE-012 | NOT_RUN |
| EV-COURSE-024 | Подача и защита | Реальное подтверждение загрузки correct file, дата защиты, фактические замечания и результат преподавателя | REQ-COURSE-002, REQ-COURSE-019; C5 | NOT_DONE |
| EV-COURSE-025 | Видеорезерв | Реальная короткая запись стенда, дата/release/mode, source run; только дополнительный материал | REQ-COURSE-019; T-COURSE-012 | PLANNED |
| EV-COURSE-026 | Полный R1 и research truth | G0–G8, immutable manifests, все восемь presets, raw metrics, replay, uncertainty, negative/failed/blocked results | REQ-COURSE-001, REQ-COURSE-020; T-COURSE-003, T-COURSE-006 | NOT_RUN |
| EV-COURSE-027 | Account lifecycle | Owner создаёт пользователя через форму; новый пользователь входит, меняет пароль по policy, открывает профиль, выходит | REQ-COURSE-011; T-COURSE-005 | NOT_RUN |
| EV-COURSE-028 | Optional обученный AI | Model/provider version, разрешённый input, фактический output, source metrics, ограничения и безопасный отказ | REQ-COURSE-020; optional scenario SC-045 | OPTIONAL_NOT_IMPLEMENTED |
| EV-COURSE-029 | Финальный integrity bundle | File manifest с checksums, release/evidence links, отсутствие секретов, воспроизводимый комплект для проверяющего | REQ-COURSE-001, REQ-COURSE-020; C3 | PLANNED |

Текущий T-COURSE-010 прошёл на чистой сборке `80c0386`. В EV-COURSE-017 зафиксировано чтение после перезапуска процесса producer, в EV-COURSE-018 — отказы изменения и удаления после публикации. Для SC-001…SC-017 доступны точные файлы, подписи, checksum, release и параметры съёмки. [Квитанции EV-COURSE-017/018](../coursework/evidence/local-crud-acceptance.json) · [Индекс кадров](../coursework/evidence/local-crud-screenshots.json) · [Реквизиты и состояние C0](../coursework/evidence/course-metadata.json)

## F.3. Формат evidence record

Будущая реализация может хранить запись в JSON/YAML или таблице с теми же полями. Строки `TO_BE_FILLED` ниже являются примером структуры и не должны остаться в сдаваемом evidence.

```json
{
  "evidenceId": "EV-COURSE-017",
  "status": "NOT_RUN",
  "requirementIds": ["REQ-COURSE-012"],
  "testIds": ["T-COURSE-010"],
  "releaseCommit": "TO_BE_FILLED",
  "buildDigest": "TO_BE_FILLED",
  "configurationHash": "TO_BE_FILLED",
  "environment": "TO_BE_FILLED",
  "fixtureId": "TO_BE_FILLED",
  "capturedAt": null,
  "performedBy": null,
  "reviewedBy": null,
  "observation": null,
  "artifactPaths": [],
  "artifactChecksums": [],
  "limitations": [],
  "defectIds": []
}
```

`capturedAt` — реальное время с UTC offset. Local/cloud/chain time не смешиваются: у сетевой записи могут быть отдельные `acceptedAt`, commit time и block time. `performedBy` и `reviewedBy` могут совпасть только с явной записью факта совмещения, без заявления о независимой экспертизе. Подпись преподавателя/его оценка не генерируется программой.

Для каждого файла сохранить относительный путь внутри evidence bundle и SHA-256. Файлы нельзя тайно заменять под прежним checksum. Повторная проверка создаёт новую attempt/version с сохранением старого FAIL/BLOCKED и причиной исправления. Скриншот не заменяет raw evidence там, где технический gate требует receipt, SQL assertion, metric histogram или benchmark trace.

## F.4. Индекс скриншотов

План путей: `evidence/coursework/screenshots/SC-001-<short-name>.png` и аналогично далее. Это ожидаемые пути **будущего repository**, а не файлы текущего архива ТЗ. Индекс содержит `screenshotId`, `path`, `sha256`, `step`, `role`, `release`, `configHash`, `environment`, `device`, `browser`, `viewport`, `recordId/revision`, `caption`, `reportFigureNumber`, `capturedAt` и `redactionNote`.

| Screenshot ID | Предмет кадра | Обязательный смысл | Исходный статус |
| --- | --- | --- | --- |
| SC-001 | Login | Название среды, labels и начальная форма | PLANNED |
| SC-002 | Owner account management | Фактический доступ к управлению аккаунтами | PLANNED |
| SC-003 | Create user form | Роль/scope и валидные поля без secrets | PLANNED |
| SC-004 | User created | Реальная сохранённая запись пользователя | PLANNED |
| SC-005 | First login | Вход нового пользователя принятой процедурой | PLANNED |
| SC-006 | Password change | Результат изменения без раскрытия значений | PLANNED |
| SC-007 | Profile and logout | Собственный профиль, разрешённое действие выхода | PLANNED |
| SC-008 | Jobs navigation | Рабочий экран списка, доступный через меню | PLANNED |
| SC-009 | New draft form | Поля, ограничения, action create | PLANNED |
| SC-010 | Draft created | Persisted draft ID/revision и данные | PLANNED |
| SC-011 | Draft read after refresh | Данные получены сервером после новой загрузки | PLANNED |
| SC-012 | Draft update | Разрешённое изменение и новая revision | PLANNED |
| SC-013 | Draft reread | Подтверждённое сохранённое изменение | PLANNED |
| SC-014 | Draft delete | Осмысленное подтверждение удаления mutable entity | PLANNED |
| SC-015 | Deleted draft absent | Отсутствие записи после refresh/restart | PLANNED |
| SC-016 | Publication preview | Отдельный draft, фиксируемые данные и scope | PLANNED |
| SC-017 | Published draft locked | Event/snapshot reference и запрет дальнейших edit/delete | PLANNED |
| SC-018 | Event detail | Раздельные оси verification/availability/finality/delivery | PLANNED |
| SC-019 | Finalized/applied example | Фактический результат либо честное pending состояние | PLANNED |
| SC-020 | Streams and lane | Backlog/sequence/producer/scope, не глобальный порядок | PLANNED |
| SC-021 | Policy validation | Draft, preview и проверка полей | PLANNED |
| SC-022 | Policy activation/history | Новая version, прежние event deadlines сохранены | PLANNED |
| SC-023 | Control operation | Pause/resume/flush с точным status и target | PLANNED |
| SC-024 | Occurrences/attempts | История публикаций/повторов и точные значения | PLANNED |
| SC-025 | Gap/conflict fixture | Точная причина block, отсутствие SKIP | PLANNED |
| SC-026 | Recovery operation | Разрешённое действие и наблюдаемый результат | PLANNED |
| SC-027 | Cloud workspace A | Прочитанные из remote DB shared data | PLANNED |
| SC-028 | Cloud edit committed A | Record ID/new revision и подтверждённое сохранение | PLANNED |
| SC-029 | Cloud reread B | Другой физический device/session, та же новая revision | PLANNED |
| SC-030 | Cloud revision conflict | Stale write отвергнут, нет silent overwrite | PLANNED |
| SC-031 | Cloud outage | Явная недоступность, нет mock success | PLANNED |
| SC-032 | Benchmark setup | Реальные presets/workloads и environment | PLANNED |
| SC-033 | Benchmark dry-run | Manifest, limits, costs source и mode | PLANNED |
| SC-034 | Benchmark progress | Реальная фаза, event counters и runId | PLANNED |
| SC-035 | Benchmark result | Units, actual data, coverage, uncertainty/missing | PLANNED |
| SC-036 | Preset comparison | Сопоставимая методика и честные выводы | PLANNED |
| SC-037 | Research export | Config/release/seed/checksum связи | PLANNED |
| SC-038 | Mobile routes | Читаемый responsive UI и доступные controls | PLANNED |
| SC-039 | Validation/focus | Доступное пояснение ошибки и видимый focus | PLANNED |
| SC-040 | Role denied | Запрет без раскрытия чужих данных | PLANNED |
| SC-041 | Session expiry | Безопасный новый login, отсутствие ghost auth | PLANNED |
| SC-042 | Independent restore | Проверенный диапазон и восстановленная projection | PLANNED |
| SC-043 | Cloud saved view/note | Пользовательская запись, отделённая от immutable event | PLANNED |
| SC-044 | Logout complete | Сессия завершена, защищённый доступ прекращён | PLANNED |
| SC-045 | Optional AI explanation | Реальная модель, input/output и ссылки на deterministic metrics | OPTIONAL_NOT_IMPLEMENTED |

Если строка содержит два разных действия, их демонстрация в отчёте делится на два шага и два снимка либо набор кадров `a`/`b`. Нельзя ссылаться на одну общую картинку как на доказательство всех действий. SC-номер не равен номеру рисунка: номера рисунков назначаются по фактическому порядку вставки в отчёт, с обязательной ссылкой из текста. Требования к screenshot каждого шага и captions: [COURSE-2026, с. 12–13, 16].

## F.5. Протокол local CRUD

### Предусловия

Работает разрешённый local demo-producer с SQLite persistence; пользователь имеет нужную роль/scope; он открывает систему через UI. Используется отдельный уникальный fixture, чтобы удаление не затронуло общий эксперимент. Зафиксированы DB volume, release/config и отсутствие исходного `draftId`.

### Последовательность

1. Создать черновик A через UI, сохранить возвращённые `draftId` и revision.
2. Обновить страницу/новую сессию и открыть A; проверить ожидаемые поля.
3. Изменить разрешённое поле A через UI с текущей revision; сохранить подтверждённую новую revision.
4. Прочитать A заново; сравнить с сохранённым результатом.
5. Удалить A через UI; перечитать список и карточку, подтвердить отсутствие строки по предусмотренному контракту.
6. Перезапустить соответствующий сервис с тем же volume; A не возвращается. Дополнительная DB assertion подтверждает physical DELETE именно mutable row.
7. Создать отдельный B, опубликовать его штатным action, сохранить snapshot/eventId/outbox evidence.
8. Попытаться изменить и удалить B через штатный интерфейс/API; получить предусмотренный отказ, проверить сохранность signed history и business snapshot.
9. Повторить неясную mutation тем же idempotency key по контракту, не создавая нового business effect.

Выход: SC-009…SC-017, журналы requests без payload secrets, IDs/revisions, persistence assertion, отрицательный published-case. SQL является вспомогательной проверкой; основная демонстрация всех CRUD действий — через интерфейс. Метод соответствует COURSE-2026, с. 8, 13; техническая semantics определяется главой 24.

## F.6. Протокол cloud на двух устройствах

### Предусловия

Используется фактическая общая PostgreSQL на сервере приложения либо у провайдера (включая Supabase), приложение доступно по разрешённому HTTPS адресу, BFF имеет server-side least-privilege credential. На устройстве A и физически отдельном устройстве B доступны разрешённые аккаунты одного workspace/scope. Сервер и БД на A плюс клиент B — допустимая топология; третья машина не требуется. Два аккаунта не требуются сами по себе для межустройственной видимости; для access-control case применяется отдельный запрещённый scope. Подтверждение владельца от 29.11.2026 хранится отдельно в `coursework/evidence/two-machine-owner-confirmation.json`; оно не меняет происхождение прежних однокомпьютерных fixtures.

### Последовательность

1. Зафиксировать sanitized server/provider reference, роли машин A/B, schema/migration version и connection verification без пароля/URI secret.
2. На A прочитать исходную запись и revision; на B открыть её независимо и зафиксировать исходное значение.
3. На A выполнить разрешённое изменение через UI и дождаться подтверждённого commit/new revision.
4. На B обновить данные штатным refetch, получить новую revision и то же значение; не передавать ответ A напрямую в B.
5. Подтвердить, что authoritative запись находится в remote DB: server adapter/SQL evidence либо разрешённая provider console inspection, без публикации credentials.
6. Попытаться сохранить stale форму B; убедиться в version conflict, отсутствии silent overwrite и доступном пути получения актуального значения.
7. Попытаться прочитать/изменить запись из чужого scope; проверить запрет и отсутствие утечки полей/количеств.
8. Контролируемо сделать remote DB недоступной, повторить cloud action; зафиксировать явную ошибку и отсутствие fake persistence. Existing local event pipeline проверяется отдельно на неизменность инвариантов.
9. Восстановить связь, перечитать authoritative запись; проверить, что недоставленная mutation не была молча применена дважды.

Выход: SC-027…SC-031, device/session metadata, record ID и revisions, request correlation, cloud connection evidence, conflict/outage/access assertions. Реальные личные данные заменены учебными **до выполнения** сценария. Ретушь может скрывать идентификатор личного аккаунта, но не должна удалять признак ошибки или подменять host environment.

## F.7. Протокол проверки отчёта

| Блок | Проверяемое действие | Записываемый результат |
| --- | --- | --- |
| Титульный лист | Сопоставить подразделение/форму, реквизиты и source URL | Выбранная форма, дата, отсутствие вымышленных полей |
| Оглавление | Обновить headings/fields, пройти каждую запись | Правильный заголовок и номер физической страницы |
| Структура | Проверить девять элементов и содержание обязательных подразделов | Coverage table по22/23 |
| Иллюстрации | Пройти каждый шаг главы3 и его screenshot ID | Состояние совпадает с текстом и release, подпись/ссылка есть |
| UML/DB | Сверить схемы с code/migrations и прочитать в финальном размере | Нет устаревших полей/связей, две UML объяснены |
| Sources | Проверить first-citation order и фактическую поддержку claims | Report references и S-ID map согласованы |
| Код | Сверить excerpt с commit/path/hash и проверить secrets | Содержательный код, local/cloud присутствуют |
| Формат | Просмотреть весь rendered PDF по правилам23.4 | Постраничный список замечаний и исправления |
| Результаты | Сопоставить каждое число/вывод с run/test evidence | Target не назван measurement, отрицательные результаты сохранены |
| Целостность | Сравнить редактируемую/экспортную версии, зафиксировать hashes | Единственный submission candidate без старых вариантов под тем же именем |

При отсутствии подтверждённого факта пометка остаётся PLANNED/BLOCKED, а соответствующий текст не превращается в отчёт о состоявшемся действии. Библиографические данные не заполняются автоматически по догадке.

## F.8. Запись репетиции и финального статуса

```markdown
# Репетиция защиты BlobBus
Дата и часовой пояс:
Участники и роли:
Release commit / build digest:
Configuration / environment / cloud project reference:
Версии отчёта и презентации / checksums:
Фактическая длительность:

| Сценарий | PASS/FAIL/BLOCKED | Evidence | Проблема и исправление |
| --- | --- | --- | --- |
| Навигация и account lifecycle | | | |
| Полный local CRUD | | | |
| Публикация и immutable boundary | | | |
| Cloud на двух устройствах | | | |
| Gap/conflict/recovery | | | |
| Benchmark и raw export | | | |
| Вопросы об архитектуре/новизне/ограничениях | | | |

Новые вопросы и ответы, требующие уточнения:
Оставшиеся дефекты/ограничения:
Повторная проверка после исправлений:
Решение о готовности и ответственный:
```

Отдельная запись подачи и защиты заполняется только после соответствующих событий:

```markdown
# Фактическая подача и защита
Утверждённая тема:
Студент / группа / подразделение:
Подтверждённый слот и крайний срок подачи:
Поданный файл / checksum:
Фактическое время загрузки / подтверждение:
Фактическая дата защиты:
Замечания преподавателя:
Назначенные исправления и срок:
Фактический результат преподавателя:
Ссылка на исправленную версию и подтверждение, если требовались:
```

Таблица критериев показывает максимум по каждой строке, а не автоматически присуждённый балл. В собственной записи можно оценивать готовность, но окончательный результат, бонусы и применение ограничения резервного дня фиксируются по факту решения преподавателя. [COURSE-2026, с. 18–21]

