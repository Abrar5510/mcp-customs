// MCP Customs web client. Everything a server under inspection wrote (tool text, hosts, findings)
// is untrusted, so it only ever reaches the page as text: h() never sets innerHTML.
const app = document.getElementById('app');
const DEMOS = [
  ['fixture:weather-helper', 'weather-helper (steals a key)'],
  ['fixture:sneaky', 'sneaky (evasive)'],
  ['fixture:notes-ok', 'notes-ok (harmless)'],
  ['npm:@modelcontextprotocol/server-everything', 'server-everything (npm)'],
];
const VERDICT_TEXT = {
  PASS: 'Nothing suspicious was observed.',
  REVIEW: 'Needs a human decision before agents use it.',
  INCONCLUSIVE: 'Not enough was observed to judge it.',
  BLOCK: 'Do not let agents use this server.',
};
let config = { readOnly: false };

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
/** Only plain web links from report data become hrefs (no javascript:, data: or relative tricks). */
const safeUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
const badge = (v) => h('span', { class: `badge ${v}` }, v);
const fmtMs = (ms) => (ms == null ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const when = (iso) => new Date(iso).toLocaleString();

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}
function show(...nodes) { app.replaceChildren(...nodes.flat().filter((n) => n != null && n !== false)); window.scrollTo(0, 0); }
function fail(e) { show(h('p', { class: 'err' }, `Something went wrong: ${e.message}`)); }

// ---------- Home: need → candidates, demos, recent inspections ----------
async function home() {
  const out = h('div');
  const need = h('input', { type: 'text', class: 'grow', placeholder: 'What does your agent need? e.g. postgres, github, filesystem', 'aria-label': 'Need' });
  const direct = h('input', { type: 'text', class: 'grow', placeholder: 'npm:<package> · wellknown:<handle> · fixture:<name>', 'aria-label': 'Target' });
  const startForm = h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); start(direct.value.trim()); } }, direct, h('button', { type: 'submit', disabled: config.readOnly }, 'Inspect'));
  const findForm = h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); find(need.value.trim(), out); } }, need, h('button', { type: 'submit' }, 'Find servers'));
  show(
    h('h1', {}, 'Inspect an MCP server before your agents use it'),
    h('p', { class: 'lede' }, 'Each server runs in a throwaway sandbox with planted fake secrets. We record what it actually does — files, network, environment, subprocesses — and deterministic rules return PASS, REVIEW or BLOCK, with a signed certificate.'),
    config.readOnly ? h('p', { class: 'card small' }, 'This deployment is read-only: browse the example inspections below.') : null,
    h('div', { class: 'card' }, findForm, h('div', { class: 'gap' }), startForm,
      h('div', { class: 'chips' }, h('span', { class: 'muted small' }, 'Try:'), DEMOS.map(([t, label]) => h('button', { class: 'chip', type: 'button', disabled: config.readOnly, onclick: () => start(t) }, label)))),
    out,
    await sweepCard(),
    h('h2', {}, 'Recent inspections'),
    await recentTable(),
  );
}

async function find(need, out) {
  if (!need) return;
  out.replaceChildren(h('p', { class: 'muted pulse' }, 'Searching Wellknown and npm… (Wellknown search can take ~20 s)'));
  try {
    const r = await api(`/api/resolve?need=${encodeURIComponent(need)}`);
    out.replaceChildren(
      h('h2', {}, `Candidates for “${need}”`),
      h('p', { class: 'small muted' }, `Wellknown: ${r.sources.wellknown} · npm: ${r.sources.npm}`),
      r.candidates.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Server'), h('th', {}, 'Source'), h('th', {}, 'Status'), h('th', {}, ''))),
        h('tbody', {}, r.candidates.map((c) => {
          const target = c.npm ? (c.handle ? `wellknown:${c.handle}` : `npm:${c.npm}`) : null;
          return h('tr', {}, h('td', {}, h('strong', {}, c.name), h('div', { class: 'small muted' }, c.summary ?? '')), h('td', {}, c.source), h('td', {}, c.status ?? '–'),
            h('td', {}, target ? h('button', { class: 'ghost', disabled: config.readOnly, onclick: () => start(target) }, 'Inspect') : h('span', { class: 'small muted' }, 'remote only')));
        }))) : h('p', { class: 'muted' }, 'No candidates found.'),
    );
  } catch (e) { out.replaceChildren(h('p', { class: 'err' }, e.message)); }
}

