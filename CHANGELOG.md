# История изменений BlobBus ТЗ

## Рабочее дерево · 28 ноября 2026

Добавлены вход и отзыв сессий BFF, управление аккаунтами владельцем, локальный CRUD через Chromium и чтение метаданных независимого reader. Сохранены снимки, receipt и результаты применения задания в двух отдельных consumer SQLite. [Доказательства](infra/evidence/dashboard.md)

Архивные workers publisher и reader прошли проверку на MinIO. Reader восстановил 60 событий из архива при ответе 410 от CL и отклонил повреждённую версию blob. Для local CRUD сохранены результаты перезапуска процесса producer и 17 снимков одного браузерного прогона. [Восстановление из архива](infra/evidence/a8-archive.md) · [Приёмка local CRUD](coursework/evidence/local-crud-acceptance.json)

## 1.1.0 — 28 ноября 2026

**Цель редакции:** адаптировать полное техническое задание к предоставленным критериям курсовой ГУАП и подготовить самостоятельные инструкции разработчикам. Это редакция спецификации, не релиз работающего приложения.

### Сохранённый объём

Сохранены все258 исходных требований P0/P1 и их приоритеты, все101 исходных тестовых сценариев, задачиBB-001–070, engineering gates G0–G8, восемь benchmark presets, полный scheduler/checkpoints/recovery и security/DevOps. Protocol BB-1, EIP-712 domain/types, ABI, лимиты и reference vectors не изменены; протокольная версия остаётся1. Отсутствует обещание готовности полного проекта к1декабря или заранее полученных баллов.

### Добавленные требования и проектирование

- Local SQLite JobDraft: настоящий UI CRUD, физический DELETE неопубликованного черновика, revision/idempotency/quota, уникальность в управляемом local catalog, атомарный publish в business/outbox/lane/receipt.
- Гранулярные jobGrants для local users и полный owner-provisioned account lifecycle в интерфейсе/инструкции.
- Реальная remote Supabase PostgreSQL: workspace/membership/profile/shared views/event notes, server BFF/TLS/RLS, context isolation, sanitized receipts, CAS и наблюдение изменений со второго устройства.
- Cloud provisioning/backup/restore/outage, отдельные server roles, безопасное поведение при неизвестном commit. Cloud не становится источником истины для chain state.
- Расширенный UI с Jobs/Workspace/Users при сохранении исходных разделов и полноценного Benchmark Lab; design tokens и responsive evidence.
- Две группы новых функциональных требованийAPP/CLOUD и20учебных требованийCOURSE; отдельные проверки APP/CLOUD/COURSE и задачиBB-071–088.
- Главы22–24:12критериев с точными страницамиPDF, весь процесс отчёта/защиты и прикладной local/cloud контракт.
- Формальные UML class/sequence в приложенииE; реестр evidence/45screenshot steps вF. Это проектные диаграммы и план будущих доказательств, не фотографии уже работающей системы.
- Точные правила официального титула, девяти элементов отчёта, автоматического содержания, Times New Roman/полей/подписей/источников, code appendix и live demo.
- Самостоятельный AGENTS.md для всего жизненного цикла, включён также в корень архива.
- Необязательный P2 AI analyst вынесен вBB-209; EWMA/EDF/DRR не переименованы в обученныйAI.

### Согласование существующих глав

Изменены scope/baseline/architecture/data/API/services/security/UI/DevOps/runbooks/acceptance/plan/backlog/ADR/sources/configuration. Убрано ограничение «ровно три» как верхний предел UI; факт регистрации у owner отделён от отсутствующего public signup. Дополнены user DTO/grants и traceability; локальная и облачная БД имеют отдельные roles/migrations/receipts. Engineering G0–G8 сохранены; C0–C5 описывают учебную подготовку и фактическую сдачу отдельно.

При выпуске v1.1 пересобраны README, каталог01, матрица21, единый BlobBus_TZ_FULL.md, отчёт проверкиD и MANIFEST. Их числа получены проверкой исходных деклараций, не ручной оценкой. Архив не включает фиктивный исходный код приложения, filled report, deployed адреса, успешные test runs, screenshots или grade.

## 1.0.0 — 28 ноября 2026

Первое полное инженерное ТЗ выбранной концепции BlobBus:22главы, четыре приложения,258нормативных требований,101сценарий тестирования,70основных задач и8P2направлений. Точное состояние предыдущей редакции сохранено отдельно; v1.1 расширяет его под учебные критерии.

## Ход реализации 28 ноября 2026

- Появились SQLite consumer, HTTP-клиент доставки и атомарное применение GPU-событий с повтором ACK. Зафиксированы векторы BB-039 и результаты двух независимых восстановлений в приватном Electra devnet. [Приёмочный сценарий A2](infra/evidence/a2-consumer.md)
- Reader индексирует действительную ABI сигнатуру CheckpointPublished и восстанавливает ранее пропущенный диапазон. Оценка checkpoint учитывает подлинные противоречия и ограничена подписанной позицией. [Запуск и модель состояний](apps/reader/README.md)
- В demo-producer появился приватный каталог JobDraft с SQLite-миграцией, атомарной публикацией, проверкой актуальных прав из control PostgreSQL и клиентом для BFF. [Запуск](apps/demo-producer/README.md)
- Принят сценарий A3 на приватном Electra devnet с двумя независимо профинансированными publisher. Reader подтвердил 120 финализированных включений, consumer сохранил 60 применений. [Исполнение и расходы](infra/evidence/a3-calldata.md)
