/* Локальный парсер XLSX/CSV без внешних библиотек.
   Поддерживает .xlsx (Office Open XML) и .csv (UTF-8, разделитель ; , TAB). */
(function (global) {
  'use strict';

  function strFromBytes(bytes) {
    return new TextDecoder('utf-8').decode(bytes);
  }

  function getU16(dv, p) { return dv.getUint16(p, true); }
  function getU32(dv, p) { return dv.getUint32(p, true); }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Этот браузер не поддерживает чтение XLSX. Откройте приложение в Microsoft Edge.');
    }
    var blob = new Blob([bytes]);
    var stream = blob.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function unzip(arrayBuffer) {
    var bytes = new Uint8Array(arrayBuffer);
    var dv = new DataView(arrayBuffer);
    var eocd = -1;
    var start = Math.max(0, bytes.length - 66000);
    for (var i = bytes.length - 22; i >= start; i--) {
      if (getU32(dv, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Не удалось прочитать XLSX: архив повреждён.');

    var count = getU16(dv, eocd + 10);
    var central = getU32(dv, eocd + 16);
    var files = {};
    var p = central;
    for (var n = 0; n < count; n++) {
      if (getU32(dv, p) !== 0x02014b50) break;
      var method = getU16(dv, p + 10);
      var compSize = getU32(dv, p + 20);
      var nameLen = getU16(dv, p + 28);
      var extraLen = getU16(dv, p + 30);
      var commentLen = getU16(dv, p + 32);
      var local = getU32(dv, p + 42);
      var name = strFromBytes(bytes.subarray(p + 46, p + 46 + nameLen));
      if (name.charAt(0) === '/') name = name.slice(1);
      if (getU32(dv, local) !== 0x04034b50) throw new Error('Неверная структура XLSX.');
      var dataStart = local + 30 + getU16(dv, local + 26) + getU16(dv, local + 28);
      var raw = bytes.subarray(dataStart, dataStart + compSize);
      files[name] = method === 0 ? raw : (method === 8 ? await inflateRaw(raw) : null);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return files;
  }

  function xml(text) {
    return new DOMParser().parseFromString(text, 'application/xml');
  }

  // Некоторые генераторы XLSX (в том числе таблицы с Яндекс.Диска) пишут
  // теги с префиксом пространства имён: <x:row>, <x:c>, <x:v> и т.д.
  // getElementsByTagName() ищет по полному имени, поэтому используем localName.
  function els(node, localName) {
    if (node.getElementsByTagNameNS) return node.getElementsByTagNameNS('*', localName);
    return node.getElementsByTagName(localName);
  }

  function textOf(node) {
    if (!node) return '';
    var ts = els(node, 't');
    if (ts.length) {
      var out = '';
      for (var i = 0; i < ts.length; i++) out += ts[i].textContent;
      return out;
    }
    return node.textContent || '';
  }

  function colIndex(ref) {
    var m = /^([A-Z]+)/.exec(ref || '');
    if (!m) return -1;
    var idx = 0;
    for (var i = 0; i < m[1].length; i++) idx = idx * 26 + (m[1].charCodeAt(i) - 64);
    return idx - 1;
  }

  function parseShared(text) {
    if (!text) return [];
    var doc = xml(text);
    var si = els(doc, 'si');
    var out = [];
    for (var i = 0; i < si.length; i++) out.push(textOf(si[i]));
    return out;
  }

  function parseSheet(text, shared) {
    var doc = xml(text);
    var rows = els(doc, 'row');
    var matrix = [];
    for (var r = 0; r < rows.length; r++) {
      var cells = els(rows[r], 'c');
      var row = [];
      for (var c = 0; c < cells.length; c++) {
        var cell = cells[c];
        var ci = colIndex(cell.getAttribute('r'));
        if (ci < 0) continue;
        var t = cell.getAttribute('t');
        var v = els(cell, 'v')[0];
        var isNode = els(cell, 'is')[0];
        var val = '';
        if (t === 's' && v) val = shared[parseInt(v.textContent, 10)] || '';
        else if (t === 'inlineStr' && isNode) val = textOf(isNode);
        else if (v) val = v.textContent;
        row[ci] = String(val == null ? '' : val).trim();
      }
      matrix.push(row);
    }
    return matrix;
  }

  function normalize(s) {
    return String(s || '')
      .replace(/ё/g, 'е')
      .replace(/₽/g, '')
      .replace(/\bруб\.?\b/gi, '')
      .toLowerCase()
      .replace(/[^a-zа-я0-9%]+/gi, ' ')
      .trim();
  }

  function findCol(headers, re) {
    for (var i = 0; i < headers.length; i++) if (re.test(normalize(headers[i]))) return i;
    return -1;
  }

  function num(value) {
    if (value == null || value === '') return null;
    var s = String(value).replace(/\s/g, '').replace(/,/g, '.').replace(/[₽%]/g, '');
    if (/цена скрыта|hidden|н\/а|—|-/i.test(s)) return null;
    var n = parseFloat(s);
    return isFinite(n) ? n : null;
  }

  function mapHeaders(matrix) {
    for (var i = 0; i < Math.min(matrix.length, 12); i++) {
      var row = matrix[i];
      if (row.filter(Boolean).length >= 4 && findCol(row, /наименован/ ) >= 0) return { index:i, headers:row };
    }
    return null;
  }

  function rowsFromMatrix(matrix, defaultsById) {
    var h = mapHeaders(matrix);
    if (!h) return { items:[], skipped:matrix.length };
    var headers = h.headers;
    var cols = {
      id: findCol(headers, /^id$/),
      section: findCol(headers, /раздел/),
      subsection: findCol(headers, /подраздел/),
      name: findCol(headers, /наименован/),
      type: findCol(headers, /тип позиц/),
      unit: findCol(headers, /единиц/),
      min: findCol(headers, /мин.*цен|цен.*мин/),
      base: findCol(headers, /базов.*цен|цен.*базов/),
      max: findCol(headers, /макс.*цен|цен.*макс/),
      status: findCol(headers, /статус/),
      basis: findCol(headers, /основан/),
      source: findCol(headers, /источник/),
      comment: findCol(headers, /комментар/)
    };
    var items = [];
    var hidden = 0;
    var priced = 0;
    for (var r = h.index + 1; r < matrix.length; r++) {
      var row = matrix[r];
      var get = function (key) { return cols[key] >= 0 ? (row[cols[key]] || '') : ''; };
      var name = get('name');
      if (!name) continue;
      var id = num(get('id'));
      var fallback = defaultsById[id] || {};
      var base = num(get('base'));
      var min = num(get('min'));
      var max = num(get('max'));
      var isHidden = (base == null && min == null && max == null) ||
        /цена скрыта/i.test(get('base') + ' ' + get('min') + ' ' + get('max'));
      if (base != null || min != null || max != null) priced++; else hidden++;
      items.push({
        id: id != null ? id : (items.length + 1),
        section: get('section') || (cols.section >= 0 ? 'Без раздела' : fallback.section || ''),
        subsection: get('subsection') || fallback.subsection || '',
        name: name,
        type: get('type') || fallback.type || '',
        unit: get('unit') || fallback.unit || 'шт.',
        min: isHidden ? (fallback.min != null ? fallback.min : null) : (min != null ? min : (base != null ? base : (fallback.min != null ? fallback.min : null))),
        base: isHidden ? (fallback.base != null ? fallback.base : null) : (base != null ? base : (fallback.base != null ? fallback.base : null)),
        max: isHidden ? (fallback.max != null ? fallback.max : null) : (max != null ? max : (fallback.max != null ? fallback.max : null)),
        hidden: isHidden,
        status: get('status') || fallback.status || '',
        basis: get('basis') || fallback.basis || '',
        source: get('source') || '',
        comment: get('comment') || fallback.comment || '',
        priceSource: isHidden ? 'demo' : 'price'
      });
    }
    return { items:items, hidden:hidden, priced:priced };
  }

  function benchmarksFromMatrix(matrix) {
    var h = null;
    for (var i = 0; i < Math.min(matrix.length, 12); i++) {
      if (findCol(matrix[i], /сценар/) >= 0) { h = { index:i, headers:matrix[i] }; break; }
    }
    if (!h) return [];
    var c = {
      scenario: findCol(h.headers, /сценар/),
      area: findCol(h.headers, /площад/),
      min: findCol(h.headers, /мин.*стоим/),
      base: findCol(h.headers, /баз.*стоим/),
      max: findCol(h.headers, /макс.*стоим/),
      note: findCol(h.headers, /комплектац|пояснен/)
    };
    var out = [];
    for (var r = h.index + 1; r < matrix.length; r++) {
      var row = matrix[r];
      var name = c.scenario >= 0 ? row[c.scenario] : '';
      if (!name) continue;
      out.push({
        scenario:name,
        area:num(c.area >= 0 ? row[c.area] : null) || 0,
        min:num(c.min >= 0 ? row[c.min] : null) || 0,
        base:num(c.base >= 0 ? row[c.base] : null) || 0,
        max:num(c.max >= 0 ? row[c.max] : null) || 0,
        note:c.note >= 0 ? (row[c.note] || '') : ''
      });
    }
    return out;
  }

  function sourcesFromMatrix(matrix) {
    var h = null;
    for (var i = 0; i < Math.min(matrix.length, 12); i++) {
      if (findCol(matrix[i], /источник/) >= 0 && findCol(matrix[i], /использован/) >= 0) { h = { index:i, headers:matrix[i] }; break; }
    }
    if (!h) return [];
    var c = { source:findCol(h.headers, /источник/), use:findCol(h.headers, /использован/), date:findCol(h.headers, /актуальн|провер/) };
    var out = [];
    for (var r = h.index + 1; r < matrix.length; r++) {
      var row = matrix[r];
      var source = c.source >= 0 ? row[c.source] : '';
      if (!source) continue;
      out.push({ source:source, use:c.use >= 0 ? (row[c.use] || '') : '', date:c.date >= 0 ? (row[c.date] || '') : '' });
    }
    return out;
  }

  function parseCSV(text) {
    text = text.replace(/^\uFEFF/, '');
    var first = text.split(/\r?\n/).find(function (l) { return l.trim(); }) || '';
    var candidates = ['\t',';',',' ];
    var delim = ';';
    var best = 0;
    candidates.forEach(function (d) {
      var count = first.split(d).length;
      if (count > best) { best = count; delim = d; }
    });
    var rows = [];
    var row = [];
    var cell = '';
    var quoted = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (ch === '"') {
        if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = !quoted;
      } else if (ch === delim && !quoted) { row.push(cell); cell = ''; }
      else if ((ch === '\n' || ch === '\r') && !quoted) {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        if (row.some(function (x) { return x.trim(); })) rows.push(row);
        row = [];
      } else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  async function parseFile(file, defaults) {
    var name = (file.name || '').toLowerCase();
    var defaultsById = {};
    (defaults || []).forEach(function (it) { defaultsById[it.id] = it; });
    if (/\.csv$/i.test(name)) {
      var csv = parseCSV(await file.text());
      var r = rowsFromMatrix(csv, defaultsById);
      return { items:r.items, benchmarks:[], sources:[], hidden:r.hidden, priced:r.priced, format:'CSV', sheets:1 };
    }
    var files = await unzip(await file.arrayBuffer());
    var shared = parseShared(files['xl/sharedStrings.xml'] ? strFromBytes(files['xl/sharedStrings.xml']) : '');
    var sheets = [];
    Object.keys(files).forEach(function (path) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/.test(path)) sheets.push(path);
    });
    sheets.sort(function (a, b) {
      var na = parseInt(/sheet(\d+)/.exec(a)[1], 10);
      var nb = parseInt(/sheet(\d+)/.exec(b)[1], 10);
      return na - nb;
    });
    var result = { items:[], benchmarks:[], sources:[], hidden:0, priced:0, format:'XLSX', sheets:sheets.length };
    sheets.forEach(function (path) {
      var matrix = parseSheet(strFromBytes(files[path]), shared);
      var bench = benchmarksFromMatrix(matrix);
      var sources = sourcesFromMatrix(matrix);
      if (bench.length) result.benchmarks = bench;
      else if (sources.length) result.sources = sources;
      else {
        var r = rowsFromMatrix(matrix, defaultsById);
        if (r.items.length) {
          result.items = result.items.concat(r.items);
          result.hidden += r.hidden;
          result.priced += r.priced;
        }
      }
    });
    if (!result.items.length) throw new Error('В файле не найдена таблица с колонкой «Наименование позиции» и ценами.');
    return result;
  }

  global.CALC_XLSX = { parseFile:parseFile, parseCSV:parseCSV, num:num, normalize:normalize };
})(window);