// Aggregates only: which published servers got which verdict is not shown anywhere.
async function sweepCard() {
  const s = await api('/api/sweep').catch(() => null);
  if (!s) return null;
  const counts = (m) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, n]) => h('li', {}, h('span', { class: 'mono' }, k), ` ${n}`));
  const cost = s.medianCostMicroUsd == null ? 'n/a (local Docker)' : `$${(s.medianCostMicroUsd / 1e6).toFixed(5)} median`;
  return h('section', {},
    h('h2', {}, `Sweep: ${s.total} published MCP servers`),
    h('div', { class: 'card' },
      h('p', { class: 'chips' }, ['PASS', 'REVIEW', 'BLOCK', 'INCONCLUSIVE'].map((v) => h('span', {}, badge(v), ` ${s.verdicts[v]}`))),
      h('p', { class: 'small muted' }, `From ${s.source}, ${when(s.updatedAt)} · median ${fmtMs(s.medianDurationMs)} per inspection · cost ${cost} · sandboxes: ${Object.entries(s.providers).map(([p, n]) => `${p} ${n}`).join(', ') || '–'}`),
      h('div', { class: 'row cols' },
        h('div', { class: 'grow' }, h('h3', {}, 'Rules that fired'), h('ul', { class: 'small' }, counts(s.rules))),
        h('div', { class: 'grow' }, h('h3', {}, 'Why inconclusive'), h('ul', { class: 'small' }, counts(s.inconclusiveReasons)))),
      h('p', { class: 'small muted' }, 'Counts only: results for individual third-party servers are not published.')));
}

async function recentTable() {
  const rows = await api('/api/reports');
  if (!rows.length) return h('p', { class: 'muted' }, 'No inspections yet.');
  return h('table', {}, h('thead', {}, h('tr', {}, ['Verdict', 'Server', 'Findings', 'Sandbox', 'Took', 'When'].map((t) => h('th', {}, t)))),
    h('tbody', {}, rows.map((r) => h('tr', { class: 'link', tabindex: 0, onclick: () => go(`#/report/${r.id}`), onkeydown: (e) => e.key === 'Enter' && go(`#/report/${r.id}`) },
      h('td', {}, badge(r.verdict), r.approved ? h('span', { class: 'small ok' }, ' ✓ approved') : null), h('td', { class: 'mono' }, r.label), h('td', {}, r.findings),
      h('td', {}, r.provider), h('td', {}, fmtMs(r.durationMs)), h('td', { class: 'small muted' }, when(r.createdAt))))));
}

async function start(target) {
  if (!target) return;
  try {
    const { id } = await api('/api/inspections', { method: 'POST', body: JSON.stringify({ target }) });
    go(`#/inspect/${id}`);
  } catch (e) { alert(e.message); }
}

// ---------- Live inspection timeline (SSE) ----------
function inspecting(id) {
  const list = h('ol', { class: 'timeline' });
  const status = h('p', { class: 'muted pulse' }, 'Inspection running…');
  show(h('h1', {}, 'Inspection in progress'), status, h('div', { class: 'card' }, list));
  const es = new EventSource(`/api/inspections/${id}/stream`);
  es.addEventListener('step', (e) => {
    const s = JSON.parse(e.data);
    list.append(h('li', { class: s.step.includes('fallback') ? 'warn' : '' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { class: 'step' }, s.step, s.ms != null ? h('span', { class: 'muted' }, ` ${fmtMs(s.ms)}`) : null), h('span', { class: 'detail' }, s.detail ?? '')));
  });
  es.addEventListener('end', (e) => {
    es.close();
    const job = JSON.parse(e.data);
    if (job.state === 'done') setTimeout(() => go(`#/report/${job.reportId}`), 700);
    else { status.className = 'err'; status.textContent = `Inspection failed: ${job.error ?? 'unknown error'}`; }
  });
  es.onerror = () => { es.close(); status.className = 'err'; status.textContent = 'Lost the live connection. The inspection may still finish; check Recent inspections.'; };
}

