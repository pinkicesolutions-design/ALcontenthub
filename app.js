/* Content Hub — browser app. Plain JS, no build step. Rules live in core.js. */
(function () {
  'use strict';
  var H = window.HubCore;
  var DEFAULTS = window.HUB_CONFIG || {};

  // ------------------------------------------------------------ helpers
  function $(s, el) { return (el || document).querySelector(s); }
  function $$(s, el) { return Array.prototype.slice.call((el || document).querySelectorAll(s)); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  };
  function toast(msg, err) {
    var t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); t.textContent = msg;
    $('#toasts').appendChild(t); setTimeout(function () { t.remove(); }, err ? 7000 : 3500);
  }
  function fmtTime(iso) { if (!iso) return ''; var d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
  function uid() { return Math.random().toString(36).slice(2, 10); }
  function download(name, text, type) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: type || 'application/json' }));
    a.download = name; document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
    return Promise.resolve(fallbackCopy(text));
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    var ok = false; try { ok = document.execCommand('copy'); } catch (e) { /* ignore */ } ta.remove(); return ok;
  }
  function assetUrl(u) {
    var m = /drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?id=)([\w-]+)/.exec(u || '');
    if (m) return 'https://drive.google.com/thumbnail?id=' + m[1] + '&sz=w800';
    if (u && !/^(https?:|data:|blob:)/.test(u) && state.data.settings.asset_base_url) return state.data.settings.asset_base_url + u;
    return u;
  }
  function isImage(u) { return /drive\.google\.com|\.(png|jpe?g|gif|webp|avif)(\?|$)|^data:image/i.test(u || ''); }

  // ------------------------------------------------------------ config (multi-brand connections)
  var CFG_KEY = 'contentHub.v2.config';
  var cfg = store.get(CFG_KEY, null) || { connections: [], active: null, user: '' };
  if (DEFAULTS.apiUrl && !cfg.connections.some(function (c) { return c.apiUrl === DEFAULTS.apiUrl; })) {
    cfg.connections.push({ id: uid(), label: DEFAULTS.label || 'Brand', mode: 'sheet', apiUrl: DEFAULTS.apiUrl, key: DEFAULTS.key || '' });
  }
  function saveCfg() { store.set(CFG_KEY, cfg); }
  function activeConn() { return cfg.connections.filter(function (c) { return c.id === cfg.active; })[0] || cfg.connections[0] || null; }

  // ------------------------------------------------------------ backends
  function emptyData(brand) {
    return { items: [], log: [], brand: brand || { name: 'My Brand', code: 'HUB', looks: [] }, lists: H.clone(H.DEFAULT_LISTS),
      settings: { source_of_truth: 'hub', draft_method: 'manual', brand_code: (brand && brand.code) || 'HUB' } };
  }

  function LocalBackend(conn) {
    var key = 'contentHub.v2.data.' + conn.id;
    function read() { var d = store.get(key, null) || emptyData(); d.items = d.items.map(H.normalizeItem); return d; }
    function write(d) { if (!store.set(key, d)) toast('Browser storage is full or blocked — export a backup now.', true); }
    function ctx() { return { by: cfg.user || 'me', source: 'hub', policy: 'hub' }; }
    return {
      kind: 'local',
      load: function () { var d = read(); var fix = H.reconcile(d.items, 'hub'); if (fix.length) { d.log = fix.concat(d.log); write(d); } return Promise.resolve(Object.assign({ ok: true }, d)); },
      decide: function (decisions) {
        var d = read(), r = H.applyDecisions(d.items, decisions, ctx());
        if (r.ok) { d.log = r.log.concat(d.log); write(d); r.verified = true; }
        return Promise.resolve(r);
      },
      edit: function (edits) { var d = read(), r = H.applyEdits(d.items, edits, ctx()); d.log = r.log.concat(d.log); write(d); return Promise.resolve(r); },
      request: function (req) {
        var d = read(), r = H.createRequest(d.items, req, { brand_code: d.settings.brand_code || d.brand.code }, ctx());
        d.log = r.log.concat(d.log); write(d); return Promise.resolve(r);
      },
      upload: function (id, file, rev) {
        return new Promise(function (res) {
          if (file.size > 1.5e6) return res({ ok: false, error: 'In browser-only mode files over 1.5 MB cannot be stored. Paste a Drive or Canva link instead, or connect a Google Sheet.' });
          var fr = new FileReader();
          fr.onload = function () {
            var d = read(), it = d.items.filter(function (x) { return x.id === id; })[0];
            var r = H.applyEdits(d.items, [{ id: id, expected_revision: rev, fields: { asset_urls: H.toList(it.asset_urls).concat([fr.result]), asset_status: 'Attached' } }], ctx());
            d.log = r.log.concat(d.log); write(d); res({ ok: r.ok, error: r.conflicts[0] && r.conflicts[0].reason });
          };
          fr.readAsDataURL(file);
        });
      },
      saveSettings: function (p) {
        var d = read();
        if (p.settings) Object.assign(d.settings, p.settings);
        if (p.brand) { var lists = p.brand.lists; d.brand = H.clone(p.brand); delete d.brand.lists; if (lists) mergeLists(d.lists, lists); }
        if (p.lists) Object.assign(d.lists, p.lists);
        write(d); return this.load();
      },
      importData: function (p) {
        var d = read(), byId = {};
        d.items.forEach(function (it, i) { byId[it.id] = i; });
        (p.items || []).forEach(function (raw) { var it = H.normalizeItem(raw); if (it.id in byId) d.items[byId[it.id]] = it; else d.items.push(it); });
        d.log = (p.log || []).concat(d.log);
        if (p.brand) { var lists = p.brand.lists; d.brand = H.clone(p.brand); delete d.brand.lists; if (lists) mergeLists(d.lists, lists); if (p.brand.code) d.settings.brand_code = p.brand.code; }
        write(d); return Promise.resolve({ ok: true, imported: (p.items || []).length });
      },
      generate: function () { return Promise.resolve({ ok: false, error: 'API drafting needs a connected Google Sheet (the key is stored server-side, never in the browser).' }); },
      testNotify: function () { return Promise.resolve({ ok: false, error: 'Notifications need a connected Google Sheet.' }); },
      wipe: function () { try { localStorage.removeItem(key); } catch (e) { /* ignore */ } }
    };
  }

  function mergeLists(target, add) {
    Object.keys(add).forEach(function (k) { target[k] = (target[k] || []).concat((add[k] || []).filter(function (v) { return (target[k] || []).indexOf(v) === -1; })); });
  }

  function SheetBackend(conn) {
    function get(params) {
      var u = new URL(conn.apiUrl);
      Object.keys(params).forEach(function (k) { u.searchParams.set(k, params[k]); });
      u.searchParams.set('key', conn.key);
      return fetch(u.toString(), { redirect: 'follow' }).then(parse);
    }
    function post(body) {
      body.key = conn.key; body.by = cfg.user || 'hub';
      // text/plain avoids a CORS preflight, which Apps Script cannot answer.
      return fetch(conn.apiUrl, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) }).then(parse);
    }
    function parse(r) {
      return r.text().then(function (t) {
        try { return JSON.parse(t); } catch (e) {
          throw new Error(/<html/i.test(t) ? 'The sheet returned a Google sign-in page. Redeploy the web app with "Who has access: Anyone".' : 'Unexpected reply from the sheet.');
        }
      });
    }
    return {
      kind: 'sheet',
      ping: function () { return get({ action: 'ping' }); },
      load: function () { return get({ action: 'load' }); },
      decide: function (decisions) { return post({ action: 'decide', decisions: decisions }); },
      edit: function (edits) { return post({ action: 'edit', edits: edits }); },
      request: function (req) { return post({ action: 'request', request: req }); },
      upload: function (id, file, rev) {
        if (file.size > 35e6) return Promise.resolve({ ok: false, error: 'File is over 35 MB. Upload it to Drive yourself and paste the link.' });
        return new Promise(function (res, rej) {
          var fr = new FileReader();
          fr.onload = function () { post({ action: 'upload', id: id, expected_revision: rev, filename: file.name, mimeType: file.type, data: String(fr.result).split(',')[1] }).then(res, rej); };
          fr.readAsDataURL(file);
        });
      },
      saveSettings: function (p) { return post(Object.assign({ action: 'settings' }, p)); },
      importData: function (p) { return post({ action: 'import', items: p.items, log: p.log, brand: p.brand }); },
      generate: function (id) { return post({ action: 'generate', id: id }); },
      testNotify: function () { return post({ action: 'test_notify' }); }
    };
  }

  // ------------------------------------------------------------ state
  var state = {
    backend: null, conn: null, data: emptyData(), loading: false, error: '', lastSync: null,
    tab: 'review', stage: null, search: '', filter: { platform: '', media_type: '' }, selected: {}, drawer: null
  };

  function connect(conn) {
    state.conn = conn;
    state.backend = conn.mode === 'sheet' ? SheetBackend(conn) : LocalBackend(conn);
    cfg.active = conn.id; saveCfg();
    state.selected = {}; state.stage = null;
    return refresh();
  }

  function refresh(quiet) {
    if (!state.backend) return Promise.resolve();
    state.loading = true; renderSync();
    return state.backend.load().then(function (d) {
      if (!d.ok) throw new Error(d.error || 'Could not load');
      d.items = (d.items || []).map(H.normalizeItem);
      d.lists = d.lists || H.clone(H.DEFAULT_LISTS);
      d.settings = d.settings || {};
      d.brand = d.brand || {};
      state.data = d; state.error = ''; state.lastSync = new Date();
      if (state.conn && d.brand.name && state.conn.label !== d.brand.name) { state.conn.label = d.brand.name; saveCfg(); }
      // Drop selections whose items moved.
      Object.keys(state.selected).forEach(function (id) { var it = byId(id); if (!it || it.stage !== state.selected[id]) delete state.selected[id]; });
    }).catch(function (e) { state.error = e.message || String(e); if (!quiet) toast(state.error, true); })
      .then(function () { state.loading = false; applyTheme(); render(); });
  }

  function byId(id) { return state.data.items.filter(function (it) { return it.id === id; })[0]; }

  function applyTheme() {
    var b = state.data.brand || {}, c = b.colors || {}, root = document.documentElement.style;
    var map = { primary: '--primary', accent: '--accent', gold: '--gold' };
    Object.keys(map).forEach(function (k) { if (c[k]) root.setProperty(map[k], c[k]); else root.removeProperty(map[k]); });
    if (!window.matchMedia('(prefers-color-scheme: dark)').matches) {
      if (c.background) root.setProperty('--bg', c.background); else root.removeProperty('--bg');
      if (c.ink) root.setProperty('--ink', c.ink); else root.removeProperty('--ink');
    }
    var name = b.name || (state.conn && state.conn.label) || 'Content Hub';
    $('#brandName').textContent = name;
    document.title = name + ' · Content Hub';
    var logo = $('#logo');
    if (b.logo_url) { logo.style.backgroundImage = 'url("' + b.logo_url + '")'; logo.textContent = ''; }
    else { logo.style.backgroundImage = ''; logo.textContent = name.charAt(0).toUpperCase(); }
  }

  // ------------------------------------------------------------ render root
  function render() {
    renderSync(); renderSwitch();
    $$('#tabs button').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === state.tab); });
    var main = $('#main');
    if (!state.conn) { $('#tabs').hidden = true; $('.top-actions').hidden = true; main.innerHTML = onboardingView(); bindOnboarding(); renderBulk(); return; }
    $('#tabs').hidden = false; $('.top-actions').hidden = false;
    var views = { review: reviewView, library: libraryView, requests: requestsView, activity: activityView, settings: settingsView };
    main.innerHTML = (state.error ? '<div class="notice err">' + esc(state.error) + ' <button class="btn small" data-act="retry">Retry</button></div>' : '') + views[state.tab]();
    bindMain();
    renderBulk();
    if (state.drawer) renderDrawer();
  }

  function renderSync() {
    var el = $('#syncStatus');
    if (!state.conn) { el.innerHTML = ''; return; }
    var sheet = state.conn.mode === 'sheet';
    var dot = state.error ? 'err' : sheet ? '' : 'local';
    var label = state.loading ? 'Syncing…' : state.error ? 'Not synced' :
      (sheet ? 'Google Sheet' : 'This browser only') + (state.lastSync ? ' · ' + state.lastSync.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');
    var sot = sheet ? ' · source of truth: ' + (state.data.settings.source_of_truth === 'hub' ? 'hub' : 'sheet') : '';
    el.innerHTML = '<span class="dot ' + dot + '"></span>' + esc(label + sot) +
      (state.data.sheet ? ' · <a href="' + esc(state.data.sheet.url) + '" target="_blank" rel="noopener">Open sheet</a>' : '');
  }

  function renderSwitch() {
    var sel = $('#brandSwitch');
    sel.innerHTML = cfg.connections.map(function (c) { return '<option value="' + c.id + '"' + (state.conn && c.id === state.conn.id ? ' selected' : '') + '>' + esc(c.label + (c.mode === 'local' ? ' (browser)' : '')) + '</option>'; }).join('') +
      '<option value="__add">+ Add a brand…</option>';
    sel.hidden = !state.conn;
  }

  // ------------------------------------------------------------ onboarding
  function onboardingView() {
    return '<div class="onboard"><h1>Set up your Content Hub</h1><p class="hint">Each brand gets its own hub connection. You can add more brands later from the brand menu.</p>' +
      '<div class="cards">' +
      '<div class="card"><h3>Connect a Google Sheet</h3><p class="hint">Recommended. The sheet stores everything, so you can work in the sheet, the hub, or both.</p>' +
      '<label>Web app URL</label><input id="obUrl" placeholder="https://script.google.com/macros/s/…/exec">' +
      '<label>Hub key</label><input id="obKey" placeholder="from Content Hub › Connection info">' +
      '<div class="row" style="margin-top:.8rem"><button class="btn primary" data-act="ob-sheet">Connect</button></div>' +
      '<p class="hint">Don\'t have the sheet yet? Follow <b>SETUP.md</b> (about 5 minutes).</p></div>' +
      '<div class="card"><h3>Use it in this browser</h3><p class="hint">No sheet needed. Data stays in this browser; export to CSV or move it to a sheet later.</p>' +
      '<label>Brand name</label><input id="obName" placeholder="e.g. Ashley Lauren">' +
      '<div class="row" style="margin-top:.8rem"><button class="btn" data-act="ob-local">Start</button></div></div>' +
      '<div class="card"><h3>Import a file</h3><p class="hint">A Content Hub backup, a brand profile, or an older hub handoff export. Opens in browser mode; connect a sheet any time and push it up.</p>' +
      '<input type="file" id="obFile" accept=".json,application/json"></div>' +
      '</div><label style="margin-top:1.4rem">Your name (shown in the activity log)</label><input id="obUser" value="' + esc(cfg.user) + '" style="max-width:320px"></div>';
  }

  function bindOnboarding() {
    function user() { cfg.user = $('#obUser').value.trim(); saveCfg(); }
    $('#main').onclick = function (e) {
      var act = e.target.dataset.act;
      if (act === 'ob-sheet') { user(); addSheet($('#obUrl').value.trim(), $('#obKey').value.trim()); }
      if (act === 'ob-local') { user(); addLocal($('#obName').value.trim() || 'My Brand'); }
    };
    $('#obFile').onchange = function (e) { user(); var f = e.target.files[0]; if (f) readJsonFile(f).then(function (j) { importAny(j, true); }); };
  }

  function addSheet(url, key) {
    if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) return toast('That doesn\'t look like an Apps Script web app URL (it should start with https://script.google.com/).', true);
    if (!key) return toast('Paste the hub key too.', true);
    var conn = { id: uid(), label: 'Brand', mode: 'sheet', apiUrl: url, key: key };
    SheetBackend(conn).ping().then(function (r) {
      if (!r.ok) throw new Error(r.error || 'Connection refused');
      conn.label = r.brand || 'Brand'; cfg.connections.push(conn); saveCfg(); toast('Connected to ' + conn.label); connect(conn);
    }).catch(function (e) { toast('Could not connect: ' + e.message, true); });
  }

  function addLocal(name, brand) {
    var conn = { id: uid(), label: name, mode: 'local' };
    cfg.connections.push(conn); saveCfg();
    var b = brand || { name: name, code: name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'HUB', looks: [] };
    var d = emptyData(b);
    if (b.lists) { mergeLists(d.lists, b.lists); delete d.brand.lists; }
    store.set('contentHub.v2.data.' + conn.id, d);
    return connect(conn);
  }

  function readJsonFile(f) {
    return new Promise(function (res) {
      var fr = new FileReader();
      fr.onload = function () { try { res(JSON.parse(fr.result)); } catch (e) { toast('That file is not valid JSON.', true); } };
      fr.readAsText(f);
    });
  }

  /** Accepts: v2 backup {format:'content-hub-backup'}, legacy handoff {catalog,decisions}, or a brand profile. */
  function importAny(j, createConn) {
    var payload;
    if (j && j.format === 'content-hub-backup') payload = { items: j.items, log: j.log, brand: j.brand };
    else if (j && j.catalog && j.decisions) {
      var m = H.migrateLegacy(j, { assetBaseUrl: '' });
      payload = { items: m.items, log: m.log, brand: null };
      if (/ashley lauren/i.test(j.project || '')) toast('Tip: also import brands/ashley-lauren.brand.json to load the brand profile.');
    } else if (j && j.name && (j.voice !== undefined || j.colors)) payload = { items: [], log: [], brand: j };
    else return toast('Unrecognised file. Use a hub backup, legacy handoff, or brand profile.', true);
    var go = createConn || !state.backend ? addLocal((payload.brand && payload.brand.name) || (j.project || 'Imported brand').replace(/ Content Hub$/i, ''), payload.brand) : Promise.resolve();
    return go.then(function () {
      return confirmModal('Import ' + payload.items.length + ' item(s)' + (payload.brand ? ' and the brand profile' : '') + ' into ' + (state.data.brand.name || 'this hub') + '?',
        state.backend.kind === 'sheet' ? 'Rows with the same id in the sheet are replaced. Other rows are untouched.' : 'Items with the same id are replaced.', null, payload.items.map(function (i) { return i.id; }));
    }).then(function (ok) {
      if (!ok) return;
      return state.backend.importData(payload).then(function (r) {
        if (!r.ok) throw new Error(r.error || 'Import failed');
        toast('Imported ' + (r.imported || 0) + ' item(s).'); return refresh();
      });
    }).catch(function (e) { toast(e.message, true); });
  }

  // ------------------------------------------------------------ review view
  function visibleItems() {
    var q = state.search.toLowerCase(), f = state.filter;
    return state.data.items.filter(function (it) {
      if (H.isLibrary(it)) return false;
      if (it.stage !== state.stage) return false;
      if (f.platform && it.platform !== f.platform) return false;
      if (f.media_type && it.media_type !== f.media_type) return false;
      if (q && (it.id + ' ' + it.post_id + ' ' + it.title + ' ' + it.copy + ' ' + it.caption + ' ' + it.note).toLowerCase().indexOf(q) === -1) return false;
      return true;
    }).sort(function (a, b) { return (a.date + a.post_id + a.id).localeCompare(b.date + b.post_id + b.id); });
  }

  function reviewView() {
    var items = state.data.items.filter(function (it) { return !H.isLibrary(it); });
    var c = H.counts(items);
    if (!state.stage) state.stage = H.PENDING.filter(function (s) { return c[s]; })[0] || 'Copy review';
    var verify = items.filter(function (it) { return it.flags.indexOf('verify_schedule') !== -1 && it.stage === 'Ready to submit'; }).length;
    var stages = H.PIPELINE.concat(['Saved for later', 'Hold']).map(function (s, i) {
      return (i && i < H.PIPELINE.length ? '<span class="arrow">›</span>' : '') +
        '<button class="stage' + (s === state.stage ? ' active' : '') + (H.PENDING.indexOf(s) !== -1 && c[s] ? ' pending' : '') + '" data-stage="' + esc(s) + '">' + esc(s) + ' <span class="n">' + (c[s] || 0) + '</span></button>';
    }).join('');
    var vis = visibleItems(), groups = {}, order = [];
    vis.forEach(function (it) { if (!groups[it.post_id]) { groups[it.post_id] = []; order.push(it.post_id); } groups[it.post_id].push(it); });
    var opt = function (list, val) { return '<option value="">All</option>' + (list || []).map(function (v) { return '<option' + (v === val ? ' selected' : '') + '>' + esc(v) + '</option>'; }).join(''); };
    var allSel = vis.length && vis.every(function (it) { return state.selected[it.id]; });
    return (verify ? '<div class="notice">' + verify + ' imported item(s) are marked <b>verify schedule</b>. Check whether they already went out before submitting them again; use <i>Mark scheduled</i> for ones that did.</div>' : '') +
      '<div class="stages">' + stages + '</div>' +
      '<div class="toolbar"><input type="search" id="search" placeholder="Search id, copy, notes…" value="' + esc(state.search) + '">' +
      '<select id="fPlatform" aria-label="Platform">' + opt(state.data.lists.platform, state.filter.platform).replace('>All<', '>All platforms<') + '</select>' +
      '<select id="fMedia" aria-label="Media type">' + opt(state.data.lists.media_type, state.filter.media_type).replace('>All<', '>All types<') + '</select>' +
      '<label class="row" style="margin:0;color:var(--ink)"><input type="checkbox" id="selAll"' + (allSel ? ' checked' : '') + (vis.length ? '' : ' disabled') + '> Select all shown (' + vis.length + ')</label></div>' +
      (order.length ? order.map(function (pid) { return groupView(pid, groups[pid]); }).join('') :
        '<div class="empty">Nothing in <b>' + esc(state.stage) + '</b>' + (state.search ? ' matching your search' : '') + '.' +
        (state.stage === 'Requested' ? '<br><br><button class="btn primary" data-act="new-request">+ New request</button>' : '') + '</div>');
  }

  function groupView(pid, items) {
    var all = items.every(function (it) { return state.selected[it.id]; }), f = items[0];
    return '<div class="group"><div class="group-head"><input type="checkbox" data-group="' + esc(pid) + '"' + (all ? ' checked' : '') + ' aria-label="Select whole post">' +
      '<b>' + esc(pid) + '</b><span>' + esc([f.date, f.platform, f.media_type, f.pillar].filter(Boolean).join(' · ')) + '</span>' +
      (items.length > 1 ? '<span class="badge">' + items.length + ' parts</span>' : '') + '</div>' + items.map(itemRow).join('') + '</div>';
  }

  function itemBadges(it) {
    var b = [];
    if (H.COPY_LOCKED.indexOf(it.stage) !== -1 && it.approved_copy_rev && it.approved_copy_rev !== H.copyRevision(it)) b.push('<span class="badge err">changed since approval</span>');
    it.flags.forEach(function (f) { b.push('<span class="badge ' + (f === 'verify_schedule' || f === 'hold' ? 'warn' : '') + '">' + esc(f.replace(/_/g, ' ')) + '</span>'); });
    if (it.stage === 'In production') b.push('<span class="badge ' + (it.asset_status === 'Attached' ? 'ok' : 'warn') + '">' + esc(it.asset_status || 'asset needed') + '</span>');
    if (it.dm_keyword) b.push('<span class="badge">DM ' + esc(it.dm_keyword) + '</span>');
    return b.join('');
  }

  function thumbHtml(it, cls) {
    var u = H.toList(it.asset_urls).filter(isImage)[0];
    return u ? '<div class="' + cls + '" style="background-image:url(&quot;' + esc(assetUrl(u)) + '&quot;)"></div>' : '<div class="' + cls + '">' + esc(it.media_type || it.category || '') + '</div>';
  }

  function itemRow(it) {
    var sel = !!state.selected[it.id];
    return '<div class="item' + (sel ? ' selected' : '') + '" data-open="' + esc(it.id) + '"><input type="checkbox" data-sel="' + esc(it.id) + '"' + (sel ? ' checked' : '') + ' aria-label="Select ' + esc(it.id) + '">' +
      thumbHtml(it, 'thumb') + '<div style="min-width:0"><div class="t">' + esc(it.title || it.id) + '</div><div class="ex">' + esc(it.copy || it.note || '—') + '</div></div>' +
      '<div class="badges">' + itemBadges(it) + '</div></div>';
  }

  // ------------------------------------------------------------ library
  function libraryView() {
    var lib = state.data.items.filter(H.isLibrary);
    if (!lib.length) return '<div class="empty">No photos or approved looks yet. Add items with category “Photo library” or “Avatar gallery” (in the sheet or by import).</div>';
    return H.LIBRARY_CATEGORIES.map(function (cat) {
      var items = lib.filter(function (i) { return i.category === cat; });
      if (!items.length) return '';
      return '<h2>' + esc(cat) + ' <span class="hint">(' + items.length + ')</span></h2><div class="lib" style="margin-bottom:1.5rem">' + items.map(function (it) {
        return '<div class="tile" data-open="' + esc(it.id) + '">' + thumbHtml(it, 'img') + '<div class="cap"><b>' + esc(it.title || it.id) + '</b><br><span class="badge ' + (it.stage === 'Approved library' ? 'ok' : '') + '">' + esc(it.stage) + '</span></div></div>';
      }).join('') + '</div>';
    }).join('');
  }

  // ------------------------------------------------------------ requests
  function requestsView() {
    var L = state.data.lists, s = state.data.settings;
    var opt = function (list, blank) { return (blank ? '<option value="">—</option>' : '') + (list || []).map(function (v) { return '<option>' + esc(v) + '</option>'; }).join(''); };
    var waiting = state.data.items.filter(function (it) { return it.stage === 'Requested'; });
    var method = s.draft_method || 'manual';
    var methodNote = { manual: 'After you add a request, use <b>Open in ChatGPT</b> to draft it in your own ChatGPT account (no API cost), then paste the reply back.',
      chatgpt_task: 'Requests go into the queue your ChatGPT scheduled task reads. Paste its reply below when it runs.',
      api: 'Requests can be drafted automatically with your API key (billed by your provider).' }[method];
    return '<div class="grid2" style="align-items:start">' +
      '<div class="card"><h2>New request</h2><p class="hint">' + methodNote + '</p>' +
      '<div class="grid2"><div><label>First post date</label><input type="date" id="rqDate" value="' + new Date().toISOString().slice(0, 10) + '"></div>' +
      '<div><label>How many posts (one per day)</label><input type="number" id="rqCount" min="1" max="31" value="1"></div>' +
      '<div><label>Media type</label><select id="rqMedia">' + opt(L.media_type) + '</select></div>' +
      '<div><label>Platform</label><select id="rqPlatform">' + opt(L.platform, true) + '</select></div>' +
      '<div><label>Account / scheduler</label><select id="rqAccount">' + opt(L.account, true) + '</select></div>' +
      '<div><label>Content pillar</label><select id="rqPillar">' + opt(L.pillar, true) + '</select></div>' +
      '<div><label>DM keyword</label><select id="rqDm">' + opt(L.dm_keyword, true) + '</select></div>' +
      '<div><label>GHL pipeline</label><select id="rqGhl">' + opt(L.ghl_pipeline, true) + '</select></div></div>' +
      '<label>Topic</label><input id="rqTitle" placeholder="e.g. Cyber Monday and the illusion of urgency">' +
      '<label>Brief for the writer</label><textarea id="rqBrief" placeholder="Angle, audience, must-include points, CTA…"></textarea>' +
      (method === 'api' ? '<label class="row" style="color:var(--ink)"><input type="checkbox" id="rqAuto" style="width:auto"> Draft automatically with the API</label>' : '') +
      '<div class="row" style="margin-top:1rem"><button class="btn primary" data-act="create-request">Add request</button></div></div>' +
      '<div><div class="card"><h2>Waiting for copy <span class="hint">(' + waiting.length + ')</span></h2>' +
      (waiting.length ? waiting.slice(0, 12).map(function (it) {
        return '<div class="row" style="justify-content:space-between;border-bottom:1px solid var(--line);padding:.45rem 0"><span><b class="mono">' + esc(it.post_id) + '</b> ' + esc(it.title || it.note || it.media_type) + '</span>' +
          '<span class="row"><button class="btn small" data-chat="copy" data-id="' + esc(it.id) + '">Open in ChatGPT</button><button class="btn small ghost" data-open="' + esc(it.id) + '">Details</button></span></div>';
      }).join('') + (waiting.length > 12 ? '<p class="hint">…and ' + (waiting.length - 12) + ' more in Review › Requested.</p>' : '') +
        '<div class="row" style="margin-top:.8rem"><button class="btn" data-act="copy-queue">Copy the whole queue as one prompt</button></div>' : '<p class="hint">Nothing waiting.</p>') + '</div>' +
      '<div class="card"><h2>Paste a ChatGPT reply</h2><p class="hint">Paste one reply that covers several posts (e.g. from your scheduled task). Each section must include its post ID. Matched posts move to <b>Copy review</b> — nothing is approved automatically.</p>' +
      '<textarea id="batchPaste" style="min-height:160px" placeholder="AL-20261201-CR1&#10;TITLE: …&#10;COPY: …&#10;CAPTION: …"></textarea>' +
      '<div class="row" style="margin-top:.6rem"><button class="btn primary" data-act="batch-paste">Match and add drafts</button></div></div></div></div>';
  }

  // ------------------------------------------------------------ activity
  function activityView() {
    var log = (state.data.log || []).slice(0, 300);
    if (!log.length) return '<div class="empty">No activity yet.</div>';
    return '<div class="card" style="overflow-x:auto"><table class="log"><thead><tr><th>When</th><th>Item</th><th>Action</th><th>Stage</th><th>Note</th><th>By</th></tr></thead><tbody>' +
      log.map(function (l) {
        return '<tr><td>' + esc(fmtTime(l.ts)) + '</td><td class="mono">' + esc(l.item_id) + '</td><td>' + esc(String(l.action).replace(/_/g, ' ')) + '</td><td>' +
          esc(l.from_stage && l.to_stage && l.from_stage !== l.to_stage ? l.from_stage + ' → ' + l.to_stage : l.to_stage || '') + '</td><td>' + esc(l.note) + '</td><td>' + esc(l.by) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  // ------------------------------------------------------------ settings
  function radio(name, val, opts) {
    return '<div class="choice">' + opts.map(function (o) {
      return '<label><input type="radio" name="' + name + '" value="' + o[0] + '"' + (val === o[0] ? ' checked' : '') + (o[3] ? ' disabled' : '') + '><span><b>' + o[1] + '</b><span class="hint">' + o[2] + '</span></span></label>';
    }).join('') + '</div>';
  }

  function taskInstructions() {
    var d = state.data, b = d.brand || {};
    return 'Every day at ' + ((d.settings.digest_hour || '7') + ':00') + ', open this link and read the whole page:\n' + (d.queueUrl || '[queue link appears once the sheet is connected]') + '\n\n' +
      'It lists ' + (b.name || 'my brand') + '\'s social posts that need copy or graphics. For every "COPY NEEDED" item, write the copy following the instructions on the page, using the exact TITLE / COPY / CAPTION / VISUAL BRIEF format, with the POST ID as a heading. For every "GRAPHIC/VIDEO NEEDED" item, create the image using the on-image text exactly as written.\n' +
      'If the page says nothing is waiting, reply only "Nothing queued today." Never post anything anywhere.';
  }

  function settingsView() {
    var d = state.data, s = d.settings, b = d.brand || {}, sheet = state.conn.mode === 'sheet';
    var colors = b.colors || {};
    var sig = Object.keys(b.signatures || {}).map(function (k) { return k + ': ' + b.signatures[k]; }).join('\n');
    var looks = (b.looks || []).map(function (l) { return [l.id, l.label, l.url].filter(function (x, i) { return i < 2 || x; }).join(' | '); }).join('\n');
    var car = b.carousel || {};
    var field = function (id, label, val, ta, hint) { return '<label for="' + id + '">' + label + '</label>' + (ta ? '<textarea id="' + id + '">' + esc(val) + '</textarea>' : '<input id="' + id + '" value="' + esc(val) + '">') + (hint ? '<p class="hint">' + hint + '</p>' : ''); };
    var method = s.draft_method || 'manual';
    return '' +
      '<div class="card"><h2>Connection</h2>' +
      (sheet ? '<p>Connected to <b>' + esc(d.sheet ? d.sheet.name : 'Google Sheet') + '</b>. ' + (d.sheet ? '<a href="' + esc(d.sheet.url) + '" target="_blank" rel="noopener">Open sheet</a>' : '') + '</p>'
        : '<p>This brand lives <b>only in this browser</b>. Connect a Google Sheet to sync across devices, get notifications, and use ChatGPT tasks.</p>' +
          '<div class="grid2"><div><label>Web app URL</label><input id="cnUrl" placeholder="https://script.google.com/macros/s/…/exec"></div><div><label>Hub key</label><input id="cnKey"></div></div>' +
          '<div class="row" style="margin-top:.6rem"><button class="btn primary" data-act="move-to-sheet">Connect and copy this brand\'s data to the sheet</button></div>') +
      '<label>Your name (activity log)</label><input id="stUser" value="' + esc(cfg.user) + '" style="max-width:320px">' +
      '<div class="row" style="margin-top:.8rem"><button class="btn small" data-act="save-user">Save name</button><button class="btn small danger" data-act="remove-conn">Remove this brand from this browser</button></div></div>' +

      '<div class="card"><h2>Source of truth</h2><p class="hint">Both the sheet and the hub can be edited. This decides who wins when the same item was changed in both places.</p>' +
      radio('sot', sheet ? (s.source_of_truth || 'sheet') : 'hub', [
        ['sheet', 'Google Sheet', 'Sheet edits win. If a row changed in the sheet after you opened it here, your hub edit is stopped and you see the sheet\'s version. Best if you (or a VA) mostly work in the sheet and push content in from other tools.', !sheet],
        ['hub', 'This hub', 'Hub edits win and overwrite newer sheet edits (each overwrite is logged). Best if you work mainly here and use the buttons to send and attach content.', false]
      ]) + '<p class="hint">Either way, approvals are protected: any copy change after approval sends the item back to review.</p></div>' +

      '<div class="card"><h2>How copy and graphics get made</h2>' +
      radio('draft', method, [
        ['manual', 'Me, in my own ChatGPT (no API cost)', 'Every request gets an <b>Open in ChatGPT</b> button that opens chatgpt.com (or the app) with the full brand-aware prompt filled in. Paste the reply back into the hub.'],
        ['chatgpt_task', 'A ChatGPT scheduled task', 'Create one recurring task in ChatGPT that reads your private queue link every morning and drafts everything waiting. Paste its reply into Requests.', !sheet],
        ['api', 'Automatically with my API key', 'The sheet calls Anthropic or OpenAI directly. Fastest, but you pay per use. The key is stored in the sheet\'s script properties, never in the browser.', !sheet]
      ]) +
      (method === 'chatgpt_task' ? '<div class="section"><h3>Set up the ChatGPT task (once)</h3><ol class="hint"><li>In ChatGPT, choose a model that supports Tasks and open a new chat.</li><li>Paste the instructions below and send. ChatGPT confirms the schedule.</li><li>Test it now: ask “run this task now”. If it can\'t open the link, use the daily email digest instead (its links open ChatGPT with each prompt ready).</li></ol>' +
        '<pre class="prompt" id="taskText">' + esc(taskInstructions()) + '</pre><div class="row"><button class="btn" data-act="copy-task">Copy instructions</button><a class="btn" href="https://chatgpt.com/" target="_blank" rel="noopener">Open ChatGPT</a></div>' +
        '<p class="hint">The queue link is read-only and shows only what is waiting. Rotate it from the sheet menu if it ever leaks.</p></div>' : '') +
      (method === 'api' ? '<div class="section grid2"><div><label>Provider</label><select id="apiProvider"><option value="anthropic"' + (s.api_provider !== 'openai' ? ' selected' : '') + '>Anthropic (Claude)</option><option value="openai"' + (s.api_provider === 'openai' ? ' selected' : '') + '>OpenAI</option></select></div>' +
        '<div><label>Model id</label><input id="apiModel" value="' + esc(s.api_model || '') + '"></div><div><label>API key ' + (s.api_key_set ? '(saved — leave blank to keep)' : '') + '</label><input id="apiKey" type="password" autocomplete="off"></div></div>' : '') +
      '<div class="row" style="margin-top:.8rem"><button class="btn primary" data-act="save-flow">Save</button></div></div>' +

      '<div class="card"><h2>Notifications</h2>' + (sheet ? '' : '<p class="notice">Available once a Google Sheet is connected.</p>') +
      '<div class="grid2"><div><label>Email</label><input id="ntEmail" value="' + esc(s.notify_email || '') + '" placeholder="blank = sheet owner"' + (sheet ? '' : ' disabled') + '></div>' +
      '<div><label>Daily digest hour (0–23)</label><input id="ntHour" type="number" min="0" max="23" value="' + esc(s.digest_hour || '7') + '"' + (sheet ? '' : ' disabled') + '></div></div>' +
      '<label class="row" style="color:var(--ink)"><input type="checkbox" id="ntReq" style="width:auto"' + (String(s.notify_on_request).toUpperCase() !== 'FALSE' ? ' checked' : '') + (sheet ? '' : ' disabled') + '> Email me when a request or production job is added</label>' +
      '<label class="row" style="color:var(--ink)"><input type="checkbox" id="ntDigest" style="width:auto"' + (String(s.digest_enabled).toUpperCase() !== 'FALSE' ? ' checked' : '') + (sheet ? '' : ' disabled') + '> Daily digest of everything waiting (each item has a one-tap <i>Open in ChatGPT</i> link — works from your phone)</label>' +
      '<label>Webhook URL (n8n, Zapier, Make, GHL)</label><input id="ntHook" value="' + esc(s.webhook_url || '') + '"' + (sheet ? '' : ' disabled') + '>' +
      '<p class="hint">Sends request, copy_approved, production, media_approved and ready_to_schedule events as JSON. Use it to push approved posts into your scheduler.</p>' +
      '<label>Hub address (for links in emails)</label><input id="ntHubUrl" value="' + esc(s.hub_url || location.href.split('#')[0]) + '"' + (sheet ? '' : ' disabled') + '>' +
      '<div class="row" style="margin-top:.8rem"><button class="btn primary" data-act="save-notify"' + (sheet ? '' : ' disabled') + '>Save</button><button class="btn" data-act="test-notify"' + (sheet ? '' : ' disabled') + '>Send test email</button></div></div>' +

      '<div class="card"><h2>Brand profile</h2><p class="hint">Everything brand-specific lives here, so the same hub works for any brand. These rules are built into every ChatGPT prompt.</p>' +
      '<div class="grid2">' + field('bName', 'Brand name', b.name) + field('bCode', 'Post ID prefix', b.code || s.brand_code, false, 'e.g. AL → AL-20261201-CR1') + '</div>' +
      field('bTagline', 'Positioning', b.tagline) + field('bVoice', 'Voice', b.voice, true) + field('bAud', 'Audiences', b.audiences, true) +
      field('bValues', 'Values / beliefs to respect', b.values, true) + field('bComp', 'Compliance', b.compliance, true) + field('bAvoid', 'Never', b.avoid, true) +
      field('bCta', 'CTA rules', b.cta_rules, true) +
      '<h3 style="margin-top:1rem">Carousel structure</h3>' + field('bC1', 'Slide 1', car.slide1) + field('bC2', 'Slides 2–4', car.slides2to4) + field('bC5', 'Slide 5', car.slide5) +
      '<h3 style="margin-top:1rem">Look</h3><div class="row">' + ['primary', 'accent', 'background', 'ink', 'gold'].map(function (k) {
        return '<label style="margin:0;width:110px">' + k + '<input type="color" data-color="' + k + '" value="' + esc(colors[k] || '#888888') + '" style="height:40px;padding:2px"></label>';
      }).join('') + '</div>' +
      field('bLogo', 'Logo image URL', b.logo_url) + field('bFonts', 'Fonts', b.fonts) + field('bVis', 'Default visual style', b.visual_style, true) + field('bVisAvoid', 'Visual: avoid', b.visual_avoid, true) +
      field('bSig', 'Visual signature per content pillar', sig, true, 'One per line — <code>Pillar name: description</code>. Matched to the post\'s pillar in image prompts.') +
      field('bLooks', 'Approved looks (people/avatars)', looks, true, 'One per line — <code>id | label | image URL (optional)</code>. Image prompts only allow these.') +
      '<div class="row" style="margin-top:.8rem"><button class="btn primary" data-act="save-brand">Save brand profile</button><button class="btn" data-act="export-brand">Export brand profile</button>' +
      '<label class="btn" style="margin:0;color:var(--ink)">Import brand profile<input type="file" id="brandFile" accept=".json" hidden></label></div></div>' +

      '<div class="card"><h2>Dropdown lists</h2><p class="hint">One value per line. ' + (sheet ? 'Saved to the Lists tab; the sheet\'s dropdowns cover every Content row, including blank future rows.' : '') + '</p><div class="grid2">' +
      ['platform', 'account', 'pillar', 'media_type', 'dm_keyword', 'ghl_pipeline', 'asset_status', 'category'].map(function (k) {
        return '<div><label>' + k.replace('_', ' ') + '</label><textarea data-list="' + k + '" style="min-height:110px">' + esc((d.lists[k] || []).join('\n')) + '</textarea></div>';
      }).join('') + '</div><div class="row" style="margin-top:.8rem"><button class="btn primary" data-act="save-lists">Save lists</button></div></div>' +

      '<div class="card"><h2>Data</h2><div class="row">' +
      '<button class="btn" data-act="export-json">Download backup (JSON)</button><button class="btn" data-act="export-csv">Download Content as CSV</button>' +
      '<label class="btn" style="margin:0;color:var(--ink)">Import file…<input type="file" id="importFile" accept=".json" hidden></label></div>' +
      '<p class="hint">Import accepts a hub backup, a brand profile, or an older hub handoff export (it is converted automatically, keeping approvals that still match).</p></div>' +

      '<div class="card"><h2>Add another brand</h2><ol class="hint">' +
      '<li>' + (d.sheet ? '<a href="' + esc(d.sheet.copyUrl) + '" target="_blank" rel="noopener">Make a copy of this sheet</a>' : 'Make a copy of your template sheet') + ' (the script comes with it). Clear the Content and Log tabs in the copy.</li>' +
      '<li>In the copy: <i>Content Hub › Set up / repair</i>, then <i>Deploy › New deployment › Web app</i>.</li>' +
      '<li>Brand menu (top left) › <i>+ Add a brand</i> › paste the new URL and key. Then import a brand profile or fill it in here.</li></ol>' +
      '<p class="hint">Each brand has its own sheet, key, Drive folder and settings, so brands never mix.</p></div>';
  }

  function collectBrand() {
    var b = H.clone(state.data.brand || {});
    var v = function (id) { return $('#' + id).value.trim(); };
    b.name = v('bName'); b.code = v('bCode').toUpperCase(); b.tagline = v('bTagline'); b.voice = v('bVoice'); b.audiences = v('bAud');
    b.values = v('bValues'); b.compliance = v('bComp'); b.avoid = v('bAvoid'); b.cta_rules = v('bCta');
    b.carousel = { slide1: v('bC1'), slides2to4: v('bC2'), slide5: v('bC5') };
    b.colors = {}; $$('[data-color]').forEach(function (i) { b.colors[i.dataset.color] = i.value; });
    b.logo_url = v('bLogo'); b.fonts = v('bFonts'); b.visual_style = v('bVis'); b.visual_avoid = v('bVisAvoid');
    b.signatures = {};
    v('bSig').split('\n').forEach(function (line) { var i = line.indexOf(':'); if (i > 0) b.signatures[line.slice(0, i).trim()] = line.slice(i + 1).trim(); });
    b.looks = v('bLooks').split('\n').map(function (line) { var p = line.split('|').map(function (x) { return x.trim(); }); return p[0] ? { id: p[0], label: p[1] || p[0], url: p[2] || '' } : null; }).filter(Boolean);
    return b;
  }

  // ------------------------------------------------------------ drawer
  function openDrawer(id) { state.drawer = id; renderDrawer(); }
  function closeDrawer() { state.drawer = null; $('#drawer').hidden = true; $('#scrim').hidden = true; }

  function renderDrawer() {
    var it = byId(state.drawer);
    if (!it) return closeDrawer();
    var L = state.data.lists, sel = function (f) {
      var list = (L[f] || []).slice(); if (it[f] && list.indexOf(it[f]) === -1) list.unshift(it[f]);
      return '<select data-f="' + f + '"><option value="">—</option>' + list.map(function (v) { return '<option' + (v === it[f] ? ' selected' : '') + '>' + esc(v) + '</option>'; }).join('') + '</select>';
    };
    var acts = H.allowedActions(it).filter(function (a) { return a !== 'submit_copy'; });
    var method = state.data.settings.draft_method || 'manual';
    var needsCopy = it.stage === 'Requested' || it.stage === 'Copy review' || it.stage === 'Saved for later';
    var needsMedia = it.stage === 'In production';
    var hist = (state.data.log || []).filter(function (l) { return l.item_id === it.id; }).slice(0, 12);
    var assets = H.toList(it.asset_urls);
    var stale = H.COPY_LOCKED.indexOf(it.stage) !== -1 && it.approved_copy_rev && it.approved_copy_rev !== H.copyRevision(it);
    var d = $('#drawer');
    d.innerHTML = '<div class="head"><div><div class="mono">' + esc(it.id) + (it.post_id !== it.id ? ' · post ' + esc(it.post_id) : '') + '</div>' +
      '<h2 style="margin:.2rem 0">' + esc(it.title || it.id) + '</h2><span class="badge">' + esc(it.stage) + '</span> ' + itemBadges(it) + '</div>' +
      '<button class="btn ghost" data-act="close" aria-label="Close">✕</button></div>' +
      (stale ? '<div class="notice err">The copy changed after it was approved. It must be re-approved before it can move on.</div>' : '') +
      (acts.length ? '<div class="row">' + acts.map(function (a) { return '<button class="btn' + (a === 'approve' || a === 'submit' || a === 'request_production' || a === 'submit_media' ? ' primary' : '') + '" data-decide="' + a + '">' + esc(H.ACTIONS[a].label) + '</button>'; }).join('') + '</div>' : '') +
      (it.note ? '<p class="hint" style="margin-top:.6rem"><b>Note:</b> ' + esc(it.note) + '</p>' : '') +

      (needsCopy || needsMedia ? '<div class="section"><h3>' + (needsMedia ? 'Make the graphic / video' : 'Draft the copy') + '</h3>' +
        '<div class="row"><button class="btn accent" data-chat="' + (needsMedia ? 'visual' : 'copy') + '" data-id="' + esc(it.id) + '">Open in ChatGPT</button>' +
        '<button class="btn" data-copyprompt="' + (needsMedia ? 'visual' : 'copy') + '">Copy prompt</button>' +
        (needsMedia ? '<a class="btn" href="https://www.canva.com/" target="_blank" rel="noopener">Open Canva</a>' : '') +
        (needsCopy && method === 'api' && state.conn.mode === 'sheet' && it.stage === 'Requested' ? '<button class="btn" data-act="api-draft">Draft with API</button>' : '') + '</div>' +
        (needsCopy ? '<label>Paste ChatGPT\'s reply</label><textarea id="pasteReply" placeholder="TITLE: …&#10;COPY: …&#10;CAPTION: …&#10;VISUAL BRIEF: …"></textarea><div class="row" style="margin-top:.5rem"><button class="btn primary" data-act="use-reply">Use this draft</button></div>' : '') +
        '</div>' : '') +

      '<div class="section"><h3>Assets</h3><div class="assets">' + (assets.length ? assets.map(function (u) {
        return '<a href="' + esc(u.indexOf('data:') === 0 ? '#' : assetUrl(u)) + '" target="_blank" rel="noopener">' + (isImage(u) ? '<div class="thumb" style="background-image:url(&quot;' + esc(assetUrl(u)) + '&quot;)"></div>' : '<div class="thumb">file</div>') + '</a>';
      }).join('') : '<p class="hint">None yet.</p>') + '</div>' +
      '<div class="row" style="margin-top:.6rem"><label class="btn" style="margin:0;color:var(--ink)">Upload file' + (state.conn.mode === 'sheet' ? ' to Drive' : '') + '<input type="file" id="upFile" hidden></label>' +
      '<input id="assetLink" placeholder="or paste a Drive / Canva / image link" style="flex:1;min-width:180px"><button class="btn" data-act="add-link">Add link</button></div></div>' +

      '<div class="section"><h3>Content</h3>' +
      '<label>Title</label><input data-f="title" value="' + esc(it.title) + '">' +
      '<label>' + (it.media_type === 'Reel' || it.media_type === 'Video' ? 'Script (exact spoken words)' : it.media_type === 'Carousel' ? 'Slides' : 'Copy / on-image text') + '</label><textarea data-f="copy" style="min-height:140px">' + esc(it.copy) + '</textarea>' +
      '<label>Caption</label><textarea data-f="caption">' + esc(it.caption) + '</textarea>' +
      '<label>Visual brief</label><textarea data-f="visual_brief">' + esc(it.visual_brief) + '</textarea>' +
      '<div class="grid2"><div><label>Date</label><input type="date" data-f="date" value="' + esc(it.date) + '"></div><div><label>Platform</label>' + sel('platform') + '</div>' +
      '<div><label>Account / scheduler</label>' + sel('account') + '</div><div><label>Media type</label>' + sel('media_type') + '</div>' +
      '<div><label>Pillar</label>' + sel('pillar') + '</div><div><label>Category</label>' + sel('category') + '</div>' +
      '<div><label>DM keyword</label>' + sel('dm_keyword') + '</div><div><label>GHL pipeline</label>' + sel('ghl_pipeline') + '</div>' +
      '<div><label>Asset status</label>' + sel('asset_status') + '</div><div><label>Flags</label><input data-f="flags" value="' + esc(it.flags.join(', ')) + '" placeholder="hold, scheduled, do_not_recreate"></div></div>' +
      '<label>Note</label><textarea data-f="note" style="min-height:60px">' + esc(it.note) + '</textarea>' +
      '<div class="row" style="margin-top:.8rem"><button class="btn primary" data-act="save-item">Save changes</button>' +
      (H.COPY_LOCKED.indexOf(it.stage) !== -1 ? '<span class="hint">Changing title, copy, caption or visual brief sends this back to Copy review.</span>' : '') + '</div></div>' +

      '<div class="section history"><h3>History</h3>' + (hist.length ? hist.map(function (l) { return '<div>' + esc(fmtTime(l.ts)) + ' — ' + esc(String(l.action).replace(/_/g, ' ')) + (l.to_stage && l.from_stage !== l.to_stage ? ' → ' + esc(l.to_stage) : '') + (l.note ? ': ' + esc(l.note) : '') + (l.by ? ' <i>(' + esc(l.by) + ')</i>' : '') + '</div>'; }).join('') : 'No history yet.') +
      '<p class="mono" style="margin-top:.6rem">revision ' + esc(it.revision.slice(0, 12)) + '</p></div>';
    d.hidden = false; $('#scrim').hidden = false;
    bindDrawer(it);
  }

  function bindDrawer(it) {
    var d = $('#drawer');
    d.onclick = function (e) {
      var t = e.target.closest('button,[data-act]'); if (!t) return;
      if (t.dataset.act === 'close') return closeDrawer();
      if (t.dataset.decide) return decide([it], t.dataset.decide);
      if (t.dataset.chat) return openChat(it, t.dataset.chat);
      if (t.dataset.copyprompt) return copyText(t.dataset.copyprompt === 'visual' ? H.visualPrompt(it, state.data.brand) : H.copyPrompt(it, state.data.brand)).then(function () { toast('Prompt copied.'); });
      if (t.dataset.act === 'save-item') {
        var fields = {};
        $$('[data-f]', d).forEach(function (el) { var f = el.dataset.f, v = el.value; if (String(f === 'flags' ? it.flags.join(', ') : it[f] || '') !== v) fields[f] = v; });
        if (!Object.keys(fields).length) return toast('No changes.');
        return runEdit([{ id: it.id, expected_revision: it.revision, fields: fields }], 'Saved.');
      }
      if (t.dataset.act === 'use-reply') {
        var parsed = H.parseDraft($('#pasteReply').value);
        if (!parsed.copy && !parsed.caption) return toast('Paste ChatGPT\'s reply first.', true);
        if (it.stage === 'Requested' || it.stage === 'Saved for later') return decide([it], 'submit_copy', parsed);
        return runEdit([{ id: it.id, expected_revision: it.revision, fields: parsed }], 'Draft updated.');
      }
      if (t.dataset.act === 'add-link') {
        var link = $('#assetLink').value.trim();
        if (!/^https?:\/\//.test(link)) return toast('Paste a full link starting with https://', true);
        return runEdit([{ id: it.id, expected_revision: it.revision, fields: { asset_urls: H.toList(it.asset_urls).concat([link]), asset_status: 'Attached' } }], 'Asset linked.');
      }
      if (t.dataset.act === 'api-draft') {
        t.disabled = true; t.textContent = 'Drafting…';
        return state.backend.generate(it.id).then(function (r) { if (!r.ok) throw new Error((r.errors || [r.error]).join(' ')); toast('Draft ready for review.'); return refresh(true); }).catch(function (e) { toast(e.message, true); t.disabled = false; t.textContent = 'Draft with API'; });
      }
    };
    var up = $('#upFile', d);
    if (up) up.onchange = function () {
      var f = up.files[0]; if (!f) return;
      toast('Uploading ' + f.name + '…');
      state.backend.upload(it.id, f, it.revision).then(function (r) { if (!r.ok) throw new Error(r.error || 'Upload failed'); toast('Uploaded.'); return refresh(true); }).catch(function (e) { toast(e.message, true); });
    };
  }

  function openChat(it, kind) {
    var prompt = kind === 'visual' ? H.visualPrompt(it, state.data.brand) : H.copyPrompt(it, state.data.brand);
    var q = encodeURIComponent(prompt);
    copyText(prompt);
    var long = q.length > 7500, a = document.createElement('a');
    a.href = long ? 'https://chatgpt.com/' : 'https://chatgpt.com/?q=' + q; a.target = '_blank'; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
    toast(long ? 'Prompt copied (too long for a link) — paste it into ChatGPT.' : 'Opened ChatGPT with the prompt (also copied).');
  }

  // ------------------------------------------------------------ mutations
  function runEdit(edits, okMsg) {
    return state.backend.edit(edits).then(function (r) {
      if (r.error) throw new Error(r.error);
      if (r.conflicts && r.conflicts.length) toast(r.conflicts.map(function (c) { return c.id + ': ' + c.reason; }).join(' '), true);
      else toast(okMsg);
      var moved = (r.log || []).filter(function (l) { return l.action === 'copy_changed' || l.action === 'media_changed'; });
      if (moved.length) toast(moved.length + ' item(s) went back to review because approved content changed.');
      return refresh(true);
    }).catch(function (e) { toast(e.message, true); });
  }

  function decide(items, action, fields) {
    var a = H.ACTIONS[action];
    var bad = items.filter(function (it) { return !H.targetStage(action, it); });
    if (bad.length) return toast('"' + a.label + '" isn\'t available for ' + bad.map(function (b) { return b.id; }).join(', '), true);
    var needNote = !!a.needsNote;
    var bulk = items.length > 1 || action === 'submit' || action === 'mark_scheduled';
    var go = (bulk || needNote) ? confirmModal(a.label + ' — ' + items.length + ' item(s)',
      action === 'submit' ? 'Posts already flagged scheduled or sent to drafts are refused. After saving, the hub reads the sheet back to verify.' :
        action === 'approve' && items.some(function (i) { return i.stage === 'Copy review'; }) ? 'Copy approval is not media approval and does not schedule anything.' : 'Every selected revision is re-checked; if any changed, nothing is saved.',
      needNote ? 'Note for the writer (required)' : 'Note (optional)', items.map(function (i) { return i.id + '  ·  ' + i.stage; }), needNote)
      : Promise.resolve({ note: '' });
    return go.then(function (res) {
      if (!res) return;
      var decisions = items.map(function (it) { return { id: it.id, revision: it.revision, action: action, note: res.note || '', fields: fields }; });
      return state.backend.decide(decisions).then(function (r) {
        if (!r.ok) { toast((r.errors || [r.error || 'Not saved']).join(' '), true); return refresh(true); }
        toast(a.label + ': ' + items.length + ' item(s) saved' + (r.verified ? ' and verified.' : '.'));
        items.forEach(function (i) { delete state.selected[i.id]; });
        return refresh(true);
      });
    }).catch(function (e) { toast(e.message, true); });
  }

  function confirmModal(title, body, noteLabel, ids, noteRequired) {
    return new Promise(function (resolve) {
      var m = $('#modal');
      m.innerHTML = '<h2>' + esc(title) + '</h2><p class="hint">' + esc(body || '') + '</p>' +
        (ids && ids.length ? '<div class="idlist">' + ids.map(esc).join('<br>') + '</div>' : '') +
        (noteLabel ? '<label>' + esc(noteLabel) + '</label><textarea id="mNote"></textarea>' : '') +
        '<div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" data-m="no">Cancel</button><button class="btn primary" data-m="yes">Confirm</button></div>';
      m.onclick = function (e) {
        var b = e.target.dataset.m; if (!b) return;
        var note = $('#mNote') ? $('#mNote').value.trim() : '';
        if (b === 'yes' && noteRequired && !note) { toast('Add a note first.', true); return; }
        m.close(); resolve(b === 'yes' ? (noteLabel ? { note: note } : true) : null);
      };
      m.oncancel = function () { resolve(null); };
      m.showModal();
    });
  }

  // ------------------------------------------------------------ bulk bar
  function selectedItems() { return Object.keys(state.selected).map(byId).filter(Boolean); }
  function renderBulk() {
    var bar = $('#bulkbar'), items = selectedItems();
    if (!items.length || state.tab !== 'review') { bar.hidden = true; return; }
    var common = H.allowedActions(items[0]).filter(function (a) { return a !== 'submit_copy' && items.every(function (it) { return H.targetStage(a, it); }); });
    bar.innerHTML = '<b>' + items.length + ' selected</b>' + common.map(function (a) { return '<button class="btn small' + (a === 'approve' ? ' primary' : '') + '" data-bulk="' + a + '">' + esc(H.ACTIONS[a].label) + '</button>'; }).join('') +
      '<button class="btn small" data-bulk="__clear">Clear</button>';
    bar.hidden = false;
    bar.onclick = function (e) {
      var a = e.target.dataset.bulk; if (!a) return;
      if (a === '__clear') { state.selected = {}; return render(); }
      decide(selectedItems(), a);
    };
  }

  // ------------------------------------------------------------ main bindings
  function bindMain() {
    var main = $('#main');
    main.onclick = function (e) {
      var t = e.target;
      if (t.matches('input[type=checkbox][data-sel]')) { e.stopPropagation(); var it = byId(t.dataset.sel); if (t.checked) state.selected[it.id] = it.stage; else delete state.selected[it.id]; return render(); }
      if (t.matches('input[type=checkbox][data-group]')) {
        visibleItems().filter(function (i) { return i.post_id === t.dataset.group; }).forEach(function (i) { if (t.checked) state.selected[i.id] = i.stage; else delete state.selected[i.id]; });
        return render();
      }
      if (t.id === 'selAll') { visibleItems().forEach(function (i) { if (t.checked) state.selected[i.id] = i.stage; else delete state.selected[i.id]; }); return render(); }
      var st = t.closest('[data-stage]'); if (st) { state.stage = st.dataset.stage; state.selected = {}; return render(); }
      var ch = t.closest('[data-chat]'); if (ch) return openChat(byId(ch.dataset.id), ch.dataset.chat);
      var op = t.closest('[data-open]'); if (op && !t.matches('input')) return openDrawer(op.dataset.open);
      var act = t.closest('[data-act]'); if (act) return handleAct(act.dataset.act, act);
    };
    var s = $('#search');
    if (s) s.oninput = function () { state.search = s.value; var pos = s.selectionStart; render(); var n = $('#search'); n.focus(); n.setSelectionRange(pos, pos); };
    if ($('#fPlatform')) $('#fPlatform').onchange = function (e) { state.filter.platform = e.target.value; render(); };
    if ($('#fMedia')) $('#fMedia').onchange = function (e) { state.filter.media_type = e.target.value; render(); };
    if ($('#importFile')) $('#importFile').onchange = function (e) { var f = e.target.files[0]; if (f) readJsonFile(f).then(function (j) { importAny(j, false); }); };
    if ($('#brandFile')) $('#brandFile').onchange = function (e) {
      var f = e.target.files[0]; if (!f) return;
      readJsonFile(f).then(function (j) { if (!j.name) return toast('Not a brand profile.', true); return saveSettings({ brand: j, settings: j.code ? { brand_code: j.code } : undefined }, 'Brand profile imported.'); });
    };
    $$('input[name=draft]').forEach(function (r) { r.onchange = function () { state.data.settings.draft_method = r.value; render(); }; });
  }

  function saveSettings(p, msg) {
    return state.backend.saveSettings(p).then(function (r) { if (r.ok === false) throw new Error(r.error); toast(msg || 'Saved.'); return refresh(true); }).catch(function (e) { toast(e.message, true); });
  }

  function handleAct(act) {
    var d = state.data;
    switch (act) {
      case 'retry': return refresh();
      case 'new-request': state.tab = 'requests'; return render();
      case 'create-request': {
        var req = { date: $('#rqDate').value, count: $('#rqCount').value, media_type: $('#rqMedia').value, platform: $('#rqPlatform').value,
          account: $('#rqAccount').value, pillar: $('#rqPillar').value, dm_keyword: $('#rqDm').value, ghl_pipeline: $('#rqGhl').value,
          title: $('#rqTitle').value.trim(), brief: $('#rqBrief').value.trim(), autodraft: $('#rqAuto') ? $('#rqAuto').checked : false };
        if (!req.title && !req.brief) return toast('Add a topic or a brief so the writer knows what to make.', true);
        var n = Math.max(1, Math.min(31, parseInt(req.count, 10) || 1)), base = new Date(req.date + 'T12:00:00'), jobs = [];
        for (var i = 0; i < n; i++) { var dt = new Date(base); dt.setDate(base.getDate() + i); jobs.push(Object.assign({}, req, { count: 1, date: dt.toISOString().slice(0, 10) })); }
        return jobs.reduce(function (p, j) { return p.then(function () { return state.backend.request(j); }); }, Promise.resolve())
          .then(function () { toast(n + ' request(s) added' + ((d.settings.draft_method || 'manual') === 'manual' ? ' — use Open in ChatGPT to draft.' : '.')); return refresh(true); })
          .catch(function (e) { toast(e.message, true); });
      }
      case 'copy-queue': return copyText(H.queueBrief(d.items, d.brand)).then(function () { toast('Queue copied — paste it into ChatGPT, then paste the reply back here.'); });
      case 'batch-paste': {
        var waiting = d.items.filter(function (it) { return it.stage === 'Requested' || it.stage === 'Copy review'; });
        var ids = waiting.map(function (i) { return i.post_id; }).concat(waiting.map(function (i) { return i.id; }));
        var parsed = H.parseBatch($('#batchPaste').value, ids.filter(function (v, i) { return ids.indexOf(v) === i; }));
        var keys = Object.keys(parsed);
        if (!keys.length) return toast('No post IDs from the queue were found in that text.', true);
        var target = waiting.filter(function (it) { return parsed[it.id] || (parsed[it.post_id] && waiting.filter(function (x) { return x.post_id === it.post_id; }).length === 1); });
        var req = target.filter(function (it) { return it.stage === 'Requested'; }), rev = target.filter(function (it) { return it.stage === 'Copy review'; });
        var p1 = req.length ? state.backend.decide(req.map(function (it) { return { id: it.id, revision: it.revision, action: 'submit_copy', fields: parsed[it.id] || parsed[it.post_id], note: 'Pasted from ChatGPT' }; })) : Promise.resolve({ ok: true });
        return p1.then(function (r) {
          if (!r.ok) throw new Error((r.errors || [r.error]).join(' '));
          return rev.length ? state.backend.edit(rev.map(function (it) { return { id: it.id, expected_revision: it.revision, fields: parsed[it.id] || parsed[it.post_id] }; })) : null;
        }).then(function () { toast(target.length + ' draft(s) added to Copy review.'); $('#batchPaste').value = ''; return refresh(true); }).catch(function (e) { toast(e.message, true); });
      }
      case 'save-user': cfg.user = $('#stUser').value.trim(); saveCfg(); return toast('Saved.');
      case 'remove-conn':
        return confirmModal('Remove ' + (state.conn.label) + ' from this browser?', state.conn.mode === 'local' ? 'Browser-only data for this brand is deleted. Download a backup first if you need it.' : 'The Google Sheet is not touched; you can reconnect any time.').then(function (ok) {
          if (!ok) return;
          if (state.conn.mode === 'local') state.backend.wipe();
          cfg.connections = cfg.connections.filter(function (c) { return c.id !== state.conn.id; }); cfg.active = null; saveCfg();
          var next = activeConn(); if (next) return connect(next);
          state.conn = null; state.backend = null; render();
        });
      case 'move-to-sheet': {
        var url = $('#cnUrl').value.trim(), key = $('#cnKey').value.trim(), local = state.backend, oldConn = state.conn;
        var conn = { id: uid(), label: d.brand.name || 'Brand', mode: 'sheet', apiUrl: url, key: key }, sb = SheetBackend(conn);
        return sb.ping().then(function (r) {
          if (!r.ok) throw new Error(r.error || 'Connection refused');
          return local.load();
        }).then(function (data) {
          return sb.importData({ items: data.items, log: data.log, brand: Object.assign({}, data.brand, { lists: data.lists }) });
        }).then(function (r) {
          if (!r.ok) throw new Error(r.error || 'Copy failed');
          cfg.connections = cfg.connections.map(function (c) { return c.id === oldConn.id ? conn : c; }); saveCfg();
          toast('Copied ' + r.imported + ' item(s) to the sheet. The browser copy is kept until you remove it.');
          cfg.connections.push(oldConn); saveCfg();
          return connect(conn);
        }).catch(function (e) { toast('Could not connect: ' + e.message, true); });
      }
      case 'save-flow': {
        var s = { source_of_truth: ($('input[name=sot]:checked') || {}).value || 'sheet', draft_method: ($('input[name=draft]:checked') || {}).value || 'manual' };
        var secrets;
        if (s.draft_method === 'api') { s.api_provider = $('#apiProvider').value; s.api_model = $('#apiModel').value.trim(); if ($('#apiKey').value) secrets = { api_key: $('#apiKey').value.trim() }; }
        return saveSettings({ settings: s, secrets: secrets });
      }
      case 'copy-task': return copyText(taskInstructions()).then(function () { toast('Task instructions copied.'); });
      case 'save-notify':
        return saveSettings({ settings: { notify_email: $('#ntEmail').value.trim(), digest_hour: $('#ntHour').value, notify_on_request: $('#ntReq').checked ? 'TRUE' : 'FALSE',
          digest_enabled: $('#ntDigest').checked ? 'TRUE' : 'FALSE', webhook_url: $('#ntHook').value.trim(), hub_url: $('#ntHubUrl').value.trim() } });
      case 'test-notify': return state.backend.testNotify().then(function (r) { toast(r.ok ? 'Test email sent.' : r.error, !r.ok); });
      case 'save-brand': { var b = collectBrand(); return saveSettings({ brand: b, settings: { brand_code: b.code } }, 'Brand profile saved.'); }
      case 'export-brand': return download(((d.brand.name || 'brand').toLowerCase().replace(/\W+/g, '-')) + '.brand.json', JSON.stringify(Object.assign({}, d.brand, { lists: d.lists }), null, 2));
      case 'save-lists': {
        var lists = {}; $$('[data-list]').forEach(function (t) { lists[t.dataset.list] = t.value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean); });
        return saveSettings({ lists: lists }, 'Lists saved.');
      }
      case 'export-json':
        return download((d.brand.name || 'content-hub').toLowerCase().replace(/\W+/g, '-') + '-backup-' + new Date().toISOString().slice(0, 10) + '.json',
          JSON.stringify({ format: 'content-hub-backup', version: H.VERSION, exportedAt: new Date().toISOString(), brand: Object.assign({}, d.brand, { lists: d.lists }), items: d.items, log: d.log }, null, 1));
      case 'export-csv': {
        var cell = function (v) { v = Array.isArray(v) ? v.join('\n') : String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
        var csv = [H.COLUMNS.join(',')].concat(d.items.map(function (it) { return H.COLUMNS.map(function (c) { return cell(it[c]); }).join(','); })).join('\n');
        return download((d.brand.name || 'content').toLowerCase().replace(/\W+/g, '-') + '-content.csv', csv, 'text/csv');
      }
    }
  }

  // ------------------------------------------------------------ global bindings
  $('#tabs').onclick = function (e) { var b = e.target.closest('button'); if (!b) return; state.tab = b.dataset.tab; closeDrawer(); render(); };
  $('#refreshBtn').onclick = function () { refresh(); };
  $('#newReqBtn').onclick = function () { state.tab = 'requests'; closeDrawer(); render(); };
  $('#scrim').onclick = closeDrawer;
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.drawer && !$('#modal').open) closeDrawer(); });
  $('#brandSwitch').onchange = function (e) {
    if (e.target.value === '__add') { closeDrawer(); state.conn = null; state.backend = null; return render(); }
    var c = cfg.connections.filter(function (x) { return x.id === e.target.value; })[0]; if (c) { closeDrawer(); connect(c); }
  };
  // Keep the hub fresh when the sheet is edited elsewhere.
  document.addEventListener('visibilitychange', function () { if (!document.hidden && state.conn && state.conn.mode === 'sheet' && !state.drawer) refresh(true); });

  var start = activeConn();
  if (start) connect(start); else render();
  window.__hub = { state: state, refresh: refresh, importAny: importAny };
})();
