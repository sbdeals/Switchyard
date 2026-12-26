const $ = selector => document.querySelector(selector)
const login = $('#login')
const sessionKey = 'switchyard.jarvis'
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

const response = $('#response')
const input = $('#command')
const time = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
})

function connection(protocol, mode) {
  const text = { connected: 'Live', live: 'Live', simulated: 'Simulated', disconnected: 'Disconnected' }
  return `<span class="dot ${escape(mode)}">${text[mode]} ${protocol}</span>`
}

function toggle(item, checked, kind) {
  const label = `${kind === 'devices' ? 'Toggle' : 'Enable'} ${item.name}`
  return `<button role="switch" aria-checked="${checked}" title="${escape(label)}" aria-label="${escape(label)}"
    data-path="${kind}/${encodeURIComponent(item.id)}/toggle" data-focus="${escape(item.id)}"></button>`
}

function deviceCard(device) {
  const state = device.state
  const protocol = device.protocol === 'plex' ? 'Plex' : device.protocol.toUpperCase()
  return `<article class="panel device ${escape(state)}">
    <div class="row">
      ${icon(device.type)}
      ${device.type === 'media' ? '<small>Read only</small>' : toggle(device, state === 'on', 'devices')}
    </div>
    <div>
      <h3>${escape(device.name)}</h3>
      <p>${escape(device.room)}</p>
    </div>
    <div class="state" title="Last update · ${new Date(device.lastUpdated).toLocaleString()}">
      ${escape(state.toUpperCase())}
      <span>
        ${device.requiresApproval ? `<span title="Requires approval" aria-label="Requires approval">${icon('lock')}</span>` : ''}
        ${escape(protocol)}
      </span>
    </div>
  </article>`
}

function routineRow(routine) {
  const last = routine.lastRun ? ` · Last run ${new Date(routine.lastRun).toLocaleString()}` : ''
  return `<article class="row routine">
    <div>
      <h3>${escape(routine.name)}</h3>
      <p><code>${escape(routine.cron)}</code> · ${routine.enabled ? 'Enabled' : 'Disabled'}${last}</p>
    </div>
    ${toggle(routine, routine.enabled, 'routines')}
    <button data-path="routines/${encodeURIComponent(routine.id)}/run"
      data-focus="run-${escape(routine.id)}" aria-label="Run Now · ${escape(routine.name)}">
      ${icon('play')}Run Now
    </button>
  </article>`
}

function approvalRow(item) {
  const id = encodeURIComponent(item.id)
  return `<article class="row">
    <div>
      <strong>${escape(item.summary)}</strong>
      <p>${escape(item.command)} · ${new Date(item.createdAt).toLocaleString()}</p>
    </div>
    <button data-path="approvals/${id}/deny" data-focus="deny-${id}">Deny</button>
    <button data-path="approvals/${id}/approve" data-focus="approve-${id}">${icon('check')}Approve</button>
  </article>`
}

function auditEntry(entry) {
  const date = new Date(entry.timestamp)
  const kind = entry.event.endsWith('.failed') ? 'failed' : entry.event.match(/^(mqtt|approval)\./)?.[1] ?? ''
  return `<article>
    <time title="${date.toLocaleString()}">${time.format(date)}</time>
    <code class="${escape(kind)}">${escape(entry.event)}</code>
    <span>${escape(entry.message)}</span>
  </article>`
}

// A slow or offline media service must not delay the smart-home controls.
let loadingPlex = false
async function refreshPlex() {
  if (loadingPlex) return
  loadingPlex = true
  try {
    const { sessions } = await api('/api/plex')
    paint('#plex', sessions.map(session => `
      <article class="row session">
        <span class="cover">${icon('play')}</span>
        <div>
          <h3>${escape(session.title)}</h3>
          <p>${escape(session.player)} · ${escape(session.user)}</p>
          <span class="dot ${session.state === 'playing' ? 'live' : ''}">${escape(session.state)}</span>
        </div>
      </article>`).join('') || '<p>No active sessions</p>')
  } catch (error) {
    paint('#plex', `<p class="error">${escape(error.message)}</p>`)
  } finally {
    loadingPlex = false
  }
}

async function load() {
  const [health, { devices }, { routines }, { approvals }, { audit }] = await Promise.all([
    api('/health'), api('/api/devices'), api('/api/routines'), api('/api/approvals'), api('/api/audit')
  ])
  return () => {
    $('#modes').textContent = `${health.simulation ? 'Simulation mode · ' : ''}${aiNames[health.aiMode]}`
    $('#timeZone').textContent = health.timeZone
    $('#deviceCount').textContent = devices.length
    $('#pending').hidden = approvals.length === 0
    $('#pendingCount').textContent = approvals.length
    $('#plexMode').textContent = health.plex === 'simulated' ? 'Simulated' : 'Live'
    paint('#connections', connection('MQTT', health.mqtt) + connection('HA', health.ha))
    paint('#devices', devices.map(deviceCard).join(''))
    paint('#routines', routines.map(routineRow).join(''))
    paint('#approvals', approvals.map(approvalRow).join(''))
    paint('#audit', audit.map(auditEntry).join('') || '<p>No activity yet.</p>')
    refreshPlex()
  }
}

async function dispatch(path, body) {
  if (busy) return
  busy = true
  ++revision
  const controls = document.querySelectorAll('main button')
  const focused = document.activeElement
  for (const button of controls) button.disabled = true
  response.textContent = 'Sending request…'
  response.dataset.status = 'working'
  try {
    const { status, message } = await api(`/api/${path}`, body)
    response.dataset.status = status
    response.textContent = message
    if (body.command && input.value.trim() === body.command) input.value = ''
  } catch (error) {
    response.dataset.status = 'error'
    response.textContent = error.message
  } finally {
    for (const button of controls) button.disabled = false
    if (document.activeElement === document.body) focused.focus({ preventScroll: true })
    busy = false
    await refresh()
    if (response.dataset.status === 'pending_approval') $('#pending').scrollIntoView({ block: 'nearest' })
    if (response.dataset.status === 'error') response.scrollIntoView({ block: 'nearest' })
  }
}

$('#ask').onsubmit = event => {
  event.preventDefault()
  if (input.value.trim()) dispatch('command', { command: input.value.trim() })
}
$('#examples').onclick = event => {
  const button = event.target.closest('button')
  if (button) dispatch('command', { command: button.textContent })
}
$('main').onclick = event => {
  const button = event.target.closest('button[data-path]')
  if (!button) return
  const path = button.dataset.path
  const enabled = button.getAttribute('aria-checked') === 'true'
  if (path.startsWith('devices/')) dispatch(path, { state: enabled ? 'off' : 'on' })
  else if (path.endsWith('/toggle')) dispatch(path, { enabled: !enabled })
  else dispatch(path, {})
}

start()

