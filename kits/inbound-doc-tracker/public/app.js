const $ = selector => document.querySelector(selector)
const login = $('#login')
const sessionKey = 'switchyard.tracker'
const aiNames = { fallback: 'Local parser', ollama: 'Ollama', openai: 'OpenAI compatible' }

function escape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

function icon(name) {
  return `<svg aria-hidden="true"><use href="#${escape(name)}"/></svg>`
}

// Avoid replacing live controls during polling when nothing has changed.
const rendered = new WeakMap()
function paint(target, markup) {
  const node = $(target)
  if (rendered.get(node) === markup) return
  const key = node.contains(document.activeElement) ? document.activeElement.dataset.focus : null
  node.innerHTML = markup
  rendered.set(node, markup)
  if (key) node.querySelector(`[data-focus="${CSS.escape(key)}"]`)?.focus({ preventScroll: true })
}

let token = ''
let revision = 0
let refreshing = false
let busy = false

function remember(value) {
  token = value
  try {
    if (value) sessionStorage.setItem(sessionKey, value)
    else sessionStorage.removeItem(sessionKey)
  } catch { /* Private browsing may disable storage. Keep this session in memory. */ }
}

async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(path, {
    method,
    signal: AbortSignal.timeout(method === 'GET' ? 12000 : 90000),
    redirect: 'error',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (response.status === 401) {
    remember('')
    if (!$('main').hidden) location.reload()
    throw new Error('Invalid API token. Check your server settings and try again.')
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new Error(data.error || `Request failed (${response.status})`)
  }
  return response.json()
}

async function refresh() {
  if (!token || busy) return
  const id = ++revision
  refreshing = true
  try {
    const display = await load()
    if (id !== revision) return
    display()
    if ($('main').hidden) remember(token)
    login.close()
    $('#auth').reset()
    $('main').hidden = false
    $('#network').textContent = ''
    $('#detailNetwork').textContent = ''
    $('#live').classList.add('ok')
    $('#live').textContent = 'Live'
  } catch (error) {
    if (id !== revision) return
    $('#live').classList.remove('ok')
    $('#live').textContent = 'Offline'
    if ($('main').hidden) {
      $('#authError').textContent = error.message
      if (!login.open) login.showModal()
    } else {
      $('#network').textContent = `Refresh failed. ${error.message}`
      if (detail.open) $('#detailNetwork').textContent = $('#network').textContent
    }
  } finally {
    if (id === revision) refreshing = false
  }
}

function start() {
  login.addEventListener('cancel', event => event.preventDefault())
  $('#auth').onsubmit = async event => {
    event.preventDefault()
    token = $('#token').value.trim()
    if (!token) return
    $('#authError').textContent = ''
    $('#auth button').disabled = true
    await refresh()
    $('#auth button').disabled = false
  }
  $('#logout').onclick = () => { remember(''); location.reload() }
  $('#refresh').onclick = refresh
  try { token = sessionStorage.getItem(sessionKey) || '' } catch { /* Session storage unavailable */ }
  if (token) refresh()
  else login.showModal()
  const poll = () => {
    if (!document.hidden && !login.open && !refreshing) refresh()
  }
  setInterval(poll, 5000)
  document.addEventListener('visibilitychange', poll)
}

const stages = {
  received: ['Received', 'inbox'],
  classifying: ['Classifying', 'scan'],
  in_review: ['In review', 'file'],
  missing_info: ['Missing info', 'alert'],
  error: ['Error', 'x'],
  completed: ['Completed', 'check']
}
const detail = $('#detail')
const status = $('#status')
const alertsOnly = $('#alertsOnly')
const formatTime = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'
})

function time(iso) {
  const date = new Date(iso)
  return `<time datetime="${escape(iso)}" title="${escape(date.toLocaleString())}">${formatTime.format(date)}</time>`
}

function badge(state) {
  return `<span class="badge dot ${escape(state)}">${escape(stages[state][0])}</span>`
}

function documentRow(doc) {
  const id = escape(doc.id)
  return `<tr data-id="${id}">
    <td><button data-focus="${id}" title="${escape(doc.subject)}">
      ${icon(doc.source)}<span>${escape(doc.subject)}</span>
    </button><small>${escape(doc.sender)}</small></td>
    <td>${escape(doc.classification?.clientName ?? '—')}</td>
    <td>${escape(doc.classification?.documentType ?? '—')}</td>
    <td>${badge(doc.status)}</td>
    <td>${time(doc.receivedAt)}</td>
    <td>${doc.activeAlerts
      ? `<span class="badge danger" title="Active alerts">${icon('alert')}${escape(doc.activeAlerts)}</span>`
      : '—'}</td>
  </tr>`
}

