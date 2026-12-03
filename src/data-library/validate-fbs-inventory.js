const WORKING_ZONES = new Set(['office', 'warehouse2']);
const KNOWN_ZONES = new Set([...WORKING_ZONES, 'reserve']);
const INCOMPLETE_STATUSES = new Set(['interrupted', 'partial', 'running', 'failed', 'cancelled', 'stopped']);
const ROOT_ARRAYS = ['boxes', 'details', 'replenishment', 'errors', 'previous_errors', 'resume_runs'];

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string';
const key = value => text(value) && value.length > 0;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const nullableText = value => value === null || text(value);
const mixFlag = value => value === 0 || value === 1;
const boolean = value => typeof value === 'boolean';

function dateParts(value) {
  return text(value) && /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
}

function validCalendar(parts) {
  const [, year, month, day, hours, minutes, seconds] = parts;
  const midnight = new Date(`${year}-${month}-${day}T00:00:00Z`);
  return midnight.getUTCDate() === Number(day) && hours < 24 && minutes < 60 && seconds < 60;
}

function timestamp(value) {
  const parts = dateParts(value);
  return Boolean(parts?.[8] && value[10] === 'T' && validCalendar(parts) && Number.isFinite(Date.parse(value)));
}

function itemDate(value) {
  const parts = dateParts(value);
  if (!parts) return { kind: 'unknown' };
  if (!validCalendar(parts)) return { kind: 'invalid' };
  const [, year, month, day, hours, minutes, seconds, fraction = '', offset] = parts;
  const second = `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
  if (!offset) return { kind: 'civil', second, fraction: fraction.replace(/0+$/, '') };
  const instant = Date.parse(second + offset);
  if (!Number.isFinite(instant)) return { kind: 'invalid' };
  return { kind: 'instant', second: instant, fraction: fraction.replace(/0+$/, '') };
}


const BOX_FIELDS = {
  id: integer, qr_code: key, label: text, status: key, zone: key, is_mix: mixFlag,
  total_added: integer, remaining: integer, product: nullableText,
};
const DETAIL_FIELDS = {
  qr_code: key, label: text, status: key, total_added: integer, total_picked: integer,
  remaining: integer, location: object, items: Array.isArray, recount_active: boolean,
};
const LOCATION_FIELDS = { id: integer, company_id: integer, zone: key };
const ITEM_FIELDS = {
  id: integer, barcode: text, article: text, product_name: text, added_at: key,
  removed_at: nullableText, status: key, removed_reason: nullableText,
};
const RESERVE_FIELDS = { label: text, qr_code: key, qty: integer };

export function validateFbsInventory(bytes) {
  return inspectFbsInventory(bytes).report;
}

export function inspectFbsInventory(bytes) {
  const issues = new Map();
  const stats = { boxes: null, details: null, items: null, stored: null, picked: null, replenishment: null };
  let formatVersion = null;
  let startedAt = null;
  let finishedAt = null;
  let raw;

  function add(severity, code, message, path, count = 1) {
    if (!issues.has(code)) issues.set(code, { severity, code, message, count: 0, samples: [] });
    const issue = issues.get(code);
    issue.count += count;
    if (path && issue.samples.length < 6) issue.samples.push(path);
  }

  function result() {
    const diagnostics = [...issues.values()];
    const count = severity => diagnostics.reduce((sum, issue) => sum + (issue.severity === severity ? issue.count : 0), 0);
    const error_count = count('error');
    const incomplete_count = count('incomplete');
    const status = error_count ? 'QUARANTINE' : incomplete_count ? 'PARTIAL' : 'ACCEPTED';
    return {
      data: status === 'ACCEPTED' ? raw : null,
      report: {
        format_version: formatVersion, started_at: startedAt, finished_at: finishedAt,
        validation_status: status,
        validation: { stats, error_count, incomplete_count, warning_count: count('warning'), diagnostics },
      },
    };
  }

  function fields(row, schema, path) {
    if (!object(row)) {
      add('error', 'INVALID_OBJECT', 'Ожидался объект JSON.', path);
      return false;
    }
    let valid = true;
    for (const [field, check] of Object.entries(schema)) {
      if (!check(row[field])) {
        add('error', 'INVALID_FIELD', 'Отсутствует обязательное поле или указан неверный тип либо значение.', `${path}.${field}`);
        valid = false;
      }
    }
    return valid;
  }

  function checkExportedAt(row, path) {
    if ('exported_at' in row && !timestamp(row.exported_at)) {
      add('error', 'INVALID_EXPORTED_AT', 'Некорректная дата отдельной выгрузки.', `${path}.exported_at`);
    }
  }

  function checkItemHistory(item, path) {
    if ((item.status === 'stored' && item.removed_at !== null)
        || (item.status === 'picked' && !item.removed_at?.trim())) {
      add('error', 'ITEM_REMOVAL_STATUS_CONFLICT', 'Дата изъятия не согласуется со статусом stored или picked.', `${path}.removed_at`);
    }

    function readDate(field) {
      if (item[field] === null) return null;
      const parsed = itemDate(item[field]);
      if (parsed.kind === 'invalid') {
        add('error', 'INVALID_ITEM_DATE', 'В истории изделия указана невозможная дата или время.', `${path}.${field}`);
      } else if (parsed.kind === 'unknown') {
        add('warning', 'UNKNOWN_ITEM_DATE_FORMAT', 'Формат даты изделия не подтверждён.', `${path}.${field}`);
      }
      return parsed;
    }

    const added = readDate('added_at');
    const removed = readDate('removed_at');
    if (!removed || [added, removed].some(date => date.kind === 'invalid' || date.kind === 'unknown')) return;
    if (added.kind !== removed.kind) {
      add('warning', 'ITEM_DATE_OFFSET_UNKNOWN', 'Даты поступления и изъятия нельзя сравнить: только у одной указан часовой пояс.', `${path}.removed_at`);
    } else if (removed.second < added.second || (removed.second === added.second && removed.fraction < added.fraction)) {
      add('error', 'ITEM_DATES_REVERSED', 'Дата изъятия предшествует дате поступления.', `${path}.removed_at`);
    }
  }

  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    add('error', 'INVALID_JSON', 'Файл не удалось прочитать как JSON в кодировке UTF-8.');
    return result();
  }
  if (!object(raw)) {
    add('error', 'INVALID_ROOT', 'Корень выгрузки должен быть объектом JSON.');
    return result();
  }

  if (text(raw.version) || typeof raw.version === 'number') formatVersion = String(raw.version);
  if (timestamp(raw.started_at)) startedAt = raw.started_at;
  if (timestamp(raw.finished_at)) finishedAt = raw.finished_at;
  if (formatVersion !== '1.2') {
    add('error', 'UNSUPPORTED_VERSION', 'Поддерживается версия формата 1.2.', 'version');
    return result();
  }

  fields(raw, { mode: key, status: key, selected_count: integer }, '$');
  fields(raw, Object.fromEntries(ROOT_ARRAYS.map(name => [name, Array.isArray])), '$');
  if (key(raw.mode) && raw.mode !== 'RESUME') {
    add('error', 'UNKNOWN_MODE', 'Для этого режима экспортёра контракт выборки не подтверждён.', 'mode');
  }

  if (INCOMPLETE_STATUSES.has(raw.status)) {
    add('incomplete', 'EXPORT_INCOMPLETE', 'Выгрузка не помечена как завершённая.', 'status');
  } else if (key(raw.status) && raw.status !== 'completed') {
    add('error', 'UNKNOWN_EXPORT_STATUS', 'Неизвестный статус выгрузки.', 'status');
  }

  if (raw.status === 'completed' && raw.selected_count === 0
      && [raw.boxes, raw.details, raw.replenishment].every(rows => Array.isArray(rows) && rows.length === 0)) {
    add('incomplete', 'EMPTY_EXPORT_UNCONFIRMED', 'Пустая выгрузка не подтверждает, что склад пуст.', 'boxes');
  }

  if (!startedAt) add('error', 'INVALID_STARTED_AT', 'Требуется дата начала с часовым поясом.', 'started_at');
  if (!finishedAt && !(INCOMPLETE_STATUSES.has(raw.status) && raw.finished_at == null)) {
    add('error', 'INVALID_FINISHED_AT', 'Требуется дата завершения с часовым поясом.', 'finished_at');
  }
  if (startedAt && finishedAt && Date.parse(startedAt) > Date.parse(finishedAt)) {
    add('error', 'EXPORT_INTERVAL_REVERSED', 'Дата завершения предшествует дате начала.', 'finished_at');
  }

  if (Array.isArray(raw.errors) && raw.errors.length) {
    add('incomplete', 'EXPORT_ERRORS', 'Экспортёр сообщил о текущих ошибках.', 'errors', raw.errors.length);
  }
  if (Array.isArray(raw.previous_errors) && raw.previous_errors.length) {
    add('warning', 'PREVIOUS_ERRORS', 'В предыдущих попытках были ошибки.', 'previous_errors', raw.previous_errors.length);
  }

  if (Array.isArray(raw.resume_runs)) {
    raw.resume_runs.forEach((run, index) => {
      const path = `resume_runs[${index}]`;
      if (!fields(run, {}, path)) return;
      for (const field of ['missing_details', 'missing_known_hints']) {
        if (field in run && !integer(run[field])) {
          add('error', 'INVALID_RESUME_COUNT', 'Ожидалось целое неотрицательное количество.', `${path}.${field}`);
        } else if (index === raw.resume_runs.length - 1 && run[field] > 0) {
          add('incomplete', 'RESUME_GAPS', 'Последняя попытка сообщает о пропущенных деталях или ответах о пополнении.', `${path}.${field}`);
        }
      }
    });
  }

  const boxes = new Map();
  if (Array.isArray(raw.boxes)) {
    stats.boxes = raw.boxes.length;
    raw.boxes.forEach((box, index) => {
      const path = `boxes[${index}]`;
      if (!fields(box, BOX_FIELDS, path)) return;
      if (boxes.has(box.qr_code)) {
        add('error', 'DUPLICATE_BOX_QR', 'QR ячейки повторяется в общей базе.', `${path}.qr_code`);
      } else {
        boxes.set(box.qr_code, { box, path });
      }
      if (!KNOWN_ZONES.has(box.zone)) {
        add('error', 'UNKNOWN_ZONE', 'Зона не входит в подтверждённый контракт выборки.', `${path}.zone`);
      }
      if (box.remaining > box.total_added) {
        add('error', 'BOX_QUANTITY_CONFLICT', 'Остаток ячейки превышает число добавлений.', `${path}.remaining`);
      }
    });
  }

  const details = new Set();
  const itemsByCompany = new Map();
  if (Array.isArray(raw.details)) {
    stats.details = raw.details.length;
    stats.items = stats.stored = stats.picked = 0;
    raw.details.forEach((detail, index) => {
      const path = `details[${index}]`;
      if (!fields(detail, DETAIL_FIELDS, path)) return;
      checkExportedAt(detail, path);
      const validLocation = fields(detail.location, LOCATION_FIELDS, `${path}.location`);
      if (details.has(detail.qr_code)) {
        add('error', 'DUPLICATE_DETAIL_QR', 'QR ячейки повторяется в детализации.', `${path}.qr_code`);
      }
      details.add(detail.qr_code);
      const box = boxes.get(detail.qr_code)?.box;
      if (!box) {
        add('error', 'DETAIL_BOX_UNKNOWN', 'QR детализации отсутствует в общей базе ячеек.', `${path}.qr_code`);
      } else {
        if (validLocation && (box.id !== detail.location.id || box.zone !== detail.location.zone)) {
          add('error', 'LOCATION_MISMATCH', 'ID или зона в детализации отличаются от общей базы.', `${path}.location`);
        }
        if (box.remaining !== detail.remaining) {
          add('error', 'BOX_REMAINING_MISMATCH', 'Остаток в детализации отличается от общей базы.', `${path}.remaining`);
        }
        if (box.total_added !== detail.total_added) {
          add('error', 'BOX_ADDED_MISMATCH', 'Число добавлений в детализации отличается от общей базы.', `${path}.total_added`);
        }
      }
      if ('qr_code' in detail.location && detail.location.qr_code !== detail.qr_code) {
        add('error', 'LOCATION_QR_MISMATCH', 'QR объекта location отличается от QR детализации.', `${path}.location.qr_code`);
      }

      let itemIds;
      if (validLocation) {
        const company = detail.location.company_id;
        if (!itemsByCompany.has(company)) itemsByCompany.set(company, new Set());
        itemIds = itemsByCompany.get(company);
      }
      let stored = 0;
      let picked = 0;
      stats.items += detail.items.length;
      detail.items.forEach((item, itemIndex) => {
        const itemPath = `${path}.items[${itemIndex}]`;
        if (!fields(item, ITEM_FIELDS, itemPath)) return;
        if (itemIds?.has(item.id)) {
          add('error', 'DUPLICATE_ITEM_ID', 'ID записи изделия повторяется в одной организации.', `${itemPath}.id`);
        }
        itemIds?.add(item.id);
        checkItemHistory(item, itemPath);
        if (item.status === 'stored') stored++;
        else if (item.status === 'picked') picked++;
        else add('error', 'UNKNOWN_ITEM_STATUS', 'Неизвестный статус записи изделия.', `${itemPath}.status`);
      });
      stats.stored += stored;
      stats.picked += picked;
      if (detail.remaining !== stored) {
        add('error', 'STORED_COUNT_MISMATCH', 'Остаток отличается от количества записей stored.', `${path}.remaining`);
      }
      if (detail.total_added !== detail.items.length) {
        add('error', 'ITEM_COUNT_MISMATCH', 'Число добавлений отличается от количества записей items.', `${path}.total_added`);
      }
      if (detail.total_picked !== picked) {
        add('error', 'PICKED_COUNT_MISMATCH', 'Число отборов отличается от количества записей picked.', `${path}.total_picked`);
      }
    });
  }

  if (integer(raw.selected_count) && Array.isArray(raw.details)) {
    if (raw.selected_count < raw.details.length || (Array.isArray(raw.boxes) && raw.selected_count > raw.boxes.length)) {
      add('error', 'SELECTED_COUNT_CONFLICT', 'Размер заявленной выборки противоречит количеству ячеек.', 'selected_count');
    } else if (raw.selected_count > raw.details.length) {
      add('incomplete', 'SELECTED_COUNT_GAP', 'Детализировано меньше ячеек, чем заявлено в выборке.', 'selected_count');
    }
  }

  const hints = new Set();
  if (Array.isArray(raw.replenishment)) {
    stats.replenishment = raw.replenishment.length;
    raw.replenishment.forEach((hint, index) => {
      const path = `replenishment[${index}]`;
      if (!fields(hint, { qr_code: key, label: text, data: object }, path)) return;
      checkExportedAt(hint, path);
      const box = boxes.get(hint.qr_code)?.box;
      if (!box) {
        add('error', 'HINT_TARGET_UNKNOWN', 'Ответ о пополнении ссылается на QR вне общей базы.', `${path}.qr_code`);
      } else if (!details.has(hint.qr_code)) {
        add('incomplete', 'HINT_DETAIL_MISSING', 'Для ответа о пополнении не выгружена детализация.', `${path}.qr_code`);
      }
      if (hints.has(hint.qr_code)) {
        add('error', 'DUPLICATE_HINT_QR', 'Для ячейки найдено несколько ответов о пополнении.', `${path}.qr_code`);
      }
      hints.add(hint.qr_code);
      const dataPath = `${path}.data`;
      const { data } = hint;
      if (!fields(data, { empty: boolean }, dataPath)) return;
      if (data.empty || 'barcode' in data || 'reserves' in data) {
        if (fields(data, { barcode: text, reserves: Array.isArray }, dataPath)) {
          data.reserves.forEach((reserve, reserveIndex) => {
            const reservePath = `${dataPath}.reserves[${reserveIndex}]`;
            if (!fields(reserve, RESERVE_FIELDS, reservePath)) return;
            const target = boxes.get(reserve.qr_code)?.box;
            if (!target) {
              add('error', 'UNKNOWN_RESERVE_QR', 'QR резервной ячейки отсутствует в общей базе.', `${reservePath}.qr_code`);
            } else if (target.zone !== 'reserve') {
              add('error', 'RESERVE_ZONE_MISMATCH', 'Рекомендация ссылается на ячейку вне резервной зоны.', `${reservePath}.qr_code`);
            } else if (!details.has(reserve.qr_code)) {
              add('incomplete', 'RESERVE_DETAIL_MISSING', 'Отсутствует детализация резервной ячейки из рекомендации.', `${reservePath}.qr_code`);
            }
          });
        }
      }
    });
  }

  for (const [qr, { box, path }] of boxes) {
    if ((box.total_added > 0 || box.remaining > 0) && !details.has(qr)) {
      add('incomplete', 'REQUIRED_DETAIL_MISSING', 'Для заполненной ячейки или ячейки с историей отсутствует детализация.', path);
    }
    if (WORKING_ZONES.has(box.zone) && box.total_added > 0 && box.remaining === 0 && !hints.has(qr)) {
      add('incomplete', 'REPLENISHMENT_MISSING', 'Отсутствует ответ о пополнении пустой рабочей ячейки с историей.', path);
    }
  }

  return result();
}