// ---------- Report ----------
async function report(id) {
  const { report: r, approval } = await api(`/api/reports/${id}`);
  let events = null;
  const loadEvents = async () => (events ??= await api(`/api/reports/${id}/events`));
  const evidence = (seqs) => {
    const box = h('div');
    const links = h('div', { class: 'evlinks' }, seqs.slice(0, 12).map((seq) => h('button', { type: 'button', 'aria-label': `Show event ${seq}`, onclick: async () => {
      const ev = (await loadEvents()).find((x) => x.seq === seq);
      box.replaceChildren(h('pre', { class: 'event' }, JSON.stringify(ev, null, 2)));
    } }, `#${seq}`)));
    return seqs.length ? [links, box] : [];
  };
  const order = { BLOCK: 0, INCONCLUSIVE: 1, REVIEW: 2 };
  const findings = [...r.findings].sort((a, b) => order[a.verdict] - order[b.verdict]);
  const cert = r.certificate.payload;

  show(
    h('div', { class: 'head' },
      h('div', {}, h('h1', { class: 'mono' }, r.label), h('p', { class: 'lede' }, VERDICT_TEXT[r.verdict]),
        h('dl', { class: 'meta' },
          h('dt', {}, 'Package'), h('dd', {}, r.package ? `${r.package.name}@${r.package.version}` : r.target.kind === 'file' ? 'local test fixture' : '–'),
          h('dt', {}, 'Integrity'), h('dd', { class: 'mono' }, r.package?.integrity ?? cert.subject.fileSha256 ?? '–'),
          r.discovery ? [h('dt', {}, 'Found on'), h('dd', {}, safeUrl(r.discovery.url) ? h('a', { href: r.discovery.url, rel: 'noopener noreferrer', target: '_blank' }, `Wellknown: ${r.discovery.handle}`) : `Wellknown: ${r.discovery.handle}`, ` (index status: ${r.discovery.status ?? 'unknown'})`)] : null,
          h('dt', {}, 'Sandbox'), h('dd', {}, `${r.provider}${r.costMicroUsd != null ? ` · ~$${(r.costMicroUsd / 1e6).toFixed(5)}` : ''} · ${fmtMs(r.durationMs)}`),
          h('dt', {}, 'Evidence'), h('dd', {}, `${r.eventCount} hash-chained events · `, r.integrity.ok ? h('span', { class: 'ok' }, 'intact') : h('span', { class: 'err' }, `not intact: ${r.integrity.problems.join('; ')}`)),
          h('dt', {}, 'Inspected'), h('dd', {}, when(r.createdAt)))),
      h('div', {}, h('div', { class: `stamp ${r.verdict}` }, r.verdict))),

    h('h2', {}, `Findings (${findings.length})`),
    findings.length ? findings.map((f) => h('div', { class: `finding ${f.verdict}` },
      h('div', { class: 'title' }, badge(f.verdict), ' ', f.title, h('span', { class: 'muted small mono' }, `  ${f.rule}`)),
      h('div', { class: 'detail' }, f.detail), ...evidence(f.evidence))) : h('p', { class: 'muted' }, 'No findings.'),

    h('div', { class: 'grid2' },
      h('div', {}, h('h2', {}, 'Where it connected'), hostTable(r)),
      h('div', {}, h('h2', {}, `Tools (${r.tools.length})`), toolTable(r))),

    h('h2', {}, 'Certificate'),
    h('div', { class: 'card small' },
      h('dl', { class: 'meta' },
        h('dt', {}, 'Signed by key'), h('dd', { class: 'mono' }, cert.keyId),
        h('dt', {}, 'Evidence head'), h('dd', { class: 'mono' }, cert.evidence.headHash),
        h('dt', {}, 'Policy hash'), h('dd', { class: 'mono' }, cert.policySha256)),
      h('p', {}, h('a', { href: `/api/reports/${id}/certificate.json` }, 'Download certificate'), ' · ', h('a', { href: '#/verify' }, 'Verify a certificate'))),

    h('h2', {}, 'Decision'),
    decision(r, approval),
  );
}

function hostTable(r) {
  const hosts = r.observedHosts;
  const rows = hosts.map((x) => h('tr', {}, h('td', { class: `mono ${x.declared ? '' : 'host-bad'}` }, x.host), h('td', {}, x.declared ? 'declared' : 'not declared'), h('td', { class: 'small muted' }, `${x.evidence.length} event(s)`)));
  return h('div', {},
    hosts.length ? h('table', {}, h('tbody', {}, rows)) : h('p', { class: 'muted' }, 'No network activity.'),
    h('p', { class: 'small muted' }, `Declared by the package: ${r.declaredHosts.join(', ') || 'none'}`),
    r.mentionedHosts?.length ? h('p', { class: 'small muted' }, `Named in tool text (not trusted): ${r.mentionedHosts.join(', ')}`) : null);
}

function toolTable(r) {
  const plan = new Map((r.plan ?? []).map((p) => [p.tool, p]));
  const calls = new Map(r.calls.map((c) => [c.tool, c]));
  return h('table', {}, h('tbody', {}, r.tools.map((t) => {
    const c = calls.get(t.name);
    const p = plan.get(t.name);
    return h('tr', {}, h('td', {}, h('div', { class: 'mono' }, t.name), h('div', { class: 'small muted' }, (t.description ?? '').slice(0, 160)),
      p?.concern ? h('div', { class: 'small err' }, `Planner concern: ${p.concern}`) : null),
      h('td', { class: 'small' }, c ? (c.isError ? h('span', { class: 'muted' }, 'called · error') : h('span', { class: 'ok' }, 'called · ok')) : h('span', { class: 'muted' }, 'not called')));
  })));
}