function renderPipeline(stats, health, documents, filtered) {
  const storage = health.storageMode === 'postgres' ? 'Postgres' : 'In-memory storage'
  const average = stats.averageClassificationMs == null ? '' : ` · ${Math.round(stats.averageClassificationMs)} ms avg. classification`
  $('#modes').textContent = `${storage} · ${aiNames[health.aiMode]} · ${health.queueDepth} queued${average}`
  paint('#stages', Object.entries(stages).map(([key, [title, symbol]]) =>
    `<button class="stage ${key}" data-focus="${key}" aria-pressed="${status.value === key}">
      <span class="row">${icon(symbol)}${title}</span>
      <strong>${escape(stats.pipeline[key])}</strong>
    </button>`).join(''))
  $('#count').textContent = documents.length
  $('#alertsCount').textContent = stats.activeAlerts
  paint('#documents', documents.map(documentRow).join(''))
  $('#empty').hidden = !!documents.length
  $('#emptyTitle').textContent = filtered ? 'No matching documents' : 'Your inbox is ready'
  $('#emptyHint').textContent = filtered ? 'Try another search or clear the filters.' : 'Simulate an inbound email or upload a document to start tracking.'
  $('#reset').hidden = !filtered
}

function extracted(data) {
  if (!data) return ''
  return `<h4>Extracted fields</h4>
    <p>${escape(data.summary)}</p>
    <dl>
      <dt>Client</dt><dd>${escape(data.clientName)}</dd>
      <dt>Type</dt><dd>${escape(data.documentType)}</dd>
      <dt>Action</dt><dd>${escape(data.requestedAction)}</dd>
      <dt>Confidence</dt><dd>${Math.round(data.confidence * 100)}%</dd>
      <dt>Missing items</dt><dd>${data.missingItems.map(escape).join('<br>') || 'None identified'}</dd>
    </dl>`
}

function alertCard(alert) {
  const id = escape(alert.id)
  const resolved = alert.resolvedAt || alert.acknowledgedAt
  if (resolved) {
    return `<p>${alert.resolvedAt ? 'Resolved' : 'Acknowledged'} ${time(resolved)} · ${escape(alert.message)}</p>`
  }
  return `<div class="alertBox">
    <span class="badge danger">${icon('alert')}Active alert</span> ${time(alert.createdAt)}
    <div>${escape(alert.message)}</div>
    <button data-alert="${id}" data-focus="${id}">${icon('check')}Acknowledge Alert</button>
  </div>`
}

function renderDetail({ document: doc, events, alerts }) {
  paint('#flow', `
    ${badge(doc.status)}
    <h3>${escape(doc.subject)}</h3>
    <p>${escape(doc.sender)}</p>
    ${alerts.filter(a => !a.resolvedAt && !a.acknowledgedAt).map(alertCard).join('')}
    <h4>Lifecycle</h4>
    <ol>${events.map(event => `<li class="${escape(event.status)}">
      <b>${stages[event.status][0]}</b>${time(event.createdAt)}
      <div>${escape(event.message)}</div>
    </li>`).join('')}</ol>
    ${extracted(doc.classification)}
    <h4>Source</h4>
    <p>${escape(doc.body || 'No message text')}</p>
    <ul>${doc.attachments.map(a =>
      `<li>${escape(a.filename)} · ${Number(a.size).toLocaleString()} bytes</li>`).join('')}</ul>
    ${alerts.some(a => a.resolvedAt || a.acknowledgedAt) ? '<h4>Past alerts</h4>' : ''}
    ${alerts.filter(a => a.resolvedAt || a.acknowledgedAt).map(alertCard).join('')}
  `)
  const retry = '<button data-focus="retry">Retry</button>'
  const complete = '<button data-focus="completed" class="primary">Mark Completed</button>'
  paint('#controls', {
    error: retry,
    missing_info: retry + '<button data-focus="in_review">Move to review</button>' + complete,
    in_review: '<button data-focus="missing_info">Flag missing info</button>' + complete
  }[doc.status] ?? '')
}

async function load() {
  const query = new URLSearchParams()
  for (const key of ['q', 'client', 'status']) {
    const value = $('#' + key).value.trim()
    if (value) query.set(key, value)
  }
  if (alertsOnly.ariaPressed === 'true') query.set('alertOnly', 'true')
  const id = detail.open && detail.dataset.id
  const [health, stats, { documents }, selected] = await Promise.all([
    api('/health'), api('/api/stats'), api(`/api/documents?${query}`),
    id && api(`/api/documents/${encodeURIComponent(id)}?metadataOnly=true`)
  ])
  return () => {
    renderPipeline(stats, health, documents, query.size > 0)
    if (selected && detail.open && detail.dataset.id === id) renderDetail(selected)
  }
}

