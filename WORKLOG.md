# MW-DEV-006

Base `e1578db5d85b2a3c35f1b68a6fd2fb2588ddb9dc`, branch `workspace-web-edition`.

- P0: Scanner Bridge. Use synthetic transport locally. The live boxes response envelope and account attribution require owner verification.
- Next: XLSX profiles, local source selection, diagnostic analytics and evening gates, Google read-only provider.
- Checks: frozen pnpm 10 install, existing and new Node suites, production build and Chromium checks.

## Checkpoint

- Scanner Bridge: full/resume state machine, local checkpoints, user-granted HTTPS origin, capped requests, export/import path, mock transport tests. Live Scanner envelope and authorized smoke pending.
- Workbook adapters: FBO and orders use existing bounded OOXML reader. Original revalidation checks SHA-256, and orders are projected onto allowlisted fields.
- Local Web: explicit file selection, diagnostics, evening readiness gates, synthetic output round-trip, immutable history, anonymized summary integrity and read-only Google provider.
- Open: authoritative business flags and replenishment capacity/demand, deeper history comparisons, source lifecycle actions, full shared write workflow, live acceptance. Keep version 2.0.0.
- Next acceptance: verify live Scanner response and permission behavior on owner test scope, approve WB template/policy, verify Google ACL and OAuth from the owner origin.

# MW-FIX-001

База `222a7d6b53c1d119b5515f9e958dbdb691ea614d`; проверено совпадение дерева
с принятым MW-DEV-006. Версия 2.0.0. Main и deployment сохранены.

- FBO: раздельные состояния контроля J, разреженных регионов и транзита.
  Синтетика покрывает ложный dimension, одноклеточные merge и неверные клетки.
- Bridge: completed только после итоговой валидации, PRECHECK/POINT/LIMITED,
  Retry-After, checkpoint IDB v2 с дозаписью, миграцией и атомарным reset.
- Пул и расчёт: отдельные подтверждения, отсечки МСК, отдельный каталог,
  проверяемый список replace, сравнение JSON/XLSX и identity.
- Локально: сохранённый набор, история и сравнение, удаление несвязанных
  RAW под блокировкой, ручные флаги, аудит кандидатов из истории.
- Владелец: проверить обычный Chromium, живой Scanner и Google ACL/OAuth,
  реальные контрольные итоги FBO и актуальный шаблон/режим WB.
- Открыто: общая запись и права команды, производственные inputs спроса
  и вместимости, сквозной живой pilot. Desktop не начат.

Команды: pnpm 10 install/build, stock-calculator.mjs, все принятые Node suites
и web-stabilization.mjs, web-stabilization-scale.mjs, браузерный production
preview, build-scanner-bridge.mjs и unzip -t. Проверка загрузки MV3 требует
обычного Chromium. Legacy pet-companion падает на missing petHub.

# MW-DEV-007 · checkpoint 1

- База `b9b9180a966dd279657721bea672bc6205f55e94`, дерево совпадает с
  `334a2ea0435d1d9f1e1936c832cf14acd940ac4d`. Рабочая ветка
  `workspace-unified-operations`. Версия кандидата `2.5.0-preview.0`.
- Базовые 66 Node-тестов, калькулятор, scale, pnpm 10 build и Bridge ZIP
  прошли перед правками. Донорские refs сверены, карта в
  `MW-DEV-007_MIGRATION_MAP.txt`.
- Оболочка по v0.4 имеет 9 разделов/31 маршрут. Светлая и тёмная темы,
  сворачивание, мобильное меню, поиск по локальным источникам, прежние
  переходы, Library и ручной калькулятор. Рабочие данные только из
  сохранённых источников или авторизованного чтения. Часть маршрутов
  объясняет отсутствие входов либо реализованной операции.
- Google Beltanee: batchGet четырёх ограниченных диапазонов, данные
  сессии, fingerprint, одна публикация снимка в память, сохранение
  предыдущего результата при ошибке, отдельная дата чтения. Целевой
  нормализованный контракт и приёмку по рабочей таблице ещё выполнить.
- Конвертер: CSV, группировка D:G в XLSX и печать A4. XLS и прямой PDF
  ещё отсутствуют. Исходный Scanner Bridge остаётся ручным fallback.
- Следующий шаг MW-DEV-007: защищённое сопряжение и приём RAW из Bridge,
  проверяемый профиль полей Google и количественный список ассортимента.
  Затем A/B/C с первичными доказательствами, ledger, FBO planner и
  неизменяемые документы. Не начинать Desktop, не сливать и не развёртывать.

## MW-DEV-007 · продолжение после PR №9

База `9c4fff6e15af7a71752bbc62bfbb8ccca9454c49`. Дерево соответствует
`7bb0892800db89862b061acf578f4f1f2489c831`. Рабочая ветка
`workspace-web-edition-completion`. Исходная база задания
`b9b9180a966dd279657721bea672bc6205f55e94`.

- Общий STALE при OAuth expiry/401. ACL/404 снимают ранее показанный
  снимок. 429 сохраняет STALE. Проверяемый закрытый профиль Data Center.
- Синтетическая цепочка от источника и четырёх флагов до физического
  плана FBO, freeze, защиты от повторного выделения и NOT_FOR_WB.
- Bridge v1 только loopback, за пределами Pages, и штатный JSON.
- Конвертер XLS/XLSX и прямой PDF. Карта ограничений по донорам обновлена.
- Ближайшие проверки: live Google ACL, обычный Chromium и авторизованный
  Scanner, сверка FBO/WB и владельцем пилота, закрытые права/конкуренция,
  форматы TRUE-POST, алиасы и полное визуальное ревью.

# MW-FIX-002 · Production Experience

База `e2be748977c355590a4bbd0b0e1051ac8e5f2e6f` — merge PR №10.
Дерево равно `d4275b1f6fa060da14934e945a0faad458b2d4c7`, CI
47294473944 успешен. Новая ветка workspace-production-experience.

- GOOGLE PARTIAL / OWNER_TEST. Общая сессия, один polling, явный вход,
  перенос настроек, раздельные состояния чтения и факта, сохранение
  независимой проверенной ревизии. Рабочие книги/ACL ещё не проверены.
- RAW PARTIAL / OWNER_TEST. Единый локальный реестр, структурное
  распознавание, датированный автоподбор и общий приватный Drive
  с проверкой SHA, запретом WB New и staging/commit. Живой доступ
  второго профиля и крупная общая загрузка остаются открытыми.
- BRIDGE PARTIAL / OWNER_TEST. Loopback 0.2.1, отдельное разрешение
  автоприёма, счётчики, отмена с checkpoint. Публичный origin BLOCKED.
- PROFILE/UI/WORKFLOW PARTIAL. Одна карточка Google, связи и библиотека,
  главный рабочий баннер, общая типографика, спрятанная ручная сверка,
  вечерний цикл, чтение проверенных наблюдений и кандидаты из реестра.
  Визуальный паритет и боевые контракты требуют подтверждения.
- REGRESSION. Команды, SHA и состояние приёмки перечислены в отчёте.
