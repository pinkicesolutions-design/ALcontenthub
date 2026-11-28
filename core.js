/*
 * Content Hub core — shared rules engine.
 *
 * This one file runs in three places, unchanged:
 *   1. the browser hub (standalone mode and for previews),
 *   2. Google Apps Script (copied to apps-script/Core.gs by tools/build.sh),
 *   3. Node tests (tests/core.test.js).
 * It has no DOM, network, or Google dependencies. Everything brand-specific
 * lives in the brand profile, never in code.
 */
var HubCore = (function () {
  'use strict';

  var VERSION = '2.0.0';

  // Column order for a new Content tab. The sheet adapter is header-driven,
  // so users may reorder columns or add their own without breaking anything.
  var COLUMNS = [
    'id', 'post_id', 'date', 'platform', 'account', 'pillar', 'media_type', 'category',
    'stage', 'title', 'copy', 'caption', 'visual_brief', 'dm_keyword', 'ghl_pipeline',
    'asset_urls', 'asset_status', 'flags', 'note', 'revision', 'approved_copy_rev',
    'approved_rev', 'updated_at', 'updated_by', 'created_at'
  ];
  var LOG_COLUMNS = ['ts', 'item_id', 'post_id', 'action', 'from_stage', 'to_stage', 'revision', 'note', 'by', 'source'];

  // Fields that define the copy. Any change to these invalidates copy approval.
  var COPY_FIELDS = ['title', 'copy', 'caption', 'visual_brief'];
  // Copy fields + assets. Any change invalidates media approval.
  var MEDIA_FIELDS = COPY_FIELDS.concat(['asset_urls']);
  var EDITABLE_FIELDS = ['date', 'platform', 'account', 'pillar', 'media_type', 'category', 'title', 'copy',
    'caption', 'visual_brief', 'dm_keyword', 'ghl_pipeline', 'asset_urls', 'asset_status', 'flags', 'note'];

  var PIPELINE = ['Requested', 'Copy review', 'Copy approved', 'In production', 'Media review',
    'Ready to submit', 'Ready to schedule', 'Scheduled'];
  var SIDE_STAGES = ['Approved library', 'Saved for later', 'Hold'];
  var STAGES = PIPELINE.concat(SIDE_STAGES);
  // Stages where the copy must still match what was approved.
  var COPY_LOCKED = ['Copy approved', 'In production', 'Media review', 'Ready to submit', 'Ready to schedule', 'Scheduled'];
  // Stages where the finished media must still match what was approved.
  var MEDIA_LOCKED = ['Ready to submit', 'Ready to schedule', 'Scheduled'];
  // Stages that need the user's attention (shown with counts).
  var PENDING = ['Requested', 'Copy review', 'In production', 'Media review', 'Ready to submit'];

  var LIBRARY_CATEGORIES = ['Photo library', 'Avatar gallery'];
  var NO_ASSET_MEDIA = ['Text', 'Text background', 'Native poll'];

  var DEFAULT_LISTS = {
    platform: ['Facebook', 'Instagram', 'Threads', 'LinkedIn', 'TikTok', 'YouTube', 'Pinterest', 'X', 'Google Business'],
    account: ['Personal profile', 'Business page'],
    pillar: ['Education', 'Personal', 'Promotion', 'Community', 'Behind the scenes'],
    media_type: ['Carousel', 'Photo', 'Text', 'Text background', 'Reel', 'Story', 'Video', 'Native poll'],
    category: ['Feed post', 'Carousel slide', 'Story', 'Video script', 'Photo library', 'Avatar gallery'],
    dm_keyword: [],
    ghl_pipeline: [],
    asset_status: ['Not needed', 'Needed', 'In progress', 'Attached', 'Approved'],
    stage: STAGES.slice()
  };

  var MEDIA_CODES = { 'Carousel': 'CR', 'Photo': 'PH', 'Text': 'TX', 'Text background': 'TB', 'Reel': 'RL',
    'Story': 'ST', 'Video': 'VD', 'Native poll': 'PL' };

  var SIZES = { 'Carousel': '1080×1350 (4:5) per slide', 'Photo': '1080×1350 (4:5)', 'Story': '1080×1920 (9:16)',
    'Reel': '1080×1920 (9:16) vertical video', 'Video': '1080×1920 (9:16) or 1920×1080', 'Text background': 'native platform text background' };

  // ---------- decision rules ----------
  // to: stage map (from -> to) or a function(item) returning the new stage.
  var ACTIONS = {
    submit_copy: { label: 'Add drafted copy', from: { 'Requested': 'Copy review', 'Saved for later': 'Copy review' }, fields: true },
    approve: { label: 'Approve', from: { 'Copy review': 'Copy approved', 'Media review': 'Ready to submit' }, library: 'Approved library' },
    request_production: { label: 'Request graphics/video', from: { 'Copy approved': 'In production' } },
    submit_media: { label: 'Send to media review', from: { 'In production': 'Media review' } },
    request_edits: { label: 'Request edits', needsNote: true,
      from: { 'Copy review': 'Requested', 'Copy approved': 'Requested', 'Media review': 'In production', 'Ready to submit': 'In production', 'Approved library': 'Saved for later' } },
    submit: { label: 'Submit for scheduling', from: { 'Ready to submit': 'Ready to schedule' } },
    mark_scheduled: { label: 'Mark scheduled', from: { 'Ready to submit': 'Scheduled', 'Ready to schedule': 'Scheduled' } },
    save_for_later: { label: 'Save for later', fromAny: 'Saved for later', notFrom: ['Scheduled', 'Saved for later'] },
    hold: { label: 'Hold', fromAny: 'Hold', notFrom: ['Hold', 'Scheduled'] },
    release: { label: 'Release to copy review', from: { 'Hold': 'Copy review', 'Saved for later': 'Copy review' }, library: 'Approved library' }
  };

  // ---------- small utils ----------
  function str(v) { return v === null || v === undefined ? '' : String(v); }
  function nowIso() { return new Date().toISOString(); }
  function toList(v) {
    if (Array.isArray(v)) return v.map(str).map(trim).filter(Boolean);
    return str(v).split(/[\n,]+/).map(trim).filter(Boolean);
  }
  function trim(s) { return str(s).replace(/^\s+|\s+$/g, ''); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function hasFlag(item, f) { return toList(item.flags).indexOf(f) !== -1; }
  function isLibrary(item) { return LIBRARY_CATEGORIES.indexOf(item.category) !== -1; }
  function indexById(items) { var m = {}; items.forEach(function (it) { m[it.id] = it; }); return m; }

  // ---------- SHA-256 (sync, UTF-8) so every runtime computes identical revisions ----------
  function sha256(ascii) {
    var utf8 = unescape(encodeURIComponent(ascii));
    var K = [], H = [], i, j, isPrime = {}, n = 2, c = 0;
    function frac(x) { return ((x - Math.floor(x)) * 4294967296) | 0; }
    while (c < 64) {
      if (!isPrime[n]) {
        for (i = n * n; i < 312; i += n) isPrime[i] = 1;
        if (c < 8) H[c] = frac(Math.pow(n, 1 / 2));
        K[c++] = frac(Math.pow(n, 1 / 3));
      }
      n++;
    }
    var bitLen = utf8.length * 8, total = (((utf8.length + 8) >> 6) << 4) + 16, words = [];
    for (i = 0; i < total; i++) words[i] = 0;
    for (i = 0; i < utf8.length; i++) words[i >> 2] |= utf8.charCodeAt(i) << ((3 - i % 4) * 8);
    words[utf8.length >> 2] |= 0x80 << ((3 - utf8.length % 4) * 8);
    words[(((utf8.length + 8) >> 6) << 4) + 15] = bitLen;
    function rotr(x, b) { return (x >>> b) | (x << (32 - b)); }
    for (j = 0; j < words.length; j += 16) {
      var w = words.slice(j, j + 16), a = H.slice(0);
      for (i = 0; i < 64; i++) {
        if (i >= 16) {
          var w15 = w[i - 15], w2 = w[i - 2];
          w[i] = (w[i - 16] + (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] +
            (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10))) | 0;
        }
        var t1 = a[7] + (rotr(a[4], 6) ^ rotr(a[4], 11) ^ rotr(a[4], 25)) + ((a[4] & a[5]) ^ (~a[4] & a[6])) + K[i] + (w[i] | 0);
        var t2 = (rotr(a[0], 2) ^ rotr(a[0], 13) ^ rotr(a[0], 22)) + ((a[0] & a[1]) ^ (a[0] & a[2]) ^ (a[1] & a[2]));
        a = [(t1 + t2) | 0].concat(a);
        a[4] = (a[4] + t1) | 0;
        a.length = 8;
      }
      for (i = 0; i < 8; i++) H[i] = (H[i] + a[i]) | 0;
    }
    var hex = '';
    for (i = 0; i < 8; i++) for (j = 3; j >= 0; j--) { var b = (H[i] >> (j * 8)) & 255; hex += (b < 16 ? '0' : '') + b.toString(16); }
    return hex;
  }

  function fieldValue(item, f) { return f === 'asset_urls' ? toList(item[f]).join('\n') : trim(item[f]); }
  function copyRevision(item) { return sha256(JSON.stringify(COPY_FIELDS.map(function (f) { return fieldValue(item, f); }))); }
  function revision(item) { return sha256(JSON.stringify(MEDIA_FIELDS.map(function (f) { return fieldValue(item, f); }))); }

  // ---------- normalisation ----------
  function normalizeItem(raw) {
    var it = {};
    COLUMNS.forEach(function (c) { it[c] = raw[c] === undefined || raw[c] === null ? '' : raw[c]; });
    Object.keys(raw).forEach(function (k) { if (it[k] === undefined) it[k] = raw[k]; }); // keep custom columns
    it.id = trim(it.id);
    it.post_id = trim(it.post_id) || it.id;
    it.asset_urls = toList(it.asset_urls);
    it.flags = toList(it.flags);
    if (it.date instanceof Date) it.date = it.date.toISOString().slice(0, 10);
    it.date = str(it.date).slice(0, 10);
    if (STAGES.indexOf(it.stage) === -1) it.stage = it.stage ? matchStage(it.stage) : 'Requested';
    it.revision = revision(it);
    return it;
  }
  function matchStage(s) {
    var low = str(s).toLowerCase();
    for (var i = 0; i < STAGES.length; i++) if (STAGES[i].toLowerCase() === low) return STAGES[i];
    return 'Requested';
  }

  /*
   * Keeps approvals honest no matter where an edit happened (hub or sheet).
   *  - Copy changed after approval  -> back to Copy review.
   *  - Media changed after approval -> back to Media review.
   *  - A sheet user who moves a row to an approved stage by dropdown (no
   *    approval recorded yet) is treated as approving the current content.
   * Returns a list of log entries for what it changed.
   */
  function reconcile(items, by) {
    var log = [];
    items.forEach(function (it) {
      if (isLibrary(it)) return;
      var crev = copyRevision(it), mrev = revision(it);
      if (COPY_LOCKED.indexOf(it.stage) !== -1) {
        if (!it.approved_copy_rev) { it.approved_copy_rev = crev; log.push(entry(it, 'adopt_copy_approval', it.stage, it.stage, 'Stage set in sheet; current copy recorded as approved.', by, 'reconcile')); }
        else if (it.approved_copy_rev !== crev && it.stage !== 'Scheduled') {
          var from = it.stage; it.stage = 'Copy review'; it.approved_rev = ''; it.approved_copy_rev = '';
          log.push(entry(it, 'copy_changed', from, 'Copy review', 'Copy changed after approval; needs re-approval.', by, 'reconcile'));
          return;
        }
      }
      if (MEDIA_LOCKED.indexOf(it.stage) !== -1) {
        if (!it.approved_rev) { it.approved_rev = mrev; log.push(entry(it, 'adopt_media_approval', it.stage, it.stage, 'Stage set in sheet; current media recorded as approved.', by, 'reconcile')); }
        else if (it.approved_rev !== mrev && it.stage !== 'Scheduled') {
          var f2 = it.stage; it.stage = 'Media review'; it.approved_rev = '';
          log.push(entry(it, 'media_changed', f2, 'Media review', 'Media or copy changed after approval; needs re-approval.', by, 'reconcile'));
        }
      }
    });
    return log;
  }

  function entry(it, action, from, to, note, by, source) {
    return { ts: nowIso(), item_id: it.id, post_id: it.post_id, action: action, from_stage: from || '', to_stage: to || '',
      revision: it.revision || revision(it), note: note || '', by: by || '', source: source || 'hub' };
  }

  // ---------- decisions (all-or-nothing) ----------
  function allowedActions(item) {
    var out = [];
    Object.keys(ACTIONS).forEach(function (k) { if (targetStage(k, item)) out.push(k); });
    return out;
  }
  function targetStage(action, item) {
    var a = ACTIONS[action];
    if (!a) return null;
    if (isLibrary(item) && a.library && item.stage !== a.library) return a.library;
    if (isLibrary(item) && (action === 'approve' || action === 'release')) return null;
    if (a.from && a.from[item.stage]) return a.from[item.stage];
    if (a.fromAny && a.notFrom.indexOf(item.stage) === -1) return a.fromAny;
    return null;
  }

  function checkDecision(it, d) {
    if (!it) return 'Unknown item ' + d.id;
    if (!d.revision) return it.id + ': missing revision (reload and try again).';
    if (d.revision !== it.revision) return it.id + ': content changed since you loaded it (stale revision). Reload before deciding.';
    var to = targetStage(d.action, it);
    if (!to) return it.id + ': "' + (ACTIONS[d.action] ? ACTIONS[d.action].label : d.action) + '" is not allowed from ' + it.stage + '.';
    if (ACTIONS[d.action].needsNote && !trim(d.note)) return it.id + ': a note is required when requesting edits.';
    var crev = copyRevision(it);
    if (d.action === 'request_production') {
      if (it.approved_copy_rev !== crev) return it.id + ': copy is not approved in its current form.';
      if (hasFlag(it, 'do_not_recreate')) return it.id + ': flagged do_not_recreate.';
    }
    if (d.action === 'submit_media') {
      var needs = NO_ASSET_MEDIA.indexOf(it.media_type) === -1 && it.asset_status !== 'Not needed';
      if (needs && !toList(it.asset_urls).length) return it.id + ': attach the finished graphic/video first (or set Asset status to "Not needed").';
    }
    if (d.action === 'approve' && it.stage === 'Media review' && it.approved_copy_rev !== crev) return it.id + ': parent copy approval is no longer valid.';
    if (d.action === 'submit' || d.action === 'mark_scheduled') {
      if (it.approved_copy_rev !== crev || it.approved_rev !== it.revision) return it.id + ': approval does not match current content.';
      if (d.action === 'submit' && (hasFlag(it, 'scheduled') || hasFlag(it, 'sent_to_drafts'))) return it.id + ': already scheduled / in drafts — skipped to avoid duplicates.';
      if (hasFlag(it, 'hold') || hasFlag(it, 'do_not_recreate')) return it.id + ': on hold.';
    }
    return null;
  }

  /**
   * decisions: [{id, revision, action, note, fields?}]
   * Validates every decision first; if any fails nothing is changed.
   */
  function applyDecisions(items, decisions, ctx) {
    ctx = ctx || {};
    var byId = indexById(items), errors = [], seen = {};
    decisions.forEach(function (d) {
      if (seen[d.id]) errors.push(d.id + ': selected twice.');
      seen[d.id] = 1;
      var e = checkDecision(byId[d.id], d);
      if (e) errors.push(e);
    });
    if (!decisions.length) errors.push('Nothing selected.');
    if (errors.length) return { ok: false, errors: errors, changed: [], log: [] };

    var changed = [], log = [], ts = nowIso();
    decisions.forEach(function (d) {
      var it = byId[d.id], from = it.stage, to = targetStage(d.action, it);
      if (d.action === 'submit_copy' && d.fields) {
        COPY_FIELDS.concat(['dm_keyword', 'media_type']).forEach(function (f) { if (d.fields[f] !== undefined) it[f] = d.fields[f]; });
      }
      if (d.action === 'approve' && from === 'Copy review') it.approved_copy_rev = copyRevision(it);
      if (d.action === 'approve' && from === 'Media review') it.approved_rev = revision(it);
      if (d.action === 'request_production' && !it.asset_status) it.asset_status = NO_ASSET_MEDIA.indexOf(it.media_type) === -1 ? 'Needed' : 'Not needed';
      if (d.action === 'request_edits') {
        if (from === 'Copy review' || from === 'Copy approved') it.approved_copy_rev = '';
        it.approved_rev = '';
      }
      if (d.action === 'mark_scheduled') it.flags = toList(it.flags).concat(['scheduled']);
      if (trim(d.note)) it.note = trim(d.note);
      it.stage = to;
      it.revision = revision(it);
      it.updated_at = ts;
      it.updated_by = ctx.by || '';
      changed.push(it);
      log.push(entry(it, d.action, from, to, d.note, ctx.by, ctx.source));
    });
    return { ok: true, errors: [], changed: changed, log: log };
  }

  // ---------- edits ----------
  /**
   * edits: [{id?, expected_revision?, fields:{...}}]
   * policy: 'sheet' -> reject edits to rows that changed since loaded
   *         'hub'   -> hub edit wins; overwrite and log it
   */
  function applyEdits(items, edits, ctx) {
    ctx = ctx || {};
    var policy = ctx.policy === 'hub' ? 'hub' : 'sheet';
    var byId = indexById(items), changed = [], conflicts = [], log = [], ts = nowIso();
    edits.forEach(function (e) {
      var it = e.id ? byId[e.id] : null;
      if (e.id && !it) { conflicts.push({ id: e.id, reason: 'Item no longer exists in the sheet.' }); return; }
      if (it && e.expected_revision && e.expected_revision !== it.revision) {
        if (policy === 'sheet') { conflicts.push({ id: it.id, reason: 'Changed in the sheet since you loaded it. Sheet is the source of truth — reload to see the latest.' }); return; }
        log.push(entry(it, 'overwrite', it.stage, it.stage, 'Hub is the source of truth; overwrote a newer sheet edit.', ctx.by, ctx.source));
      }
      if (!it) {
        it = normalizeItem({ id: e.fields.id || '', stage: e.fields.stage || 'Requested', created_at: ts });
        if (!it.id) { conflicts.push({ id: '', reason: 'New items need an id.' }); return; }
        if (byId[it.id]) { conflicts.push({ id: it.id, reason: 'Id already exists.' }); return; }
        items.push(it); byId[it.id] = it;
        log.push(entry(it, 'create', '', it.stage, '', ctx.by, ctx.source));
      }
      Object.keys(e.fields || {}).forEach(function (f) {
        if (EDITABLE_FIELDS.indexOf(f) !== -1 || f === 'post_id') it[f] = (f === 'asset_urls' || f === 'flags') ? toList(e.fields[f]) : e.fields[f];
      });
      if (!it.post_id) it.post_id = it.id;
      it.revision = revision(it);
      it.updated_at = ts; it.updated_by = ctx.by || '';
      changed.push(it);
    });
    log = log.concat(reconcile(changed, ctx.by));
    changed.forEach(function (it) { it.revision = revision(it); });
    return { ok: conflicts.length === 0, conflicts: conflicts, changed: changed, log: log };
  }

  // ---------- requests ----------
  function ymd(date) { return str(date).replace(/-/g, '').slice(0, 8); }
  function nextPostId(items, prefix, date, mediaType) {
    var code = MEDIA_CODES[mediaType] || 'PO';
    var base = (prefix || 'HUB').toUpperCase() + '-' + (ymd(date) || ymd(nowIso())) + '-' + code;
    var n = 1, ids = {};
    items.forEach(function (it) { ids[it.post_id] = 1; ids[it.id] = 1; });
    while (ids[base + n]) n++;
    return base + n;
  }

  /** req: {date, platform, account, media_type, pillar, dm_keyword, brief, title, category, count} */
  function createRequest(items, req, settings, ctx) {
    settings = settings || {};
    var count = Math.max(1, Math.min(31, parseInt(req.count, 10) || 1));
    var created = [], log = [], ts = nowIso();
    for (var i = 0; i < count; i++) {
      var date = req.date || ts.slice(0, 10);
      var pid = nextPostId(items, settings.brand_code, date, req.media_type);
      var it = normalizeItem({
        id: pid, post_id: pid, date: date, platform: req.platform || '', account: req.account || '',
        pillar: req.pillar || '', media_type: req.media_type || '', category: req.category || (req.media_type === 'Story' ? 'Story' : req.media_type === 'Reel' || req.media_type === 'Video' ? 'Video script' : 'Feed post'),
        stage: 'Requested', title: req.title || '', dm_keyword: req.dm_keyword || '', ghl_pipeline: req.ghl_pipeline || '',
        note: req.brief || '', asset_status: NO_ASSET_MEDIA.indexOf(req.media_type) === -1 ? 'Needed' : 'Not needed',
        created_at: ts, updated_at: ts, updated_by: (ctx && ctx.by) || ''
      });
      items.push(it); created.push(it);
      log.push(entry(it, 'request', '', 'Requested', req.brief, ctx && ctx.by, ctx && ctx.source));
    }
    return { ok: true, created: created, log: log };
  }

  // ---------- prompts (for manual ChatGPT / scheduled tasks / API) ----------
  function brandBlock(brand) {
    brand = brand || {};
    var lines = ['BRAND: ' + (brand.name || 'Brand')];
    if (brand.tagline) lines.push('Positioning: ' + brand.tagline);
    if (brand.voice) lines.push('Voice: ' + brand.voice);
    if (brand.audiences) lines.push('Audiences: ' + brand.audiences);
    if (brand.values) lines.push('Values / beliefs to respect: ' + brand.values);
    if (brand.compliance) lines.push('Compliance: ' + brand.compliance);
    if (brand.avoid) lines.push('Never: ' + brand.avoid);
    if (brand.cta_rules) lines.push('CTA rules: ' + brand.cta_rules);
    return lines.join('\n');
  }

  function carouselRules(brand) {
    var c = (brand && brand.carousel) || {};
    if (!c.slide1 && !c.slides2to4 && !c.slide5) return '';
    return 'CAROUSEL STRUCTURE (5 slides):\n- Slide 1: ' + (c.slide1 || '') + '\n- Slides 2–4: ' + (c.slides2to4 || '') + '\n- Slide 5: ' + (c.slide5 || '');
  }

  function postBlock(item) {
    var p = ['POST ID: ' + item.post_id];
    ['date', 'platform', 'account', 'media_type', 'pillar', 'dm_keyword'].forEach(function (f) { if (trim(item[f])) p.push(f.replace('_', ' ').toUpperCase() + ': ' + item[f]); });
    if (trim(item.title)) p.push('TOPIC: ' + item.title);
    if (trim(item.note)) p.push('BRIEF / NOTES: ' + item.note);
    return p.join('\n');
  }

  function copyPrompt(item, brand) {
    var parts = [
      'You are drafting social media copy for review. Write it exactly in the brand voice below. Do not invent personal events, results, testimonials, or statistics.',
      brandBlock(brand), postBlock(item)
    ];
    if (item.media_type === 'Carousel') parts.push(carouselRules(brand));
    if (trim(item.copy)) parts.push('CURRENT DRAFT (revise it; keep what works):\n' + item.copy + (trim(item.caption) ? '\n\nCURRENT CAPTION:\n' + item.caption : ''));
    parts.push('Reply in EXACTLY this format so it can be pasted back into the hub:\n' +
      'TITLE: <short internal title>\nCOPY:\n<' + (item.media_type === 'Carousel' ? 'Slide 1: …\nSlide 2: …\nSlide 3: …\nSlide 4: …\nSlide 5: …' : item.media_type === 'Reel' || item.media_type === 'Video' ? 'exact spoken script' : 'on-image or post text') + '>\n' +
      'CAPTION:\n<caption to publish with the post>\nVISUAL BRIEF:\n<one paragraph describing the graphic/video>');
    return parts.filter(Boolean).join('\n\n');
  }

  function signatureFor(item, brand) {
    var sigs = (brand && brand.signatures) || {};
    var key = Object.keys(sigs).filter(function (k) { return trim(item.pillar) && k.toLowerCase() === trim(item.pillar).toLowerCase(); })[0];
    return key ? sigs[key] : (brand && brand.visual_style) || '';
  }

  function visualPrompt(item, brand) {
    brand = brand || {};
    var looks = (brand.looks || []).map(function (l) { return '- ' + l.label + (l.url ? ' (' + l.url + ')' : ''); }).join('\n');
    var parts = [
      'Create the finished ' + (item.media_type || 'graphic') + ' for this approved post. Use the on-image text EXACTLY as written — do not rewrite, add, or drop words.',
      'BRAND: ' + (brand.name || '') + (brand.colors ? '\nColors: ' + Object.keys(brand.colors).map(function (k) { return k + ' ' + brand.colors[k]; }).join(', ') : '') +
        (brand.fonts ? '\nFonts: ' + brand.fonts : ''),
      signatureFor(item, brand) ? 'VISUAL STYLE: ' + signatureFor(item, brand) : '',
      SIZES[item.media_type] ? 'SIZE: ' + SIZES[item.media_type] : '',
      looks ? 'APPROVED LOOKS (only use these for any person shown):\n' + looks : '',
      'POST ID: ' + item.post_id,
      'APPROVED ON-IMAGE TEXT:\n' + str(item.copy),
      trim(item.visual_brief) ? 'VISUAL BRIEF:\n' + item.visual_brief : '',
      brand.visual_avoid ? 'AVOID: ' + brand.visual_avoid : ''
    ];
    return parts.filter(Boolean).join('\n\n');
  }

  /** Parses a ChatGPT reply in the TITLE/COPY/CAPTION/VISUAL BRIEF format. */
  function parseDraft(text) {
    var t = str(text).replace(/\r/g, '');
    var keys = { 'TITLE': 'title', 'COPY': 'copy', 'CAPTION': 'caption', 'VISUAL BRIEF': 'visual_brief' };
    var re = /^\s*\**\s*(TITLE|COPY|CAPTION|VISUAL BRIEF)\s*\**\s*:\s*\**/gim, m, marks = [];
    while ((m = re.exec(t))) marks.push({ key: keys[m[1].toUpperCase()], start: m.index, body: re.lastIndex });
    if (!marks.length) return { copy: trim(t) };
    var out = {};
    marks.forEach(function (mk, i) { out[mk.key] = trim(t.slice(mk.body, i + 1 < marks.length ? marks[i + 1].start : t.length)); });
    return out;
  }

  /**
   * Splits one reply covering several posts (e.g. from a ChatGPT scheduled
   * task) into {post_id: fields}. Each section starts with a known post id.
   */
  function parseBatch(text, knownIds) {
    var t = str(text), hits = [];
    (knownIds || []).forEach(function (id) {
      var re = new RegExp('(^|\\n)[^\\n]*\\b' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b[^\\n]*', 'g'), m;
      while ((m = re.exec(t))) hits.push({ id: id, start: m.index + m[1].length, body: m.index + m[0].length });
    });
    hits.sort(function (a, b) { return a.start - b.start; });
    var out = {};
    hits.forEach(function (h, i) {
      var chunk = t.slice(h.body, i + 1 < hits.length ? hits[i + 1].start : t.length);
      var f = parseDraft(chunk);
      if (f.title || f.caption || f.visual_brief || trim(f.copy)) out[h.id] = f;
    });
    return out;
  }

  function queueBrief(items, brand, opts) {
    opts = opts || {};
    var copyQ = items.filter(function (it) { return it.stage === 'Requested'; });
    var visQ = items.filter(function (it) { return it.stage === 'In production' && it.asset_status !== 'Not needed' && NO_ASSET_MEDIA.indexOf(it.media_type) === -1; });
    var out = [(brand && brand.name ? brand.name + ' — ' : '') + 'Content Hub queue (' + nowIso().slice(0, 10) + ')',
      copyQ.length + ' post(s) need copy, ' + visQ.length + ' need graphics/video.'];
    if (opts.instructions !== false) out.push('For each item below, produce the deliverable. Keep each answer under its POST ID heading so it can be pasted back into the hub.');
    copyQ.forEach(function (it) { out.push('==== COPY NEEDED: ' + it.post_id + ' ====\n' + copyPrompt(it, brand)); });
    visQ.forEach(function (it) { out.push('==== GRAPHIC/VIDEO NEEDED: ' + it.post_id + ' ====\n' + visualPrompt(it, brand)); });
    if (!copyQ.length && !visQ.length) out.push('Nothing is waiting. No action needed today.');
    return out.join('\n\n');
  }

  // ---------- legacy migration (v1 "handoff" export) ----------
  var LEGACY_MEDIA = { FB1: 'Carousel', FB5: 'Photo', FB8: 'Text background', RL3: 'Reel', ST4: 'Story', ST7: 'Story', TH2: 'Text', TH6: 'Text' };
  var LEGACY_PLATFORM = { FB: 'Facebook', TH: 'Threads', ST: 'Instagram', RL: 'Instagram' };

  function migrateLegacy(h, opts) {
    opts = opts || {};
    var base = opts.assetBaseUrl || '';
    var items = [], log = [], decisions = h.decisions || {}, production = (h.hub && h.hub.production) || {};
    var src = (h.catalog && h.catalog.items) || [];
    var media = src.filter(function (i) { return i.category === 'Finished media'; });
    var mediaByParent = {};
    media.forEach(function (m) { if (m.source_copy_id) mediaByParent[m.source_copy_id] = m; });
    var prodByPost = {};
    Object.keys(production).forEach(function (k) { prodByPost[production[k].postId] = production[k]; });

    src.forEach(function (s) {
      if (s.category === 'Finished media') return;
      var d = decisions[s.id];
      var approved = d && d.decision === 'approved' && d.revision === s.revision;
      var saved = d && d.decision === 'save_for_reuse' && d.revision === s.revision;
      var m = /^[A-Z]+-(\d{4})(\d{2})(\d{2})-([A-Z]+)(\d+)/.exec(s.postId || '');
      var code = m ? m[4] + m[5] : '';
      var it = {
        id: s.id, post_id: s.postId || s.id, date: m ? m[1] + '-' + m[2] + '-' + m[3] : '',
        platform: m ? (LEGACY_PLATFORM[m[4]] || '') : '', media_type: s.media_type || LEGACY_MEDIA[code] || '',
        title: s.title || '', copy: s.copy || '', caption: s.caption || '',
        visual_brief: str(s.visual_brief).split(/\n\s*PROPOSED CAROUSEL COPY/i)[0].replace(/\s*This is copy for review; artwork has not been rendered\.?/i, ''),
        asset_urls: s.file ? [base + s.file] : (s.asset_urls || []), flags: [], note: d && d.note ? d.note : '',
        created_at: d ? d.savedAt : '', updated_at: d ? d.savedAt : '', updated_by: 'import'
      };
      // Category
      it.category = { 'Selected text': /-S\d\d$/.test(s.id) ? 'Carousel slide' : 'Feed post', 'Optional stories': 'Story', 'Video scripts': 'Video script',
        'Photo library': 'Photo library', 'Avatar gallery': 'Avatar gallery' }[s.category] ||
        (it.media_type === 'Story' ? 'Story' : it.media_type === 'Reel' ? 'Video script' : it.media_type === 'Carousel' ? 'Carousel slide' : 'Feed post');
      if (it.category === 'Story' && !it.media_type) it.media_type = 'Story';
      // Split "PROPOSED CAROUSEL COPY … Suggested caption:" blobs into copy + caption.
      var sc = /\n\s*Suggested caption:\s*\n?/i.exec(it.copy);
      if (sc && !trim(it.caption)) { it.caption = trim(it.copy.slice(sc.index + sc[0].length)); it.copy = trim(it.copy.slice(0, sc.index)); }
      it.copy = it.copy.replace(/^PROPOSED CAROUSEL COPY\s*/i, '');
      if (!trim(it.caption) && trim(s.publishable_copy) && trim(s.publishable_copy) !== trim(it.copy)) it.caption = trim(s.publishable_copy);
      if (s.category === 'Video scripts') it.asset_status = 'Needed';
      if (/no designed image needed|text-only|plain text|native question\/poll/i.test(it.visual_brief)) it.asset_status = 'Not needed';

      // Stage
      var child = mediaByParent[s.id];
      if (isLibrary(it)) it.stage = approved ? 'Approved library' : saved ? 'Saved for later' : 'Saved for later';
      else if (!approved) it.stage = saved ? 'Saved for later' : (trim(it.copy) ? 'Copy review' : 'Requested');
      else if (child) {
        var cd = decisions[child.id];
        it.caption = child.caption || it.caption; it.media_type = child.media_type || it.media_type;
        it.asset_urls = (child.asset_urls || []).length ? child.asset_urls : it.asset_urls;
        it.stage = cd && cd.decision === 'approved' && cd.revision === child.revision ? 'Ready to submit' : 'Media review';
      } else if (prodByPost[it.post_id]) it.stage = 'In production';
      else if (s.category === 'Draft content' || s.category === 'Video scripts') it.stage = 'Copy approved';
      else { it.stage = 'Ready to submit'; it.flags.push('verify_schedule'); }

      if (it.stage === 'In production' && !it.asset_status) it.asset_status = 'Needed';
      var n = normalizeItem(it);
      if (COPY_LOCKED.indexOf(n.stage) !== -1) n.approved_copy_rev = copyRevision(n);
      if (MEDIA_LOCKED.indexOf(n.stage) !== -1) n.approved_rev = n.revision;
      items.push(n);
    });

    (h.legacyHistory || []).forEach(function (x) {
      log.push({ ts: x.savedAt, item_id: x.id, post_id: x.postId, action: x.decision, from_stage: '', to_stage: '',
        revision: x.revision, note: x.note || '', by: 'legacy', source: x.source || 'legacy' });
    });
    log.push({ ts: nowIso(), item_id: '', post_id: '', action: 'import', from_stage: '', to_stage: '', revision: '',
      note: 'Imported ' + items.length + ' items from legacy handoff exported ' + (h.exportedAt || ''), by: 'import', source: 'migration' });
    return { items: items, log: log };
  }

  /** Brand profile <-> key/value rows (Brand tab). Nested keys use "group.key". */
  function brandToRows(brand) {
    var rows = [];
    Object.keys(brand).forEach(function (k) {
      var v = brand[k];
      if (k === 'looks') v.forEach(function (l) { rows.push(['look.' + l.id, l.label + (l.url ? ' | ' + l.url : '')]); });
      else if (v && typeof v === 'object' && !Array.isArray(v)) Object.keys(v).forEach(function (s) { rows.push([k + '.' + s, str(v[s])]); });
      else rows.push([k, Array.isArray(v) ? v.join('\n') : str(v)]);
    });
    return rows;
  }
  function rowsToBrand(rows) {
    var b = { looks: [] };
    rows.forEach(function (r) {
      var k = trim(r[0]), v = str(r[1]);
      if (!k) return;
      var dot = k.indexOf('.');
      if (dot === -1) { b[k] = v; return; }
      var g = k.slice(0, dot), s = k.slice(dot + 1);
      if (g === 'look') { var p = v.split(' | '); b.looks.push({ id: s, label: p[0], url: p[1] || '' }); return; }
      b[g] = b[g] || {}; b[g][s] = v;
    });
    return b;
  }

  function counts(items) {
    var c = {};
    STAGES.forEach(function (s) { c[s] = 0; });
    items.forEach(function (it) { c[it.stage] = (c[it.stage] || 0) + 1; });
    return c;
  }

  return {
    VERSION: VERSION, COLUMNS: COLUMNS, LOG_COLUMNS: LOG_COLUMNS, COPY_FIELDS: COPY_FIELDS, EDITABLE_FIELDS: EDITABLE_FIELDS,
    STAGES: STAGES, PIPELINE: PIPELINE, SIDE_STAGES: SIDE_STAGES, PENDING: PENDING, COPY_LOCKED: COPY_LOCKED, MEDIA_LOCKED: MEDIA_LOCKED,
    LIBRARY_CATEGORIES: LIBRARY_CATEGORIES, NO_ASSET_MEDIA: NO_ASSET_MEDIA, DEFAULT_LISTS: DEFAULT_LISTS, ACTIONS: ACTIONS,
    sha256: sha256, revision: revision, copyRevision: copyRevision, normalizeItem: normalizeItem, reconcile: reconcile,
    allowedActions: allowedActions, targetStage: targetStage, applyDecisions: applyDecisions, applyEdits: applyEdits,
    createRequest: createRequest, nextPostId: nextPostId, copyPrompt: copyPrompt, visualPrompt: visualPrompt,
    parseDraft: parseDraft, parseBatch: parseBatch, queueBrief: queueBrief, migrateLegacy: migrateLegacy, brandToRows: brandToRows,
    rowsToBrand: rowsToBrand, counts: counts, toList: toList, isLibrary: isLibrary, clone: clone, entry: entry
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = HubCore;