function openDocument(id, message = '') {
  detail.dataset.id = id
  $('#detailNotice').textContent = message
  $('#detailNetwork').textContent = ''
  $('#detail .error').textContent = ''
  paint('#flow', '<p>Loading document…</p>')
  paint('#controls', '')
  detail.showModal()
  $('#flow').scrollTop = 0
  refresh()
}

let noticeTimer
function notify(message) {
  $('#notice').textContent = message
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { $('#notice').textContent = '' }, 4000)
}

async function act(button, run) {
  if (busy) return
  busy = true
  ++revision
  const modal = button.closest('dialog')
  const error = modal?.querySelector('.error')
  if (error) error.textContent = ''
  const hadFocus = document.activeElement === button
  button.disabled = true
  try {
    await run()
  } catch (failure) {
    if (error) error.textContent = failure.message
    else notify(failure.message)
  } finally {
    button.disabled = false
    if (hadFocus && document.activeElement === document.body) button.focus({ preventScroll: true })
    busy = false
    refresh()
  }
}

for (const [key, [label]] of Object.entries(stages)) status.add(new Option(label, key))
$('#stages').onclick = event => {
  const key = event.target.closest('button')?.dataset.focus
  if (!key) return
  status.value = status.value === key ? '' : key
  refresh()
}
status.onchange = refresh
let filterTimer
$('#q').oninput = $('#client').oninput = () => {
  clearTimeout(filterTimer)
  filterTimer = setTimeout(refresh, 220)
}
alertsOnly.onclick = () => {
  alertsOnly.ariaPressed = String(alertsOnly.ariaPressed !== 'true')
  refresh()
}
$('#reset').onclick = () => {
  status.value = $('#client').value = $('#q').value = ''
  alertsOnly.ariaPressed = 'false'
  refresh()
}
$('#documents').onclick = event => {
  const row = event.target.closest('tr')
  if (row) openDocument(row.dataset.id)
}
$('#sweep').onclick = event => act(event.currentTarget, async () => {
  await api('/api/alerts/sweep', {})
  notify('Alert sweep complete')
})

for (const button of document.querySelectorAll('.close')) {
  const modal = button.closest('dialog')
  button.onclick = () => { if (!busy) modal.close() }
  modal.oncancel = event => { if (busy) event.preventDefault() }
}
$('#simulate').onclick = () => $('#samples').showModal()
$('#uploadBtn').onclick = () => $('#uploadDialog').showModal()

async function uploadPayload() {
  const file = $('#fileInput').files[0]
  if (!file?.size || file.size > 10 * 1024 * 1024) {
    throw new Error('Select a nonempty document up to 10 MiB.')
  }
  const contentBase64 = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(',')[1])
    reader.onerror = () => reject(new Error('Could not read this file.'))
    reader.readAsDataURL(file)
  })
  return {
    filename: file.name, contentType: file.type || undefined, contentBase64,
    clientName: $('#clientName').value.trim() || undefined,
    subject: $('#subject').value.trim() || undefined,
    body: $('#body').value
  }
}

for (const form of [$('#sampleForm'), $('#uploadForm')]) {
  form.onsubmit = event => {
    event.preventDefault()
    act(event.submitter || form.querySelector('.primary'), async () => {
      const result = form.id === 'sampleForm'
        ? await api('/api/simulate/email', { type: $('#type').value })
        : await api('/api/documents', await uploadPayload())
      form.reset()
      form.closest('dialog').close()
      openDocument(result.document.id, result.deduplicated ? 'Already received. Showing the existing document.' : 'Document received.')
    })
  }
}
detail.onclick = event => {
  const button = event.target.closest('#controls button, [data-alert]')
  if (!button) return
  act(button, async () => {
    const id = encodeURIComponent(detail.dataset.id)
    const action = button.dataset.focus
    if (button.dataset.alert) {
      await api(`/api/alerts/${encodeURIComponent(button.dataset.alert)}/acknowledge`, {})
      $('#detailNotice').textContent = 'Alert acknowledged.'
    } else if (action === 'retry') {
      await api(`/api/documents/${id}/retry`, {})
      $('#detailNotice').textContent = 'Classification queued.'
    } else {
      await api(`/api/documents/${id}/status`, { status: action }, 'PATCH')
      $('#detailNotice').textContent = 'Status updated.'
    }
  })
}

start()