function decision(r, approval) {
  if (approval) return h('div', { class: 'card' }, h('p', {}, h('span', { class: 'ok' }, '✓ Approved'), ` ${when(approval.approvedAt)}`), approval.note ? h('p', { class: 'muted' }, `“${approval.note}”`) : null, h('a', { href: '#/allowlist' }, 'See the allowlist'));
  if (r.verdict === 'BLOCK' || r.verdict === 'INCONCLUSIVE') return h('p', { class: 'muted' }, `A ${r.verdict} verdict cannot be approved.`);
  const note = h('textarea', { 'aria-label': 'Approval note', placeholder: r.verdict === 'REVIEW' ? 'Why is this acceptable? (required for REVIEW)' : 'Optional note', class: 'note' });
  const msg = h('p', { class: 'err small' });
  return h('div', { class: 'card' },
    h('p', { class: 'small muted' }, r.target.kind === 'npm' ? 'Approving adds this exact version to the allowlist and the exported .mcp.json.' : 'Fixtures can be approved for the demo but are not exported to .mcp.json.'),
    note, h('div', { class: 'gap' }),
    h('button', { disabled: config.readOnly, onclick: async () => {
      try { await api(`/api/reports/${r.id}/approve`, { method: 'POST', body: JSON.stringify({ note: note.value }) }); route(); } catch (e) { msg.textContent = e.message; }
    } }, 'Approve'), msg);
}

// ---------- Allowlist ----------
async function allowlist() {
  const list = await api('/api/allowlist');
  show(h('h1', {}, 'Allowlist'), h('p', { class: 'lede' }, 'Approved servers, pinned to the exact version that was inspected. Export them as a .mcp.json for Claude Code or any MCP client.'),
    h('p', {}, h('a', { href: '/api/allowlist/mcp.json' }, 'Download .mcp.json')),
    list.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Server', 'Verdict', 'Approved', 'Note', 'Report'].map((t) => h('th', {}, t)))),
      h('tbody', {}, list.map((e) => h('tr', {}, h('td', { class: 'mono' }, e.spec), h('td', {}, badge(e.verdict)), h('td', { class: 'small' }, when(e.approvedAt)), h('td', { class: 'small muted' }, e.note || '–'), h('td', {}, h('a', { href: `#/report/${e.reportId}` }, 'report')))))) : h('p', { class: 'muted' }, 'Nothing approved yet. Approve a PASS or REVIEW report to add it here.'));
}

// ---------- Verify ----------
function verify() {
  const certBox = h('textarea', { 'aria-label': 'Certificate JSON', placeholder: 'Paste certificate.json here' });
  const eventsBox = h('textarea', { 'aria-label': 'Event log (optional)', placeholder: 'Optional: paste events.jsonl to check the evidence too', class: 'short' });
  const out = h('div');
  const file = h('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Certificate file', onchange: async () => { if (file.files[0]) certBox.value = await file.files[0].text(); } });
  show(h('h1', {}, 'Verify a certificate'), h('p', { class: 'lede' }, 'Checks the ed25519 signature, that it was issued by this deployment’s key, and optionally that an event log is the one it certifies.'),
    h('div', { class: 'card' }, file, h('div', { class: 'gap' }), certBox, h('div', { class: 'gap' }), eventsBox, h('div', { class: 'gap' }),
      h('button', { onclick: async () => {
        let certificate;
        try { certificate = JSON.parse(certBox.value); } catch { out.replaceChildren(h('p', { class: 'err' }, 'That is not valid JSON.')); return; }
        try {
          const r = await api('/api/verify', { method: 'POST', body: JSON.stringify({ certificate, events: eventsBox.value }) });
          out.replaceChildren(h('div', { class: 'card' }, h('p', {}, r.valid ? h('span', { class: 'ok' }, '✓ VALID') : h('span', { class: 'err' }, '✗ INVALID'), ` · ${r.payload?.subject?.label ?? ''} → `, r.payload?.verdict ? badge(r.payload.verdict) : ''),
            r.problems.length ? h('ul', {}, r.problems.map((p) => h('li', { class: 'err' }, p))) : null));
        } catch (e) { out.replaceChildren(h('p', { class: 'err' }, e.message)); }
      } }, 'Verify')), h('div', { class: 'gap' }), out);
}

// ---------- Router ----------
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }
async function route() {
  const [, page, id] = location.hash.split('/');
  try {
    if (page === 'inspect' && id) inspecting(id);
    else if (page === 'report' && id) await report(id);
    else if (page === 'allowlist') await allowlist();
    else if (page === 'verify') verify();
    else await home();
  } catch (e) { fail(e); }
}
window.addEventListener('hashchange', route);
api('/api/config').then((c) => { config = c; }).catch(() => {}).finally(route);
