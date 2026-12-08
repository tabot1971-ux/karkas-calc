(function () {
  'use strict';

  var DATA = window.CALC_DATA;
  var PARSER = window.CALC_XLSX;
  var STORAGE_KEY = 'karkas-calc-state-v1';
  var SECTION_COLORS = ['#8b6cff','#22d3ee','#3ddc97','#ffb547','#ff6b81','#7aa2ff','#c084fc','#4ade80','#f472b6','#60a5fa','#fb923c','#2dd4bf','#a78bfa','#facc15','#94a3b8','#64748b'];
  var state = null;
  var draft = null;
  var ui = { view:'overview', filter:'all', query:'', onlySelected:false, showAllPrices:false,
             cloudQuery:'', showAllCloudData:false, showAllCloudChanges:false };

  // Источник данных — публичная таблица на Яндекс.Диске.
  var CLOUD_URL = 'https://disk.yandex.ru/i/HJ1qsxvxpeo2Og';
  var CLOUD_API = 'https://cloud-api.yandex.net/v1/disk/public/resources/download?public_key=' + encodeURIComponent(CLOUD_URL);
  var CLOUD_SYNC_INTERVAL = 30000; // мс: не дёргаем сеть на каждый символ ввода
  var CLOUD_FIELDS = ['section','subsection','name','type','unit','min','base','max','status','basis','source','comment'];
  var CLOUD_LABELS = {
    section:'Раздел', subsection:'Подраздел', name:'Наименование', type:'Тип позиции', unit:'Единица',
    min:'Минимальная цена', base:'Базовая цена', max:'Максимальная цена', status:'Статус',
    basis:'Основание цены', source:'Источник', comment:'Комментарий',
    bench_area:'Площадь', bench_min:'Минимум', bench_base:'База', bench_max:'Максимум', bench_note:'Пояснение'
  };
  var cloudSyncPromise = null;
  var lastCloudAttempt = 0;

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
  function nf(n) { try { return new Intl.NumberFormat('ru-RU',{maximumFractionDigits:0}).format(Math.round(n || 0)); } catch(e) { return String(Math.round(n || 0)); } }
  function money(n) { return nf(n) + ' ₽'; }
  function compact(n) {
    n = n || 0;
    if (Math.abs(n) >= 1000) return nf(n / 1000) + ' тыс. ₽';
    return nf(n) + ' ₽';
  }
  function numOr(v, fallback) { var n = parseFloat(v); return isFinite(n) ? n : fallback; }
  function normalize(s) { return String(s || '').toLowerCase().replace(/ё/g,'е'); }

  function defaultCloud() {
    return {
      url: CLOUD_URL,
      file: '',
      lastModified: '',
      signature: '',
      savedSignature: '',
      checkedAt: '',
      status: 'idle', // idle | checking | ok | unchanged | error
      error: '',
      changes: [],
      snapshot: null,
      remote: null,
      firstLoad: false
    };
  }

  function defaultState() {
    var s = {
      version: 1,
      project: 'Каркасный дом под ключ',
      params: { area:120, floors:1, rooms:3, baths:1, ceiling:2.9, windowArea:24, roof:'simple', insulation:200, foundation:'screw', piles:24, terraceArea:12, region:100 },
      items: clone(DATA.items),
      benchmarks: clone(DATA.benchmarks),
      sources: clone(DATA.sources),
      selection: {},
      preset: 'standard',
      priceMeta: { loaded:false, file:'', date:'', format:'', hidden:0, priced:0 },
      cloud: defaultCloud()
    };
    applyPreset(s, 'standard');
    return s;
  }

  function applyPreset(s, key) {
    var p = DATA.presets[key];
    if (!p) return;
    s.selection = {};
    p.ids.forEach(function (id) { s.selection[id] = { selected:true, qty:null, mode:'base' }; });
    s.preset = key;
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var s = JSON.parse(raw);
        if (s && s.items && s.params && s.selection) {
          if (!s.cloud || s.cloud.url !== CLOUD_URL) {
            s.cloud = defaultCloud();
            s.priceMeta = { loaded:false, file:'', date:'', format:'', hidden:0, priced:0 };
          }
          if (s.cloud.savedSignature === undefined) s.cloud.savedSignature = s.cloud.signature || '';
          if (s.cloud.firstLoad) s.cloud.changes = []; // первая загрузка — не «изменения»
          if (!s.priceMeta) s.priceMeta = { loaded:false, file:'', date:'', format:'', hidden:0, priced:0 };
          return s;
        }
      }
    } catch (e) {}
    return defaultState();
  }

  var saveTimer = null;
  function saveState() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) {}
      var el = $('#savedAt'); if (el) el.textContent = 'сохранено ' + new Date().toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
    }, 180);
  }

  function sel(id) {
    if (!state.selection[id]) state.selection[id] = { selected:false, qty:null, mode:'base' };
    return state.selection[id];
  }

  function perimeter(p) {
    var footprint = p.area / p.floors;
    var side = Math.sqrt(footprint);
    return Math.round((side * 4 * (p.roof === 'complex' ? 1.14 : 1)) * 10) / 10;
  }

  function quantity(item) {
    var p = state.params;
    var u = normalize(item.unit);
    var n = normalize(item.name);
    var sec = normalize(item.section);
    if (u.indexOf('%') >= 0) return 1;
    if (u.indexOf('площади дома') >= 0) return round1(p.area);
    if (u.indexOf('стены') >= 0) return Math.round(p.area * (p.floors === 1 ? 1.15 : 1.35));
    if (u.indexOf('кровли') >= 0) return Math.round(p.area / p.floors * (p.roof === 'complex' ? 1.55 : 1.25));
    if (u.indexOf('фасада') >= 0) return Math.round(p.area / p.floors * (p.floors === 1 ? 1.35 : 1.12));
    if (u.indexOf('остекления') >= 0) return p.windowArea;
    if (n.indexOf('дом около 120') >= 0 || n.indexOf('120 м²') >= 0) return round1(p.area / 120);
    if (u.indexOf('дом') >= 0 || u.indexOf('объект') >= 0 || u.indexOf('проект') >= 0 || u.indexOf('комплект') >= 0 || u.indexOf('участок') >= 0) return 1;
    if (u.indexOf('м²') >= 0) {
      if (sec.indexOf('5. утепление') >= 0) return Math.round(p.area * (p.insulation === 200 ? 1.9 : p.insulation === 100 ? 1.5 : 1.3));
      if (sec.indexOf('9. внутренняя') >= 0) {
        if (n.indexOf('плит') >= 0 || n.indexOf('гидроизоляц') >= 0) return Math.max(6, p.baths * 6);
        if (n.indexOf('потолок') >= 0) return Math.round(p.area * 0.85);
        return Math.round(p.area * 0.92);
      }
      if (sec.indexOf('6. кровля') >= 0) return Math.round(p.area / p.floors * (p.roof === 'complex' ? 1.55 : 1.25));
      if (sec.indexOf('3. фундамент') >= 0) {
        if (n.indexOf('отмостка') >= 0 || n.indexOf('изоляц') >= 0 || n.indexOf('xps') >= 0) return round1(perimeter(p) * 0.9);
        return Math.round(p.area / p.floors);
      }
      if (sec.indexOf('2. земляные') >= 0) return Math.round(p.area / p.floors * 0.6);
      if (sec.indexOf('14.') >= 0) return p.terraceArea;
      return p.area;
    }
    if (u.indexOf('м³') >= 0) {
      if (sec.indexOf('4. каркас') >= 0) return round1(p.area * 0.09);
      if (sec.indexOf('5. утепление') >= 0) return round1(p.area * 0.32);
      if (sec.indexOf('2. земляные') >= 0) return round1(p.area / p.floors * 0.35);
      return 1;
    }
    if (u.indexOf('пог. м') >= 0 || u.indexOf('пог') >= 0) {
      var per = perimeter(p);
      if (sec.indexOf('6. кровля') >= 0) return round1(per * 0.55);
      return per;
    }
    if (u.indexOf('лист') >= 0) return Math.ceil(p.area / 3.125 * 0.9);
    if (u.indexOf('шт.') >= 0 || u.indexOf('шт') >= 0) {
      if (sec.indexOf('3. фундамент') >= 0) return p.piles;
      if (sec.indexOf('8. окна') >= 0) return p.baths + 1;
      if (n.indexOf('снегозадержател') >= 0) return Math.ceil(perimeter(p) / 6);
      return 1;
    }
    if (u.indexOf('месяц') >= 0) return 3;
    if (u.indexOf('смена') >= 0) return 2;
    if (u.indexOf('рейс') >= 0) return 3;
    if (u.indexOf('контейнер') >= 0) return 2;
    if (u.indexOf('рулон') >= 0) return Math.ceil(p.area * 1.6 / 60);
    if (n.indexOf('около 120') >= 0) return round1(p.area / 120);
    if (n.indexOf('около 79') >= 0) return round1(p.area / 79);
    if (n.indexOf('около 154') >= 0 || n.indexOf('150 180') >= 0) return round1(p.area / 160);
    if (u.indexOf('дом') >= 0 || u.indexOf('объект') >= 0 || u.indexOf('проект') >= 0 || u.indexOf('комплект') >= 0 || u.indexOf('участок') >= 0) return 1;
    return 1;
  }
  function round1(n) { return Math.round(n * 10) / 10; }

  function price(item, mode) {
    var v = item[mode];
    if (v == null || !isFinite(v)) v = item.base != null ? item.base : (item.min != null ? item.min : 0);
    return v;
  }

  function calcLines() {
    var factor = state.params.region / 100;
    var lines = [];
    var percentLines = [];
    state.items.forEach(function (item) {
      if (item.id >= 143) return;
      var s = state.selection[item.id];
      if (!s || !s.selected) return;
      var qty = s.qty != null ? s.qty : quantity(item);
      var isPercent = normalize(item.unit).indexOf('%') >= 0;
      var rec = {
        item:item, qty:qty, mode:s.mode || 'base',
        rate:{ min:price(item,'min'), base:price(item,'base'), max:price(item,'max') },
        section:item.section, isPercent:isPercent
      };
      if (isPercent) percentLines.push(rec); else lines.push(rec);
    });
    function finish(rec, base) {
      var m = rec.mode;
      rec.total = base * rec.rate[m];
      rec.min = base * rec.rate.min;
      rec.max = base * rec.rate.max;
      rec.unitPrice = rec.rate[m];
      rec.displayQty = rec.isPercent ? rec.rate[m] : rec.qty;
      return rec;
    }
    lines.forEach(function (rec) {
      rec.total = rec.qty * rec.rate[rec.mode] * factor;
      rec.min = rec.qty * rec.rate.min * factor;
      rec.max = rec.qty * rec.rate.max * factor;
      rec.unitPrice = rec.rate[rec.mode] * factor;
      rec.displayQty = rec.qty;
    });
    var sum = { base:0, min:0, max:0 };
    lines.forEach(function (r) { sum.base += r.total; sum.min += r.min; sum.max += r.max; });
    percentLines.forEach(function (rec) {
      var base = rec.item.id === 142 ? sum.base + (state.params.reserveBase || 0) : sum.base;
      rec.total = base * rec.rate[rec.mode] / 100;
      rec.min = base * rec.rate.min / 100;
      rec.max = base * rec.rate.max / 100;
      rec.unitPrice = rec.rate[rec.mode];
      rec.displayQty = rec.rate[rec.mode];
      rec.baseForPercent = base;
      sum.base += rec.total; sum.min += rec.min; sum.max += rec.max;
    });
    // Резерв считаем после накладных: если он в списке раньше, пересчитаем один раз.
    var reserve = percentLines.filter(function (r) { return r.item.id === 142; })[0];
    if (reserve) {
      var before = sum.base - reserve.total;
      var beforeMin = sum.min - reserve.min;
      var beforeMax = sum.max - reserve.max;
      reserve.total = before * reserve.rate[reserve.mode] / 100;
      reserve.min = beforeMin * reserve.rate.min / 100;
      reserve.max = beforeMax * reserve.rate.max / 100;
      reserve.baseForPercent = before;
      sum.base = before + reserve.total;
      sum.min = beforeMin + reserve.min;
      sum.max = beforeMax + reserve.max;
    }
    var breakdown = {};
    lines.concat(percentLines).forEach(function (r) {
      if (!breakdown[r.section]) breakdown[r.section] = { base:0, min:0, max:0, count:0 };
      breakdown[r.section].base += r.total;
      breakdown[r.section].min += r.min;
      breakdown[r.section].max += r.max;
      breakdown[r.section].count++;
    });
    return { lines:lines.concat(percentLines), sum:sum, breakdown:breakdown };
  }

  function estimatePreset(key) {
    var p = DATA.presets[key];
    if (!p) return 0;
    var ids = p.ids.reduce(function (m,id) { m[id]=true; return m; }, {});
    var factor = state.params.region / 100;
    var total = 0;
    var percents = [];
    state.items.forEach(function (item) {
      if (!ids[item.id]) return;
      var q = quantity(item);
      if (normalize(item.unit).indexOf('%') >= 0) { percents.push(price(item,'base')); return; }
      total += q * price(item,'base') * factor;
    });
    percents.forEach(function (rate) { total *= (1 + rate / 100); });
    return total;
  }

  function closestBenchmark() {
    var area = state.params.area;
    var list = state.benchmarks.length ? state.benchmarks : DATA.benchmarks;
    if (!list.length) return null;
    return list.slice().sort(function (a,b) { return Math.abs(+a.area-area) - Math.abs(+b.area-area); })[0];
  }

  /* ---------- Сверка с Яндекс.Диском ---------- */

  function cloudStatusLabel() {
    var s = state && state.cloud ? state.cloud.status : 'idle';
    if (s === 'checking') return 'Сверяем…';
    if (s === 'error') return 'Ошибка сверки';
    if (s === 'unchanged') return 'Без изменений';
    if (s === 'ok') return 'Данные обновлены';
    return 'Не проверялось';
  }

  function sameCloud(a, b) {
    if (a == null && b == null) return true;
    if (a == null || b == null) return false;
    if (typeof a === 'number' || typeof b === 'number') {
      var na = parseFloat(a), nb = parseFloat(b);
      return isFinite(na) && isFinite(nb) ? Math.abs(na - nb) < 0.01 : String(a) === String(b);
    }
    return String(a) === String(b);
  }

  function cloudDisplay(v, numeric) {
    if (v == null || v === '') return '—';
    return numeric ? nf(v) : String(v);
  }

  function cloneRemote(r) {
    if (!r) return null;
    return {
      items: (r.items || []).map(function (it) {
        var o = { id: it.id };
        CLOUD_FIELDS.forEach(function (k) {
          o[k] = (k === 'min' || k === 'base' || k === 'max')
            ? (it[k] == null ? null : +it[k])
            : (it[k] == null ? '' : String(it[k]));
        });
        o.hidden = !!it.hidden;
        o.priceSource = it.priceSource || (it.hidden ? 'demo' : 'price');
        return o;
      }),
      benchmarks: clone(r.benchmarks || []),
      sources: clone(r.sources || []),
      hidden: r.hidden || 0,
      priced: r.priced || 0,
      format: r.format || 'XLSX',
      sheets: r.sheets || 0
    };
  }

  function hashString(s) {
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16);
  }

  function remoteSignature(snap) {
    if (!snap) return '';
    return hashString(JSON.stringify({
      items: snap.items.map(function (i) {
        return [i.id, i.name, i.unit, i.min, i.base, i.max, i.section, i.subsection, i.status, i.source, i.comment];
      }),
      benchmarks: snap.benchmarks,
      sources: snap.sources
    }));
  }

  function diffSnapshots(oldSnap, newSnap) {
    var changes = [];
    var priceFields = { min:1, base:1, max:1 };

    if (!oldSnap) {
      newSnap.items.forEach(function (it) {
        changes.push({ kind:'new', id:it.id, name:it.name, field:'Позиция', from:'—', to:(it.name || '') + ' · ' + money(it.base || 0) });
      });
      return changes.slice(0, 200);
    }

    var oldItems = {};
    oldSnap.items.forEach(function (it) { oldItems[it.id] = it; });
    var newIds = {};
    newSnap.items.forEach(function (it) {
      newIds[it.id] = true;
      var old = oldItems[it.id];
      if (!old) {
        changes.push({ kind:'new', id:it.id, name:it.name, field:'Позиция', from:'—', to:it.name || '' });
        return;
      }
      CLOUD_FIELDS.forEach(function (k) {
        if (sameCloud(old[k], it[k])) return;
        changes.push({
          kind: priceFields[k] ? 'price' : 'field',
          id: it.id,
          name: it.name,
          field: CLOUD_LABELS[k] || k,
          from: priceFields[k] ? money(old[k]) : cloudDisplay(old[k]),
          to: priceFields[k] ? money(it[k]) : cloudDisplay(it[k])
        });
      });
    });
    oldSnap.items.forEach(function (it) {
      if (!newIds[it.id]) changes.push({ kind:'removed', id:it.id, name:it.name, field:'Позиция', from:'в таблице', to:'удалена' });
    });

    var oldBench = {};
    oldSnap.benchmarks.forEach(function (b) { oldBench[b.scenario] = b; });
    var newBench = {};
    newSnap.benchmarks.forEach(function (b) {
      newBench[b.scenario] = true;
      var old = oldBench[b.scenario];
      if (!old) {
        changes.push({ kind:'new', id:'', name:b.scenario, field:'Контрольный бюджет', from:'—', to:compact(b.base) });
        return;
      }
      ['area','min','base','max','note'].forEach(function (k) {
        if (sameCloud(old[k], b[k])) return;
        var numeric = k !== 'note';
        changes.push({ kind:'bench', id:'', name:b.scenario, field:CLOUD_LABELS['bench_' + k] || k,
          from:numeric ? money(old[k]) : cloudDisplay(old[k]),
          to:numeric ? money(b[k]) : cloudDisplay(b[k]) });
      });
    });
    oldSnap.benchmarks.forEach(function (b) {
      if (!newBench[b.scenario]) changes.push({ kind:'removed', id:'', name:b.scenario, field:'Контрольный бюджет', from:'в таблице', to:'удален' });
    });

    var oldSources = {};
    oldSnap.sources.forEach(function (s) { oldSources[s.source] = true; });
    var newSources = {};
    newSnap.sources.forEach(function (s) {
      newSources[s.source] = true;
      if (!oldSources[s.source]) changes.push({ kind:'new', id:'', name:s.source, field:'Источник', from:'—', to:s.use || 'добавлен' });
    });
    oldSnap.sources.forEach(function (s) {
      if (!newSources[s.source]) changes.push({ kind:'removed', id:'', name:s.source, field:'Источник', from:'в таблице', to:'удален' });
    });
    return changes;
  }

  function applyCloudResult(parsed, fetched) {
    var byId = {};
    state.items.forEach(function (it) { byId[it.id] = it; });
    var oldItems = {};
    if (state.cloud && state.cloud.snapshot) {
      state.cloud.snapshot.items.forEach(function (it) { oldItems[it.id] = it; });
    }

    parsed.items.forEach(function (remote) {
      var current = byId[remote.id] || {};
      var old = oldItems[remote.id];
      var next = Object.assign({}, current);
      CLOUD_FIELDS.forEach(function (k) {
        if (!old || !sameCloud(old[k], remote[k])) next[k] = remote[k];
      });
      if (!old || !sameCloud(old.hidden, remote.hidden) || !sameCloud(old.priceSource, remote.priceSource)) {
        next.hidden = remote.hidden;
        next.priceSource = remote.priceSource;
      }
      if (!next.name) next.name = remote.name;
      if (!next.unit) next.unit = remote.unit;
      byId[remote.id] = next;
    });

    var order = [];
    state.items.forEach(function (it) { if (order.indexOf(it.id) < 0) order.push(it.id); });
    parsed.items.forEach(function (it) { if (order.indexOf(it.id) < 0) order.push(it.id); });
    state.items = order.map(function (id) {
      if (byId[id]) return byId[id];
      var base = DATA.items.filter(function (x) { return x.id === id; })[0] || {};
      return Object.assign({}, base, { id:id, name:base.name || '', section:base.section || '', unit:base.unit || 'шт.' });
    });

    if (parsed.benchmarks.length) state.benchmarks = clone(parsed.benchmarks);
    if (parsed.sources.length) state.sources = clone(parsed.sources);
    state.priceMeta = {
      loaded: true,
      file: fetched.file.name || 'Яндекс.Диск',
      date: new Date().toLocaleString('ru-RU'),
      format: parsed.format || 'XLSX',
      hidden: parsed.hidden || 0,
      priced: parsed.priced || 0
    };
  }

  async function fetchCloudFile() {
    var apiRes = await fetch(CLOUD_API, { cache:'no-store' });
    if (!apiRes.ok) {
      var e1 = new Error('Яндекс.Диск: HTTP ' + apiRes.status); e1.code = apiRes.status; throw e1;
    }
    var api = await apiRes.json();
    if (!api.href) throw new Error('В ответе Яндекс.Диска нет ссылки на файл');
    var res = await fetch(api.href, { cache:'no-store' });
    if (!res.ok) {
      var e2 = new Error('Файл таблицы: HTTP ' + res.status); e2.code = res.status; throw e2;
    }
    var blob = await res.blob();
    var name = 'Яндекс.Диск.xlsx';
    var m = /[?&]filename=([^&]+)/.exec(api.href);
    if (m) { try { name = decodeURIComponent(m[1]); } catch (e) {} }
    return {
      file: new File([blob], name, { type: blob.type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      lastModified: res.headers.get('last-modified') || ''
    };
  }

  function syncCloud(options) {
    options = options || {};
    if (cloudSyncPromise) return cloudSyncPromise;
    var now = Date.now();
    if (!options.force && now - lastCloudAttempt < CLOUD_SYNC_INTERVAL) return Promise.resolve(false);
    lastCloudAttempt = now;

    state.cloud.status = 'checking';
    state.cloud.error = '';
    renderCloudStatus();
    renderCloud();

    cloudSyncPromise = (async function () {
      try {
        var fetched = await fetchCloudFile();
        var parsed = await PARSER.parseFile(fetched.file, DATA.items);
        var snap = cloneRemote(parsed);
        var signature = remoteSignature(snap);
        var previous = state.cloud.snapshot;
        var firstLoad = !previous;

        state.cloud.file = fetched.file.name;
        state.cloud.lastModified = fetched.lastModified;
        state.cloud.checkedAt = new Date().toLocaleString('ru-RU');
        state.cloud.remote = snap;
        state.cloud.signature = signature;

        if (!options.force && previous && signature === state.cloud.savedSignature) {
          state.cloud.status = 'unchanged';
          state.cloud.error = '';
          saveState(); renderCloud(); renderCloudStatus(); renderOverview();
          return false;
        }

        var changes = firstLoad ? [] : diffSnapshots(previous, snap);
        applyCloudResult(parsed, fetched);
        state.cloud.snapshot = snap;
        var at = new Date().toLocaleString('ru-RU');
        state.cloud.changes = changes.map(function (c) { c.at = at; return c; })
          .concat(state.cloud.changes || []).slice(0, 120);
        state.cloud.firstLoad = firstLoad;
        state.cloud.status = 'ok';
        state.cloud.error = '';
        state.cloud.savedSignature = signature;
        saveState(); renderAll();
        if (!options.silent) toast(firstLoad ? 'Данные с Яндекс.Диска загружены' : ('С Яндекс.Диска: изменений — ' + changes.length), 'ok');
        return changes.length > 0;
      } catch (e) {
        state.cloud.status = 'error';
        state.cloud.error = e && e.code === 429
          ? 'Слишком много проверок. Повторим через минуту.'
          : (e && e.message ? e.message : String(e));
        if (e && e.code === 429) lastCloudAttempt = Date.now() + 60000;
        state.cloud.checkedAt = new Date().toLocaleString('ru-RU');
        saveState(); renderCloud(); renderCloudStatus();
        if (!options.silent) toast('Не удалось свериться с Яндекс.Диском: ' + state.cloud.error, 'err');
        return false;
      } finally {
        cloudSyncPromise = null;
      }
    })();
    return cloudSyncPromise;
  }

  function syncBeforeCalculate() {
    if (!state || !state.cloud) return;
    syncCloud({ silent:true }).then(function (changed) {
      if (changed) toast('Смета пересчитана с новыми данными Яндекс.Диска', 'ok');
    });
  }

  function renderNavCounts() {
    var count = Object.keys(state.selection).filter(function (k) { return state.selection[k].selected; }).length;
    var el = $('#catalogCount'); if (el) el.textContent = count;
    var est = $('#estimateCount'); if (est) est.textContent = count;
  }

  function renderOverview() {
    var c = calcLines();
    var s = c.sum;
    var perM2 = state.params.area ? s.base / state.params.area : 0;
    var paramTotal = $('#paramTotal'); if (paramTotal) paramTotal.textContent = compact(s.base);
    var paramRange = $('#paramTotalRange'); if (paramRange) paramRange.textContent = compact(s.min) + ' – ' + compact(s.max);
    var paramPerM2 = $('#paramPerM2'); if (paramPerM2) paramPerM2.textContent = money(perM2);
    $('#heroTotal').textContent = compact(s.base);
    $('#heroRange').textContent = compact(s.min) + ' – ' + compact(s.max);
    $('#statArea').textContent = nf(state.params.area) + ' м²';
    $('#statPerM2').textContent = money(perM2);
    $('#statItems').textContent = c.lines.length;
    var cloud = state.cloud || defaultCloud();
    var cloudActive = !!cloud.snapshot;
    $('#statLoaded').textContent = cloudActive ? 'Диск · ' + (cloud.checkedAt || 'загружено') : (state.priceMeta.loaded ? 'прайс ' + state.priceMeta.date : 'демо-оценки');
    var pillClass = 'status-pill';
    var pillText = 'Демо-данные';
    if (cloudActive) {
      pillClass += cloud.status === 'error' ? ' err' : ' ok';
      pillText = cloudStatusLabel();
    } else if (state.priceMeta.loaded) {
      pillClass += ' ok'; pillText = 'Прайс загружен';
    }
    $('#statusPill').className = pillClass;
    $('#statusPill').innerHTML = '<span class="dot"></span>' + esc(pillText);
    $('#dataHint').textContent = cloudActive
      ? 'Яндекс.Диск: ' + (cloud.file || 'таблица') + ' · проверено ' + (cloud.checkedAt || '—') + ' · ' +
        (cloud.firstLoad ? 'загружено ' + (cloud.remote ? cloud.remote.items.length : 0) + ' позиций' : 'изменений: ' + (cloud.changes || []).length) +
        (cloud.error ? ' · ' + cloud.error : '')
      : (state.priceMeta.loaded
        ? 'Файл: ' + state.priceMeta.file + ' · позиций с ценами: ' + state.priceMeta.priced + (state.priceMeta.hidden ? ' · скрытых цен: ' + state.priceMeta.hidden : '')
        : 'Перед расчётом приложение сверяется с таблицей на Яндекс.Диске.');
    $('#dataMeta').innerHTML = '<span>Формат: <b>' + (state.priceMeta.format || 'демо') + '</b></span><span>Позиций: <b>' + state.items.filter(function(i){return i.id<143;}).length + '</b></span>';

    var presets = $('#presetRow');
    presets.innerHTML = Object.keys(DATA.presets).map(function (key) {
      var p = DATA.presets[key];
      var sum = estimatePreset(key);
      return '<button class="preset' + (state.preset === key ? ' active' : '') + '" data-preset="' + key + '">' +
        '<div class="preset-icon">✦</div><div class="preset-title">' + esc(p.title) + '</div>' +
        '<div class="preset-sub">' + esc(p.subtitle) + '</div>' +
        '<div class="preset-price">' + compact(sum) + '</div></button>';
    }).join('');

    var bench = closestBenchmark();
    if (bench) {
      var scale = Math.max(bench.max, s.max) * 1.08;
      var curLeft = Math.min(100, (s.base / scale) * 100);
      $('#benchList').innerHTML = state.benchmarks.slice(0,6).map(function (b) {
        var left = (b.min / scale) * 100;
        var width = ((b.max - b.min) / scale) * 100;
        return '<div class="bench-row"><div><div class="bench-name">' + esc(b.scenario) + '</div><div class="bench-area">' + nf(b.area) + ' м²</div></div>' +
          '<div class="bench-area">' + money(b.min) + '</div>' +
          '<div class="bench-track" role="img" aria-label="Диапазон ' + esc(b.scenario) + ': ' + money(b.min) + ' – ' + money(b.max) + '"><div class="bench-fill" style="left:' + left + '%;width:' + width + '%"></div></div>' +
          '<div class="bench-cost">' + compact(b.base) + '</div></div>';
      }).join('') +
      '<div class="legend"><span><i style="background:linear-gradient(90deg,#8b6cff,#22d3ee)"></i>рыночный диапазон (мин → макс)</span><span>Ваш расчёт: <b style="color:#fff">' + compact(s.base) + '</b> (' + Math.round(curLeft) + '% шкалы)</span></div>' +
      '<div class="hint" style="margin-top:12px">Ближайший контрольный сценарий: <b style="color:var(--text)">' + esc(bench.scenario) + '</b>. ' + esc(bench.note || '') + '</div>';
    } else {
      $('#benchList').innerHTML = '<div class="empty">Контрольные бюджеты не загружены.</div>';
    }
    renderNavCounts();
  }

  function renderParams() {
    var p = state.params;
    var html = [
      field('area','Площадь дома, м²','number',p.area,'min="20" max="1000" step="1"'),
      field('floors','Этажность','select',p.floors,'<option value="1"'+(p.floors==1?' selected':'')+'>1 этаж</option><option value="2"'+(p.floors==2?' selected':'')+'>2 этажа</option><option value="3"'+(p.floors==3?' selected':'')+'>3 этажа</option>'),
      field('rooms','Комнаты','number',p.rooms,'min="1" max="20"'),
      field('baths','Санузлы','number',p.baths,'min="1" max="10"'),
      field('ceiling','Высота потолков, м','number',p.ceiling,'min="2.2" max="4" step="0.1"'),
      field('windowArea','Площадь остекления, м²','number',p.windowArea,'min="4" max="120" step="1"'),
      '<div class="field"><label>Сложность кровли</label><select class="select" data-param="roof"><option value="simple"'+(p.roof==='simple'?' selected':'')+'>Простая двускатная</option><option value="complex"'+(p.roof==='complex'?' selected':'')+'>Сложная / мансарда</option></select></div>',
      '<div class="field"><label>Толщина утепления</label><select class="select" data-param="insulation"><option value="100"'+(p.insulation==100?' selected':'')+'>100 мм</option><option value="150"'+(p.insulation==150?' selected':'')+'>150 мм</option><option value="200"'+(p.insulation==200?' selected':'')+'>200 мм</option><option value="250"'+(p.insulation==250?' selected':'')+'>250 мм</option></select></div>',
      '<div class="field"><label>Тип фундамента</label><select class="select" data-param="foundation"><option value="screw"'+(p.foundation==='screw'?' selected':'')+'>Винтовые сваи</option><option value="jb"'+(p.foundation==='jb'?' selected':'')+'>ЖБ сваи</option><option value="slab"'+(p.foundation==='slab'?' selected':'')+'>Монолитная плита</option><option value="ushp"'+(p.foundation==='ushp'?' selected':'')+'>УШП</option></select></div>',
      field('piles','Количество свай / опор','number',p.piles,'min="4" max="120"'),
      field('terraceArea','Площадь террасы, м²','number',p.terraceArea,'min="0" max="100"'),
      '<div class="field full"><label>Региональный коэффициент: <b class="region-val">' + p.region + '%</b></label><div class="range-wrap"><input type="range" data-param="region" min="70" max="150" step="5" value="' + p.region + '"><span class="range-val">' + p.region + '%</span></div><div class="hint">100% — базовый регион; диапазон 70–150%.</div></div>'
    ].join('');
    $('#paramsForm').innerHTML = html;
    $$('#paramsForm [data-param]').forEach(function (el) {
      el.addEventListener('input', function () {
        var key = el.getAttribute('data-param');
        var v = el.type === 'range' ? +el.value : (el.tagName === 'SELECT' ? el.value : numOr(el.value, state.params[key]));
        state.params[key] = v;
        var rv = $('.region-val'); if (rv) rv.textContent = v + '%';
        var rangev = $('.range-val'); if (rangev && key === 'region') rangev.textContent = v + '%';
        saveState(); renderOverview(); renderEstimate(); syncBeforeCalculate();
      });
    });
  }
  function field(key,label,type,value,attrs) {
    if (type === 'select') return '<div class="field"><label>'+label+'</label><select class="select" data-param="'+key+'">'+attrs+'</select></div>';
    return '<div class="field"><label>'+label+'</label><input class="input" type="'+type+'" data-param="'+key+'" value="'+value+'" '+attrs+'></div>';
  }

  function sectionList() {
    var out = [];
    state.items.forEach(function (it) { if (it.id < 143 && out.indexOf(it.section) < 0) out.push(it.section); });
    return out;
  }

  function filteredItems() {
    var q = normalize(ui.query);
    return state.items.filter(function (it) {
      if (it.id >= 143) return false;
      if (ui.filter !== 'all' && it.section !== ui.filter) return false;
      if (ui.onlySelected && !(state.selection[it.id] && state.selection[it.id].selected)) return false;
      if (q && normalize(it.name + ' ' + it.subsection + ' ' + it.section + ' ' + it.unit).indexOf(q) < 0) return false;
      return true;
    });
  }

  function renderCatalog() {
    var chips = ['all'].concat(sectionList());
    $('#filterChips').innerHTML = chips.map(function (sec) {
      var label = sec === 'all' ? 'Все разделы' : sec.replace(/^\d+\.\s*/,'');
      return '<button class="chip' + (ui.filter === sec ? ' active' : '') + '" data-filter="' + esc(sec) + '">' + esc(label) + '</button>';
    }).join('') + '<button class="chip' + (ui.onlySelected ? ' active' : '') + '" data-filter="__selected">✓ Только выбранные</button>';

    var items = filteredItems();
    var groups = {};
    items.forEach(function (it) { (groups[it.section] = groups[it.section] || []).push(it); });
    var html = '';
    Object.keys(groups).forEach(function (sec) {
      html += '<div class="group-head">' + esc(sec) + ' · ' + groups[sec].length + '</div>';
      html += groups[sec].map(function (it) {
        var s = sel(it.id);
        var q = s.qty != null ? s.qty : quantity(it);
        var line = {
          item:it, qty:q, mode:s.mode || 'base',
          rate:{min:price(it,'min'),base:price(it,'base'),max:price(it,'max')},
          isPercent:normalize(it.unit).indexOf('%')>=0
        };
        var total = line.isPercent ? line.rate[line.mode] : line.qty * line.rate[line.mode];
        var factor = state.params.region / 100;
        if (!line.isPercent) total *= factor;
        return '<div class="item' + (s.selected ? ' selected' : '') + '" data-id="' + it.id + '">' +
          '<input class="item-check" type="checkbox" data-act="toggle" ' + (s.selected ? 'checked' : '') + ' aria-label="Выбрать">' +
          '<div class="item-main"><div class="item-name" title="' + esc(it.name) + '">' + esc(it.name) + '</div>' +
          '<div class="item-sub"><span class="tag">' + esc(it.subsection || it.type) + '</span><span>' + esc(it.unit) + '</span>' +
          (it.hidden ? '<span class="tag hidden-price">цена из демо-оценки</span>' : '') + '</div></div>' +
          '<div class="qty"><button data-act="minus">−</button><input type="number" min="0" step="' + (line.isPercent ? '0.5' : '1') + '" value="' + round1(q) + '" data-act="qty"><button data-act="plus">+</button></div>' +
          '<select class="mode-select" data-act="mode"><option value="min"'+(line.mode==='min'?' selected':'')+'>мин</option><option value="base"'+(line.mode==='base'?' selected':'')+'>база</option><option value="max"'+(line.mode==='max'?' selected':'')+'>макс</option></select>' +
          '<div class="item-price">' + money(line.rate[line.mode]) + '<small>' + (line.isPercent ? 'ставка' : 'за ' + esc(it.unit)) + '</small></div>' +
          '<div class="item-total">' + money(total) + '<small>' + (line.isPercent ? '% сметы' : nf(q) + ' × ' + esc(it.unit)) + '</small></div></div>';
      }).join('');
    });
    $('#catalogList').innerHTML = html || '<div class="empty"><b>Ничего не найдено</b>Измените запрос или сбросьте фильтры.</div>';
    $('#catalogShown').textContent = items.length;
    renderNavCounts();
  }

  function renderEstimate() {
    var c = calcLines();
    var lines = c.lines.slice().sort(function (a,b) { return a.item.id - b.item.id; });
    var tbody = lines.map(function (l) {
      return '<tr><td class="section-cell">' + esc(l.section) + '</td>' +
        '<td>' + esc(l.item.name) + '<div class="hint">' + esc(l.item.subsection) + '</div></td>' +
        '<td class="muted-cell">' + esc(l.item.unit) + '</td>' +
        '<td class="num-cell">' + nf(l.displayQty) + '</td>' +
        '<td class="num-cell">' + money(l.unitPrice) + '</td>' +
        '<td class="num-cell">' + money(l.total) + '</td></tr>';
    }).join('');
    $('#estimateTable').innerHTML = '<table><thead><tr><th>Раздел</th><th>Позиция</th><th>Ед.</th><th class="num-cell">Кол-во</th><th class="num-cell">Цена</th><th class="num-cell">Сумма</th></tr></thead>' +
      '<tbody>' + (tbody || '<tr><td colspan="6" class="empty">Выберите позиции в разделе «Пожелания клиента».</td></tr>') + '</tbody></table>';

    var totals = $('#estimateTotals');
    if (totals) {
      totals.innerHTML = '<div class="total-row"><span>Итого по смете</span><b>' + money(c.sum.base) + '</b></div>' +
        '<div class="total-row"><span>Минимум / максимум</span><b>' + compact(c.sum.min) + ' / ' + compact(c.sum.max) + '</b></div>' +
        '<div class="total-row"><span>Стоимость 1 м²</span><b>' + money(state.params.area ? c.sum.base/state.params.area : 0) + '</b></div>';
    }

    var keys = Object.keys(c.breakdown).sort(function (a,b) {
      var na = parseInt((/^(\d+)/.exec(a) || [])[1], 10) || 999;
      var nb = parseInt((/^(\d+)/.exec(b) || [])[1], 10) || 999;
      return na - nb || a.localeCompare(b, 'ru');
    });
    var total = c.sum.base || 1;
    var acc = 0;
    var stops = [];
    var legend = keys.map(function (k, i) {
      var val = c.breakdown[k].base;
      var color = SECTION_COLORS[state.items.findIndex(function (x) { return x.section === k; }) % SECTION_COLORS.length];
      var start = acc / total * 100;
      acc += val;
      var end = acc / total * 100;
      stops.push(color + ' ' + start.toFixed(2) + '% ' + end.toFixed(2) + '%');
      return '<div class="legend-row"><i style="background:' + color + '"></i><span>' + esc(k) + '</span><b>' + compact(val) + '</b></div>';
    }).join('');
    $('#donut').style.background = 'conic-gradient(' + (stops.join(',') || '#1d2637 0 100%') + ')';
    $('#donutCenterValue').textContent = compact(c.sum.base);
    $('#chartLegend').innerHTML = legend || '<div class="hint">Нет выбранных позиций.</div>';
    $('#estimateCount').textContent = lines.length;
  }

  function renderPrice() {
    var m = state.priceMeta;
    $('#priceFileName').textContent = m.loaded ? m.file : 'Демо-данные (встроенная оценка)';
    $('#priceFileMeta').textContent = m.loaded
      ? m.format + ' · загружено ' + m.date + ' · листов/таблиц обработано'
      : 'Загрузите XLSX или CSV с колонками «Наименование позиции», «Базовая цена, ₽»';
    $('#priceSummary').innerHTML = [
      ['Позиций',state.items.length],
      ['С ценами',state.items.filter(function(i){return i.priceSource==='price';}).length],
      ['Демо-цен',state.items.filter(function(i){return i.priceSource==='demo';}).length],
      ['Контрольных бюджетов',state.benchmarks.length]
    ].map(function (x) { return '<div class="mini-stat"><span>'+x[0]+'</span><b>'+x[1]+'</b></div>'; }).join('');

    var q = normalize($('#priceSearch').value || '');
    var list = state.items.filter(function (it) { return !q || normalize(it.name+' '+it.section+' '+it.subsection).indexOf(q)>=0; });
    if (!ui.showAllPrices) list = list.slice(0,40);
    $('#priceTable').innerHTML = '<thead><tr><th>ID</th><th>Раздел / позиция</th><th>Ед.</th><th class="num-cell">Мин</th><th class="num-cell">База</th><th class="num-cell">Макс</th><th>Источник</th></tr></thead><tbody>' +
      list.map(function (it) {
        return '<tr><td class="muted-cell">' + it.id + '</td><td>' + esc(it.name) + '<div class="hint">' + esc(it.section) + ' · ' + esc(it.subsection) + '</div></td>' +
          '<td class="muted-cell">' + esc(it.unit) + '</td>' +
          [['min','Минимальная цена'],['base','Базовая цена'],['max','Максимальная цена']].map(function (p) {
            return '<td class="num-cell"><input class="input" style="height:30px;width:110px;text-align:right" type="number" min="0" step="1" value="' + (it[p[0]] == null ? '' : it[p[0]]) + '" data-price-id="' + it.id + '" data-price-key="' + p[0] + '" aria-label="' + p[1] + '"></td>';
          }).join('') +
          '<td><span class="badge ' + (it.priceSource==='price' ? 'green' : 'amber') + '">' + (it.priceSource==='price' ? 'прайс' : 'демо') + '</span></td></tr>';
      }).join('') + '</tbody>';
    $('#showAllPrices').textContent = ui.showAllPrices ? 'Свернуть таблицу' : 'Показать все ' + state.items.length + ' позиций';

    $('#sourcesCount').textContent = state.sources.length;
    $('#sourceTable').innerHTML = state.sources.length ? '<thead><tr><th>Источник</th><th>Использовано</th><th>Проверка</th></tr></thead><tbody>' +
      state.sources.map(function (s) { return '<tr><td><a class="link" href="' + esc(s.source) + '" target="_blank" rel="noreferrer">' + esc(s.source) + '</a></td><td class="muted-cell">' + esc(s.use) + '</td><td class="muted-cell">' + esc(s.date) + '</td></tr>'; }).join('') + '</tbody>'
      : '<tr><td class="empty">Источники не загружены.</td></tr>';
  }

  function renderCloudStatus() {
    var c = state && state.cloud ? state.cloud : defaultCloud();
    var label = cloudStatusLabel();
    var mini = $('#cloudMini');
    if (mini) {
      mini.className = 'cloud-mini ' + c.status;
      mini.innerHTML = '<span class="cloud-mini-dot"></span><span>Яндекс.Диск: <b>' + esc(label) + '</b>' + (c.checkedAt ? ' · ' + esc(c.checkedAt) : '') + '</span>';
    }
    var top = $('#cloudTopStatus');
    if (top) { top.textContent = label; top.className = 'cloud-top ' + c.status; }
    ['cloudSyncBtn','cloudSyncTop'].forEach(function (id) {
      var b = $('#' + id); if (b) b.disabled = c.status === 'checking';
    });
  }

  function renderCloud() {
    var c = state && state.cloud ? state.cloud : defaultCloud();
    function setText(sel, value) { var el = $(sel); if (el) el.textContent = value; }

    var pill = $('#cloudStatusPill');
    if (pill) {
      var cls = c.status === 'error' ? 'err' : (c.status === 'ok' || c.status === 'unchanged') ? 'ok' : (c.status === 'checking' ? 'checking' : '');
      pill.className = 'status-pill cloud-pill ' + cls;
      pill.innerHTML = '<span class="dot"></span>' + esc(cloudStatusLabel());
    }
    setText('#cloudChecked', c.checkedAt || 'ещё не проверялось');
    setText('#cloudFile', c.file || CLOUD_URL);
    setText('#cloudModified', c.lastModified || '—');
    setText('#cloudSignature', c.signature ? c.signature.slice(0, 10) : '—');
    setText('#cloudError', c.error || '');
    var errBox = $('#cloudError'); if (errBox) errBox.style.display = c.error ? 'block' : 'none';

    var changes = c.changes || [];
    var navCount = $('#cloudNavCount'); if (navCount) navCount.textContent = c.status === 'checking' ? '…' : String(changes.length);
    var changesCount = $('#cloudChangesCount');
    if (changesCount) changesCount.textContent = c.firstLoad
      ? 'загружено ' + (c.remote ? c.remote.items.length : 0) + ' позиций'
      : String(changes.length) + ' за всё время';

    var summary = $('#cloudSummary');
    if (summary) {
      if (c.remote) {
        var rows = [
          ['Статус', cloudStatusLabel()],
          ['Позиций в таблице', c.remote.items.length],
          ['Позиций с ценами', c.remote.priced],
          ['Контрольных бюджетов', c.remote.benchmarks.length],
          ['Источников', c.remote.sources.length],
          ['Хэш данных', c.signature ? c.signature.slice(0, 10) : '—']
        ];
        summary.innerHTML = rows.map(function (x) {
          return '<div class="mini-stat"><span>' + esc(x[0]) + '</span><b>' + esc(String(x[1])) + '</b></div>';
        }).join('');
      } else {
        summary.innerHTML = '<div class="empty" style="grid-column:1/-1">Данные ещё не загружены — нажмите «Сверить сейчас».</div>';
      }
    }

    var changeList = $('#cloudChanges');
    if (changeList) {
      if (!changes.length && c.firstLoad) {
        changeList.innerHTML = '<div class="empty"><b>Первая загрузка выполнена</b>Из таблицы взято ' + (c.remote ? c.remote.items.length : 0) +
          ' позиций, ' + (c.remote ? c.remote.priced : 0) + ' с ценами. При следующей проверке здесь появятся только реальные изменения «было → стало».</div>';
      } else if (!changes.length) {
        changeList.innerHTML = '<div class="empty">Изменений нет. Данные в приложении совпадают с таблицей.</div>';
      } else {
        var shown = ui.showAllCloudChanges ? changes : changes.slice(0, 25);
        var kindLabels = { 'new':'добавлено', 'price':'цена', 'field':'поле', 'removed':'удалено', 'bench':'бюджет' };
        changeList.innerHTML = shown.map(function (ch) {
          return '<div class="change-row ' + esc(ch.kind) + '">' +
            '<span class="change-kind">' + esc(kindLabels[ch.kind] || ch.kind) + '</span>' +
            '<div class="change-main"><b>' + esc(ch.name || ('ID ' + (ch.id || '—'))) + '</b><span>' + esc(ch.field) + (ch.id ? ' · ID ' + ch.id : '') + '</span></div>' +
            '<div class="change-diff"><span class="diff-old">' + esc(ch.from) + '</span><span class="diff-arrow">→</span><span class="diff-new">' + esc(ch.to) + '</span></div>' +
            '<span class="change-time">' + esc(ch.at || '') + '</span></div>';
        }).join('') + (changes.length > shown.length
          ? '<div class="hint" style="padding:10px 14px">Показаны ' + shown.length + ' последних изменений из ' + changes.length + '.</div>' : '');
      }
    }
    var showChanges = $('#showAllCloudChanges');
    if (showChanges) showChanges.textContent = ui.showAllCloudChanges ? 'Свернуть' : 'Показать все (' + changes.length + ')';

    var items = c.remote ? c.remote.items : [];
    var q = normalize(ui.cloudQuery);
    var changedIds = {};
    changes.forEach(function (ch) { if (ch.id) changedIds[ch.id] = true; });
    var filtered = items.filter(function (it) {
      return !q || normalize(it.name + ' ' + it.section + ' ' + it.subsection + ' ' + it.unit).indexOf(q) >= 0;
    });
    if (!ui.showAllCloudData && !q) filtered = filtered.slice(0, 40);
    var table = $('#cloudTable');
    if (table) {
      table.innerHTML = '<thead><tr><th>ID</th><th>Позиция из таблицы</th><th>Ед.</th><th class="num-cell">Мин</th><th class="num-cell">База</th><th class="num-cell">Макс</th><th>Статус</th><th>Сверка</th></tr></thead><tbody>' +
        (filtered.length ? filtered.map(function (it) {
          return '<tr' + (changedIds[it.id] ? ' class="row-changed"' : '') + '><td class="muted-cell">' + it.id + '</td>' +
            '<td>' + esc(it.name) + '<div class="hint">' + esc(it.section) + ' · ' + esc(it.subsection) + '</div></td>' +
            '<td class="muted-cell">' + esc(it.unit) + '</td>' +
            '<td class="num-cell">' + money(it.min) + '</td><td class="num-cell">' + money(it.base) + '</td><td class="num-cell">' + money(it.max) + '</td>' +
            '<td>' + esc(it.status || '—') + '</td>' +
            '<td>' + (changedIds[it.id] ? '<span class="badge amber">изменено</span>' : '<span class="badge green">актуально</span>') + '</td></tr>';
        }).join('') : '<tr><td colspan="8" class="empty">Нет данных.</td></tr>') + '</tbody>';
    }
    setText('#cloudShown', filtered.length + ' из ' + items.length);
    var showData = $('#showAllCloudData');
    if (showData) showData.textContent = ui.showAllCloudData ? 'Свернуть таблицу' : 'Показать все ' + items.length;
  }

  function renderAll() {
    renderOverview(); renderParams(); renderCatalog(); renderEstimate(); renderPrice();
    renderCloudStatus(); renderCloud();
  }

  function switchView(view) {
    ui.view = view;
    $$('.view').forEach(function (v) { v.classList.toggle('active', v.getAttribute('data-view') === view); });
    $$('.nav-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-view') === view); });
    $('.content').scrollTop = 0;
  }

  function toast(msg, kind) {
    var el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.innerHTML = '<span class="t-icon">' + (kind === 'err' ? '⚠' : kind === 'ok' ? '✓' : 'ℹ') + '</span><span>' + esc(msg) + '</span>';
    $('#toasts').appendChild(el);
    setTimeout(function () { el.style.opacity = '0'; el.style.transform = 'translateX(24px)'; setTimeout(function(){el.remove();},260); }, 3800);
  }

  function openModal() {
    $('#loaderModal').classList.add('open');
    $('#dropzone').classList.remove('drag');
  }
  function closeModal() { $('#loaderModal').classList.remove('open'); }

  async function handleFile(file) {
    if (!file) return;
    draft = null;
    $('#loaderPreview').innerHTML = '<div class="empty"><span class="spinner"></span><p style="margin-top:12px">Читаем таблицу…</p></div>';
    $('#applyPrice').disabled = true;
    try {
      var result = await PARSER.parseFile(file, DATA.items);
      draft = result;
      var rows = result.items.slice(0,10).map(function (it) {
        return '<tr><td>' + it.id + '</td><td>' + esc(it.name) + '</td><td>' + esc(it.unit) + '</td><td class="num-cell">' + (it.priceSource === 'price' ? money(it.base) : '<span class="badge amber">скрыта</span>') + '</td></tr>';
      }).join('');
      $('#loaderPreview').innerHTML = '<div class="hint" style="margin-bottom:10px">Найдено листов/таблиц: ' + result.sheets + '. Формат: ' + result.format + '</div>' +
        '<div class="price-summary"><div class="mini-stat"><span>Позиций</span><b>' + result.items.length + '</b></div>' +
        '<div class="mini-stat"><span>С ценами</span><b>' + result.priced + '</b></div>' +
        '<div class="mini-stat"><span>Скрытых цен</span><b>' + result.hidden + '</b></div>' +
        '<div class="mini-stat"><span>Бюджетов</span><b>' + result.benchmarks.length + '</b></div></div>' +
        (result.hidden ? '<div class="hint" style="margin-top:12px;color:var(--amber)">Часть цен в файле скрыта — для этих позиций останутся демо-оценки. Вы сможете изменить их вручную в разделе «Прайс».</div>' : '') +
        '<div class="table-wrap" style="margin-top:14px;max-height:230px"><table><thead><tr><th>ID</th><th>Позиция</th><th>Ед.</th><th class="num-cell">База</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
      $('#applyPrice').disabled = false;
    } catch (e) {
      $('#loaderPreview').innerHTML = '<div class="empty"><b>Не удалось прочитать файл</b>' + esc(e.message || e) + '</div>';
      toast(e.message || 'Ошибка чтения файла', 'err');
    }
  }

  function applyPrice() {
    if (!draft) return;
    var byId = {};
    state.items.forEach(function (it) { byId[it.id] = it; });
    var oldSelection = state.selection;
    var merged = draft.items.map(function (it) {
      var old = byId[it.id] || {};
      return Object.assign({}, old, it, {
        min: it.min != null ? it.min : old.min,
        base: it.base != null ? it.base : old.base,
        max: it.max != null ? it.max : old.max,
        priceSource: it.priceSource
      });
    });
    // Если в файле нет новых позиций, оставляем исходный справочник, но обновляем цены.
    merged.forEach(function (it) { byId[it.id] = it; });
    state.items = DATA.items.map(function (it) { var x = byId[it.id]; return x ? Object.assign({}, it, x) : it; });
    if (draft.benchmarks.length) state.benchmarks = draft.benchmarks;
    if (draft.sources.length) state.sources = draft.sources;
    state.selection = oldSelection;
    state.priceMeta = {
      loaded:true, file:$('#fileInput').files && $('#fileInput').files[0] ? $('#fileInput').files[0].name : 'прайс.xlsx',
      date:new Date().toLocaleString('ru-RU'), format:draft.format, hidden:draft.hidden, priced:draft.priced
    };
    saveState(); renderAll(); closeModal();
    toast('Прайс загружен. Смета пересчитана.', 'ok');
  }

  function exportCSV() {
    var c = calcLines();
    var rows = [['Раздел','Позиция','Подраздел','Единица','Количество','Цена за ед., ₽','Сумма, ₽','Минимум, ₽','Максимум, ₽','Источник цены']];
    c.lines.forEach(function (l) {
      rows.push([l.section,l.item.name,l.item.subsection,l.item.unit,round1(l.displayQty),Math.round(l.unitPrice),Math.round(l.total),Math.round(l.min),Math.round(l.max),l.item.priceSource === 'price' ? 'прайс' : 'демо']);
    });
    rows.push(['','','','','','ИТОГО',Math.round(c.sum.base),Math.round(c.sum.min),Math.round(c.sum.max),'']);
    var csv = '\uFEFF' + rows.map(function (r) { return r.map(function (v) { return '"' + String(v == null ? '' : v).replace(/"/g,'""') + '"'; }).join(';'); }).join('\r\n');
    var blob = new Blob([csv], {type:'text/csv;charset=utf-8'});
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'Смета_каркасный_дом.csv';
    a.click();
    setTimeout(function(){ URL.revokeObjectURL(a.href); }, 1000);
    toast('Смета выгружена в CSV', 'ok');
  }

  function initEvents() {
    $$('.nav-btn').forEach(function (b) { b.addEventListener('click', function () { switchView(b.getAttribute('data-view')); }); });
    $$('[data-go]').forEach(function (b) { b.addEventListener('click', function () { switchView(b.getAttribute('data-go')); }); });
    $('#loadDataBtn').addEventListener('click', openModal);
    $('#loadDataBtnTop').addEventListener('click', openModal);
    $('#cloudSyncBtn').addEventListener('click', function () { syncCloud({ force:true }); });
    $('#cloudSyncTop').addEventListener('click', function () { switchView('cloud'); syncCloud({ force:true }); });
    $('#cloudSearch').addEventListener('input', function (e) { ui.cloudQuery = e.target.value; renderCloud(); });
    $('#showAllCloudData').addEventListener('click', function () { ui.showAllCloudData = !ui.showAllCloudData; renderCloud(); });
    $('#showAllCloudChanges').addEventListener('click', function () { ui.showAllCloudChanges = !ui.showAllCloudChanges; renderCloud(); });
    $('#modalClose').addEventListener('click', closeModal);
    $('#cancelPrice').addEventListener('click', closeModal);
    $('#applyPrice').addEventListener('click', applyPrice);
    $('#fileInput').addEventListener('change', function (e) { handleFile(e.target.files[0]); });
    ['chooseFile','chooseFile2'].forEach(function (id) {
      $('#' + id).addEventListener('click', function (e) { e.stopPropagation(); $('#fileInput').click(); });
    });
    ['dropzone','modalDropzone'].forEach(function (id) {
      var dz = $('#' + id);
      dz.addEventListener('click', function () { $('#fileInput').click(); });
      ['dragenter','dragover'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); }); });
      ['dragleave','drop'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('drag'); }); });
      dz.addEventListener('drop', function (e) { if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); });
    });

    $('#projectTitle').value = state.project;
    $('#projectTitle').addEventListener('input', function (e) { state.project = e.target.value; saveState(); });
    $('#resetBtn').addEventListener('click', function () {
      if (!confirm('Сбросить выбранные позиции и вернуть демо-цены?')) return;
      state = defaultState(); saveState(); renderAll(); switchView('overview'); toast('Расчёт сброшен', 'ok'); syncCloud({ force:true });
    });
    ['exportBtn','exportBtn2'].forEach(function (id) { $('#' + id).addEventListener('click', exportCSV); });
    ['printBtn','printBtn2'].forEach(function (id) { $('#' + id).addEventListener('click', function () { window.print(); }); });

    $('#presetRow').addEventListener('click', function (e) {
      var b = e.target.closest('[data-preset]'); if (!b) return;
      applyPreset(state, b.getAttribute('data-preset')); saveState(); renderAll();
      toast('Пакет «' + DATA.presets[b.getAttribute('data-preset')].title + '» применён', 'ok');
      syncBeforeCalculate();
    });

    $('#filterChips').addEventListener('click', function (e) {
      var b = e.target.closest('[data-filter]'); if (!b) return;
      var f = b.getAttribute('data-filter');
      if (f === '__selected') ui.onlySelected = !ui.onlySelected;
      else { ui.filter = f; ui.onlySelected = false; }
      renderCatalog();
    });
    $('#clearFilters').addEventListener('click', function () { ui.filter='all'; ui.onlySelected=false; renderCatalog(); });

    $('#catalogList').addEventListener('change', function (e) {
      var row = e.target.closest('.item'); if (!row) return;
      var id = +row.getAttribute('data-id');
      var s = sel(id);
      if (e.target.getAttribute('data-act') === 'toggle') s.selected = e.target.checked;
      if (e.target.getAttribute('data-act') === 'mode') s.mode = e.target.value;
      if (e.target.getAttribute('data-act') === 'qty') s.qty = Math.max(0, numOr(e.target.value, 0));
      if (s.selected) state.preset = '';
      saveState(); renderCatalog(); renderOverview(); renderEstimate(); syncBeforeCalculate();
    });
    $('#catalogList').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-act="minus"],[data-act="plus"]'); if (!btn) return;
      var row = btn.closest('.item'); var id = +row.getAttribute('data-id');
      var input = row.querySelector('[data-act="qty"]');
      var step = input.step && parseFloat(input.step) < 1 ? 0.5 : 1;
      var v = numOr(input.value, quantity(state.items.find(function (x) { return x.id === id; })));
      v = Math.max(0, v + (btn.getAttribute('data-act') === 'plus' ? step : -step));
      sel(id).qty = v; sel(id).selected = true; state.preset = '';
      saveState(); renderCatalog(); renderOverview(); renderEstimate(); syncBeforeCalculate();
    });

    $('#priceSearch').addEventListener('input', renderPrice);
    $('#showAllPrices').addEventListener('click', function () { ui.showAllPrices = !ui.showAllPrices; renderPrice(); });
    $('#priceTable').addEventListener('change', function (e) {
      var el = e.target.closest('[data-price-id]'); if (!el) return;
      var item = state.items.find(function (x) { return x.id === +el.getAttribute('data-price-id'); });
      if (!item) return;
      item[el.getAttribute('data-price-key')] = Math.max(0, numOr(el.value, 0));
      item.priceSource = 'manual';
      item.hidden = false;
      saveState(); renderPrice(); renderOverview(); renderEstimate(); renderCatalog();
      toast('Цена обновлена', 'ok');
      syncBeforeCalculate();
    });
    $('#resetPriceBtn').addEventListener('click', function () {
      if (!confirm('Вернуть исходные демо-цены? Загруженный прайс будет удалён.')) return;
      state.items = clone(DATA.items);
      state.benchmarks = clone(DATA.benchmarks);
      state.sources = clone(DATA.sources);
      state.priceMeta = defaultState().priceMeta;
      saveState(); renderAll(); toast('Демо-цены восстановлены', 'ok');
    });
    $('#loaderModal').addEventListener('click', function (e) { if (e.target === $('#loaderModal')) closeModal(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });
  }

  function init() {
    state = loadState();
    initEvents();
    renderAll();
    switchView('overview');
    var saved = $('#savedAt'); if (saved) saved.textContent = 'готово к работе';
    syncCloud({ force:true, silent:true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
