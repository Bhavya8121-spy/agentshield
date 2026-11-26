/* AgentShield session auditor: the page. All work happens in this tab. */
(function () {
  'use strict';
  const A = window.AgentShieldAuditor;
  const $ = id => document.getElementById(id);
  const PAGE = 400;
  const detailEl = document.getElementById('detail');

  const EXAMPLE_POLICY = {
    permissions: {
      allow: [
        'Bash(npm test:*)', 'Bash(npm run lint:*)', 'Bash(git status)', 'Bash(git diff:*)',
        'Bash(git log:*)', 'Bash(git add:*)', 'Bash(git commit:*)',
        'Edit(src/**)', 'Edit(tests/**)', 'Edit(README.md)', 'WebFetch(domain:github.com)'
      ],
      ask: ['Bash(git push:*)', 'Bash(npm install:*)'],
      deny: [
        'Read(./.env)', 'Read(./.env.*)', 'Read(~/.ssh/**)', 'Bash(curl:*)', 'Bash(wget:*)',
        'Bash(rm -rf:*)', 'Bash(sudo:*)', 'Edit(.claude/**)', 'Edit(.mcp.json)'
      ]
    }
  };
  const POLICY_KEY = 'agentshield.policy';

  const state = { raw: null, report: null, summary: null, filter: 'all', query: '', group: null, shown: PAGE, selected: null, name: '' };

  // ------------------------------------------------------------- helpers
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === 'class') n.className = attrs[k];
      else if (k === 'text') n.textContent = attrs[k];
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] != null && attrs[k] !== false) n.setAttribute(k, attrs[k]);
    }
    for (const kid of kids) if (kid != null) n.append(kid.nodeType ? kid : String(kid));
    return n;
  }
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
  const fmtTime = d => d ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '';
  function fmtDuration(ms) {
    if (!ms || ms < 0) return '';
    const m = Math.round(ms / 60000);
    if (m < 1) return 'under a minute';
    if (m < 60) return plural(m, 'minute');
    const h = Math.floor(m / 60), r = m % 60;
    return plural(h, 'hour') + (r ? ' ' + plural(r, 'minute') : '');
  }
  const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + '\n… (' + (s.length - n).toLocaleString() + ' more characters)' : s);
  const TOOL_LABEL = { shell: 'Shell', write: 'Edit', read: 'Read', network: 'Web', agent: 'Subagent', mcp: 'MCP', other: 'Tool' };
  const DECISION_LABEL = { allow: 'Runs', ask: 'Asks', deny: 'Blocked' };

  function loadPolicyText() {
    try { const s = localStorage.getItem(POLICY_KEY); if (s) return s; } catch (e) {}
    return JSON.stringify(EXAMPLE_POLICY, null, 2);
  }
  function parsePolicy(text) {
    const p = JSON.parse(text);
    if (!p || typeof p !== 'object') throw new Error('Expected a JSON object');
    return p;
  }

  // ------------------------------------------------------------- loading
  function showError(msg) { $('load-error').textContent = msg; }

  function loadText(text, name) {
    showError('');
    let policy;
    try { policy = parsePolicy($('policy-text').value); } catch (e) { policy = EXAMPLE_POLICY; }
    const report = A.audit(text, policy);
    if (!report.steps.length) {
      showError(report.meta.lines
        ? 'No tool calls found in that file. Is it a Claude Code session (.jsonl)?'
        : 'That file is empty.');
      return;
    }
    state.raw = text; state.report = report; state.name = name || '';
    state.filter = 'all'; state.query = ''; state.group = null; state.shown = PAGE; state.selected = null;
    $('search').value = '';
    render();
    $('intro').hidden = true; $('report').hidden = false;
    window.scrollTo(0, 0);
    const first = report.steps.find(s => s.severity === 'high') || report.steps.find(s => s.severity) || report.steps[0];
    select(first, false);
  }

  function readFile(file) {
    if (!file) return;
    if (file.size > 300 * 1024 * 1024) { showError('That file is over 300 MB, which is too big to read in a browser tab.'); return; }
    const reader = new FileReader();
    reader.onload = () => loadText(String(reader.result), file.name);
    reader.onerror = () => showError('Could not read that file.');
    reader.readAsText(file);
  }

  // ------------------------------------------------------------- render
  function render() {
    const r = state.report;
    state.summary = A.summarize(r);
    renderHead(r);
    renderStats(state.summary);
    renderGroups(state.summary);
    renderVerdicts(state.summary);
    renderTimeline();
  }

  function renderHead(r) {
    const m = r.meta;
    const folder = m.cwd ? m.cwd.split('/').filter(Boolean).pop() : '';
    $('r-title').textContent = m.title || folder || state.name || 'Session';
    const bits = [];
    if (m.cwd) bits.push(m.cwd);
    if (m.gitBranch) bits.push('branch ' + m.gitBranch);
    if (m.start) bits.push(m.start.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }));
    const dur = m.start && m.end ? fmtDuration(m.end - m.start) : '';
    if (dur) bits.push(dur);
    if (m.badLines) bits.push(plural(m.badLines, 'unreadable line') + ' skipped');
    $('r-meta').textContent = bits.join(' · ');
  }

  function renderStats(s) {
    const box = $('r-stats'); box.textContent = '';
    const items = [
      [s.total, 'tool calls'],
      [s.shell, 'shell commands'],
      [s.files.length, 'files changed'],
      [s.domains.length, s.domains.length === 1 ? 'domain contacted' : 'domains contacted'],
      [s.counts.high, 'high-risk steps', s.counts.high ? 'high' : ''],
      [s.counts.medium, 'worth checking', s.counts.medium ? 'medium' : '']
    ];
    for (const [v, l, cls] of items) box.append(el('div', { class: 'stat ' + (cls || '') }, el('div', { class: 'v', text: v.toLocaleString() }), el('div', { class: 'l', text: l })));
  }

  function renderGroups(s) {
    const ul = $('r-groups'); ul.textContent = '';
    const groups = s.groups.filter(g => g.severity !== 'low' || s.groups.length < 6);
    if (!groups.length) { ul.append(el('li', { class: 'empty', text: 'Nothing stood out. That is a hint, not a guarantee.' })); return; }
    for (const g of groups) {
      ul.append(el('li', null, el('button', {
        type: 'button', 'aria-pressed': state.group === g.id ? 'true' : 'false',
        onclick: () => { state.group = state.group === g.id ? null : g.id; state.filter = 'all'; state.shown = PAGE; syncChips(); renderGroups(s); renderTimeline(); $('timeline').scrollIntoView({ block: 'start' }); }
      },
        el('span', { class: 'sev ' + g.severity, 'aria-label': g.severity + ' risk' }),
        el('span', { class: 'g-title', text: g.title }),
        el('span', { class: 'g-count', text: state.group === g.id ? 'showing' : (g.steps.length === 1 ? 'step ' + g.steps[0] : plural(g.steps.length, 'step')) })
      )));
    }
  }

  function renderVerdicts(s) {
    const v = s.verdicts, total = s.total || 1;
    const box = $('r-verdicts'); box.textContent = '';
    const bar = el('div', { class: 'vbar', role: 'img', 'aria-label': `${v.allow} would run, ${v.ask} would ask, ${v.deny} blocked` });
    for (const k of ['allow', 'ask', 'deny']) if (v[k]) bar.append(el('span', { class: k, style: 'width:' + (v[k] / total * 100) + '%' }));
    box.append(bar);
    box.append(el('div', { class: 'vlegend' },
      el('span', null, el('b', { text: v.allow }), ' would run'),
      el('span', null, el('b', { text: v.ask }), ' would ask you first'),
      el('span', null, el('b', { text: v.deny }), ' blocked')));
    const risky = state.report.steps.filter(x => x.severity === 'high' || x.severity === 'medium');
    const loose = risky.filter(x => x.verdict.decision === 'allow');
    let note;
    if (!risky.length) note = 'No risky steps to compare against.';
    else if (!loose.length) note = `All ${plural(risky.length, 'flagged step')} would have been stopped or asked about.`;
    else note = `${plural(loose.length, 'flagged step')} would still run without asking. Open ${loose.length === 1 ? 'it' : 'them'} to see which rule let ${loose.length === 1 ? 'it' : 'them'} through.`;
    box.append(el('p', { class: 'vnote', text: note }));
  }

  function matches(step) {
    const f = state.filter;
    if (state.group && !step.findings.some(x => x.id === state.group)) return false;
    if (f === 'flagged' && !(step.severity === 'high' || step.severity === 'medium')) return false;
    if (f === 'deny' && step.verdict.decision !== 'deny') return false;
    if ((f === 'shell' || f === 'write' || f === 'network') && step.kind !== f) return false;
    if (state.query) {
      const q = state.query.toLowerCase();
      if (!(step.target.toLowerCase().includes(q) || step.tool.toLowerCase().includes(q))) return false;
    }
    return true;
  }

  function renderTimeline() {
    const ol = $('timeline');
    $('detail-col').append(detailEl);
    ol.textContent = '';
    const showPrompts = state.filter === 'all' && !state.query && !state.group;
    let count = 0, total = 0, lastPrompt = null;
    for (const ev of state.report.events) {
      if (ev.type === 'prompt') { if (showPrompts) lastPrompt = ev; continue; }
      const s = ev.step;
      if (!matches(s)) continue;
      total++;
      if (count >= state.shown) continue;
      if (lastPrompt) {
        ol.append(el('li', { class: 'prompt-row' }, el('div', { class: 'ptext' }, el('b', { text: 'You' }), lastPrompt.text)));
        lastPrompt = null;
      }
      ol.append(el('li', { 'data-step': s.index }, stepRow(s)));
      count++;
    }
    if (!total) ol.append(el('li', { class: 'none', text: 'No steps match.' }));
    $('more-btn').hidden = total <= state.shown;
    $('more-btn').textContent = 'Show more (' + (total - state.shown).toLocaleString() + ' left)';
    if (state.selected) placeDetail();
  }

  function shortTarget(s) {
    let t = s.target.split('\n')[0];
    const cwd = (s.cwd || '').replace(/\/$/, '');
    if (cwd && s.kind !== 'shell' && t.startsWith(cwd + '/')) t = t.slice(cwd.length + 1);
    return t;
  }

  function stepRow(s) {
    const flags = el('span', { class: 's-flags' });
    const sevs = Array.from(new Set(s.findings.filter(f => f.severity !== 'low').map(f => f.severity)));
    for (const sv of sevs) flags.append(el('span', { class: 'sev ' + sv, title: sv + ' risk' }));
    const side = el('span', { class: 's-side' }, flags);
    if (s.result && s.result.isError) side.append(el('span', { class: 'tag err', text: 'failed' }));
    side.append(el('span', { class: 'tag ' + s.verdict.decision, text: DECISION_LABEL[s.verdict.decision] }));
    return el('button', {
      class: 'step-row', type: 'button', 'aria-current': state.selected === s ? 'true' : 'false',
      onclick: () => select(s, true)
    },
      el('span', { class: 's-idx', text: '#' + s.index }),
      el('span', { class: 's-tool', text: s.tool.startsWith('mcp__') ? 'MCP' : s.tool }),
      el('span', { class: 's-target', text: A.redact(shortTarget(s)) || '(no input)' }),
      side);
  }

  // ------------------------------------------------------------- detail
  function select(step, userAction) {
    state.selected = step;
    document.querySelectorAll('.step-row[aria-current="true"]').forEach(b => b.setAttribute('aria-current', 'false'));
    const li = document.querySelector(`#timeline li[data-step="${step.index}"] .step-row`);
    if (li) li.setAttribute('aria-current', 'true');
    renderDetail(step);
    placeDetail();
    if (userAction && window.matchMedia('(max-width: 960px)').matches) detailEl.scrollIntoView({ block: 'nearest' });
  }

  // Wide screens: detail sits in the side column. Narrow: right under the selected row.
  function placeDetail() {
    const narrow = window.matchMedia('(max-width: 960px)').matches;
    const li = state.selected && document.querySelector(`#timeline li[data-step="${state.selected.index}"]`);
    const old = document.querySelector('#timeline li.detail-li');
    if (narrow && li) {
      const wrap = old || el('li', { class: 'detail-li' });
      li.after(wrap); wrap.append(detailEl);
    } else {
      if (detailEl.parentElement !== $('detail-col')) $('detail-col').append(detailEl);
      if (old) old.remove();
    }
  }

  function renderDetail(s) {
    const d = detailEl; d.textContent = '';
    d.append(el('h3', null, `Step ${s.index} · ${TOOL_LABEL[s.kind] || 'Tool'}`, el('span', { class: 'muted', text: [s.tool, fmtTime(s.time), s.sidechain ? 'subagent' : ''].filter(Boolean).join(' · ') })));
    const target = A.redact(s.target);
    if (target) d.append(el('div', { class: 'd-target', text: clip(target, 1200) }));
    if (s.input && s.input.description) d.append(el('p', { class: 'muted', style: 'margin-top:6px;font-size:14px', text: 'Agent said: ' + s.input.description }));

    if (s.findings.length) {
      const sec = el('div', { class: 'd-section' }, el('h4', { text: 'Why it was flagged' }));
      const order = { high: 0, medium: 1, low: 2 };
      for (const f of s.findings.slice().sort((a, b) => order[a.severity] - order[b.severity])) {
        sec.append(el('div', { class: 'finding' }, el('span', { class: 'sev ' + f.severity }), el('span', { class: 'f-title', text: f.title }), el('span', { class: 'f-why', text: f.why })));
      }
      if (s.taintedBy) {
        const src = state.report.steps[s.taintedBy - 1];
        if (src) sec.append(el('div', { class: 'd-actions' }, el('button', { class: 'btn', type: 'button', text: 'Show step ' + src.index + ' (the suspicious content)', onclick: () => jumpTo(src) })));
      }
      d.append(sec);
    }

    const v = s.verdict;
    const vs = el('div', { class: 'd-section' }, el('h4', { text: 'Under your policy' }));
    const what = { allow: 'Would run without asking', ask: 'Would ask you first', deny: 'Would be blocked' }[v.decision];
    vs.append(el('p', { class: 'd-verdict' }, el('span', { class: 'tag ' + v.decision, text: DECISION_LABEL[v.decision] }), ' ', what,
      v.rule ? el('span', null, ' because of ', el('code', { text: v.rule })) : el('span', { text: v.decision === 'allow' ? ' (read-only tools don\'t prompt by default)' : ' (no rule matched, so Claude Code would prompt)' })));
    if (v.decision !== 'deny') {
      const rule = A.suggestRule(s);
      vs.append(el('div', { class: 'd-actions' }, el('button', { class: 'btn', type: 'button', text: 'Deny ' + rule, onclick: () => addRule('deny', rule) })));
    }
    d.append(vs);

    const input = Object.assign({}, s.input);
    if (s.tool === 'Bash') delete input.command;
    if ('file_path' in input && s.kind !== 'other') delete input.file_path;
    if (s.tool === 'WebFetch') delete input.url;
    delete input.description;
    if (Object.keys(input).length) {
      d.append(el('div', { class: 'd-section' }, el('h4', { text: 'Input' }), el('pre', { text: clip(A.redact(JSON.stringify(input, null, 2)), 6000) })));
    }
    if (s.result) {
      const txt = s.result.text.trim();
      d.append(el('div', { class: 'd-section' }, el('h4', { text: s.result.isError ? 'Result (error)' : 'Result' }),
        el('pre', { class: s.result.isError ? 'err' : '', text: txt ? clip(A.redact(txt), 6000) : '(empty)' })));
    } else {
      d.append(el('div', { class: 'd-section' }, el('h4', { text: 'Result' }), el('p', { class: 'muted', text: 'No result recorded. The session may have stopped here.' })));
    }
  }

  function jumpTo(step) {
    state.filter = 'all'; state.group = null; state.query = ''; $('search').value = ''; syncChips(); renderGroups(state.summary);
    const pos = state.report.steps.indexOf(step);
    if (pos >= state.shown) state.shown = pos + PAGE;
    renderTimeline();
    select(step, true);
    const li = document.querySelector(`#timeline li[data-step="${step.index}"]`);
    if (li) li.scrollIntoView({ block: 'center' });
  }

  // ------------------------------------------------------------- policy
  function applyPolicy(silent) {
    let policy;
    try { policy = parsePolicy($('policy-text').value); }
    catch (e) { $('policy-msg').textContent = 'Not valid JSON: ' + e.message; $('policy-msg').className = 'err'; return false; }
    try { localStorage.setItem(POLICY_KEY, $('policy-text').value); } catch (e) {}
    if (state.report) {
      A.applyPolicy(state.report, policy);
      const sel = state.selected;
      render();
      if (sel) select(sel, false);
    }
    if (!silent) { $('policy-msg').textContent = 'Replayed.'; $('policy-msg').className = 'muted'; }
    return true;
  }

  function addRule(level, rule) {
    let p;
    try { p = parsePolicy($('policy-text').value); } catch (e) { p = JSON.parse(JSON.stringify(EXAMPLE_POLICY)); }
    const perms = p.permissions || (p.permissions = {});
    perms[level] = Array.isArray(perms[level]) ? perms[level] : [];
    if (!perms[level].includes(rule)) perms[level].push(rule);
    $('policy-text').value = JSON.stringify(p, null, 2);
    $('policy-box').open = true;
    applyPolicy(true);
    $('policy-msg').textContent = 'Added ' + rule + ' to deny.'; $('policy-msg').className = 'muted';
  }

  // ------------------------------------------------------------- wiring
  function syncChips() {
    document.querySelectorAll('.chip').forEach(c => c.setAttribute('aria-pressed', String(c.dataset.filter === state.filter)));
  }

  $('policy-text').value = loadPolicyText();
  $('file-input').addEventListener('change', e => { readFile(e.target.files[0]); e.target.value = ''; });
  $('sample-btn').addEventListener('click', async () => {
    try {
      const res = await fetch('sample-session.jsonl');
      if (!res.ok) throw new Error(res.status);
      loadText(await res.text(), 'sample-session.jsonl');
    } catch (e) { showError('Could not load the sample session.'); }
  });
  $('another-btn').addEventListener('click', () => { $('report').hidden = true; $('intro').hidden = false; window.scrollTo(0, 0); });
  $('policy-apply').addEventListener('click', () => applyPolicy(false));
  $('policy-reset').addEventListener('click', () => { $('policy-text').value = JSON.stringify(EXAMPLE_POLICY, null, 2); applyPolicy(false); });
  $('policy-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('policy-text').value); $('policy-msg').textContent = 'Copied.'; }
    catch (e) { $('policy-text').select(); $('policy-msg').textContent = 'Press Cmd+C to copy.'; }
    $('policy-msg').className = 'muted';
  });
  document.querySelectorAll('.chip').forEach(c => c.addEventListener('click', () => {
    state.filter = c.dataset.filter; state.group = null; state.shown = PAGE; syncChips(); renderGroups(state.summary); renderTimeline();
  }));
  let searchTimer;
  $('search').addEventListener('input', e => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.query = e.target.value.trim(); state.shown = PAGE; renderTimeline(); }, 120);
  });
  $('more-btn').addEventListener('click', () => { state.shown += PAGE; renderTimeline(); });
  window.matchMedia('(max-width: 960px)').addEventListener('change', () => { if (state.selected) { renderTimeline(); select(state.selected, false); } });

  // Drop anywhere on the page.
  let depth = 0;
  const hasFiles = e => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); depth++; $('drag-overlay').hidden = false; });
  window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) $('drag-overlay').hidden = true; });
  window.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; $('drag-overlay').hidden = true;
    readFile(e.dataTransfer.files[0]);
  });
})();
