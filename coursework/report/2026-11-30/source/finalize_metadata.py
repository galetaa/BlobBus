from pathlib import Path
import json, hashlib
from build_report import REPO
root=Path(__file__).resolve().parent
repo=REPO
evidence=repo/'infra/evidence/coursework-service-2026-11-30/verification.json'
v=json.loads(evidence.read_text())
assert v['testedRuntimeCommit']=='8144a815a976e7931c9d5f62ddc146417e01d7dd'
meta={
 'release':v['testedRuntimeCommit'][:12],
 'runtime_commit':v['testedRuntimeCommit'],
 'test_locator_commit':v['testLocatorCommit'],
 'next_build_id':v['nextBuildId'],
 'evidence_path':str(evidence.relative_to(repo)),
 'evidence_sha256':hashlib.sha256(evidence.read_bytes()).hexdigest(),
 'validation_summary':'Для редакции 8144a815a976 и Next Build ID dFh3BbK3OSr8y_vZtCWkF выполнены проверки от 30.11.2026. Успешно завершены 161 модульный тест, 6 контрактных тестов Foundry с 256 fuzz-запусками и 22 теста Python-анализа. Пройдены lint, проверка типов, целостность замороженных входов, проверка документации, установка по frozen lockfile в чистой копии и полная сборка. Браузерные сценарии заданий, исследований, reader, начального владельца и общей базы выполнены на Chromium 143.0.7499.0; целевая версия Chromium 145 этим запуском не квалифицирована. Подробные команды, журналы, привязка к исходникам и ограничения сведены в infra/evidence/coursework-service-2026-11-30/verification.json. Уточнение одного локатора теста в 46e0873 не изменяло исполняемую программу.',
 'validation_table':[
 ['Проверка','Фактический результат','Граница вывода'],
 ['Сборка и установка','PASS: pnpm build; чистая копия; pnpm install --offline --frozen-lockfile','Использован доступный локальный cache зависимостей; Docker Compose полностью не запускался'],
 ['Статический контроль','PASS: lint, typecheck, docs --check, frozen SHA-256','Согласованность кода, документации и входов; не квалификация производительности'],
 ['Модульные тесты','161 PASS, 0 ошибок','10 пакетов и приложений, включая producer, consumer, dashboard и scheduler'],
 ['Контракты и анализ','6 контрактных PASS; 256 fuzz-запусков; 22 Python PASS','Проверка контрактных инвариантов и аналитических вычислений'],
 ['Задания и публикация','PASS: CRUD, revision, удаление, повтор запроса, export, мобильный интерфейс','Реальные SQLite / PostgreSQL / BFF; синтетические задания; без нового live EL/CL'],
 ['Исследования','PASS: worker, независимый replay, pinned JSON / ZIP, RBAC','Исходы модели SIMULATED_EXOGENOUS; не доказательство полной сетевой стоимости'],
 ['Reader и восстановление','PASS: поиск, KZG, retrieval, delivery replay, scopes и отказы','Реальные reader / БД / KZG; управляемые наблюдения цепочки и источники байтов'],
 ['Первый администратор','PASS: API, браузер, конкурентные попытки, потерянный ответ, закрытие setup','Сериализованное создание одного owner; обычная сессия после успешного входа'],
 ['Общая база','PASS: TLS, RLS, revision, отказ БД, повтор команды, применение saved view','Два изолированных контекста браузера на одном компьютере'],
 ['Политика и runtime','PASS_SUBSET: publisher и интерфейс политик','Не включены native recovery drill и последующая часть отзыва роли / scope'],
 ['Две физические машины','USER_CONFIRMED: A — сервер и БД; B — клиент','Ранее выполненный владельцем сценарий; новый аппаратный замер не заявляется'],
 ['Полная квалификация R1','G6 / G7 открыты; Chromium 145, live EL/CL и полный Compose открыты','Нужны нормативный стенд, завершённая статистическая серия и эксплуатационные прогоны']
 ]
}
(root/'release_metadata.json').write_text(json.dumps(meta,ensure_ascii=False,indent=2))
