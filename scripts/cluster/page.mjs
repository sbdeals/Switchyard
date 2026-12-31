// This settings page must still be available to recover files while the dashboard is down.
// Keep the frame, rows and controls in step with agent.css, Page, Section and panel-ui.
export function page(nonce) {
  if (typeof nonce !== "string" || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(nonce)) throw new Error("Invalid page nonce");
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Linked computers · Switchyard</title>
<style nonce="${nonce}">
@font-face{font-family:Geist;src:url(/geist.woff2) format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:Bricolage;src:url(/bricolage.woff2) format("woff2");font-stretch:75% 100%;font-weight:200 800;font-display:swap}
:root{
  color-scheme:dark;--color-bg:#0a0a0f;--color-surface:#16161f;--color-surface-hover:#1d1d28;
  --color-border:#26263340;--color-border-strong:#34344a;--color-border-control:#65658e;
  --color-fg:#ededf2;--color-fg-muted:#9a9aae;--color-fg-subtle:#8888a0;--color-rule:#20202e;
  --color-brand:#a06bff;--color-brand-strong:#7c3aed;--color-brand-deep:#6d28d9;
  --color-ok:#3ecf8e;--color-warn:#f5a623;--color-danger:#ff5c5c;--color-danger-soft:#ff5c5c1a
}
*{box-sizing:border-box;margin:0;scrollbar-width:thin;scrollbar-color:var(--color-border-strong) transparent}
[hidden],p:empty{display:none!important}
body{font:14px/1.625 Geist,system-ui,sans-serif;color:var(--color-fg);min-height:100dvh;
  background:radial-gradient(60rem 60rem at 80% -10%,#6d28d918,transparent 60%),
  radial-gradient(50rem 50rem at -10% 10%,#4f46e514,transparent 55%),var(--color-bg);background-attachment:fixed}
main{max-width:56rem;margin:auto;padding:48px 32px 80px;overflow-wrap:anywhere}
h1,h2{font-family:Bricolage,Geist,system-ui,sans-serif;font-weight:600;font-stretch:84%;letter-spacing:-.02em;line-height:1.08;text-wrap:balance}
h1{font-size:48px}h2{font-size:22px;line-height:1.25}h3{font-size:14.5px;font-weight:500}
p,summary{color:var(--color-fg-muted);font-size:13.5px}
header p{font-size:15px;margin-top:10px}h2+p{font-size:14px;margin-top:8px}h3+p{margin-top:2px}
section{margin-top:36px;padding-top:28px;border-top:1px solid var(--color-rule);display:grid;grid-template-columns:14.5rem minmax(0,1fr);gap:40px}
.stack,details[open]>div{display:grid;gap:12px;align-content:start;min-width:0}
.row,details{border:1px solid var(--color-border);border-radius:16px;padding:14px 20px;min-width:0}
.row,dialog{background:var(--color-surface)}details{padding-block:12px}summary{cursor:pointer}
summary:hover,details[open] summary{color:var(--color-fg)}details[open]>div{margin-top:12px}
.line,.buttons,form{display:flex;align-items:center;flex-wrap:wrap;gap:12px 16px}
.line>div:first-child,form>input{flex:1 1 208px;min-width:0}.buttons,form{gap:8px}
.line+.line,.list>*+*{border-top:1px solid var(--color-rule);margin-top:12px;padding-top:12px}
.state{font-size:13px;color:var(--color-fg-muted)}.state:before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:currentColor;margin-right:7px}
.online:before{background:var(--color-ok)}.warn{color:var(--color-warn)}
button,input,textarea{font:inherit;color:inherit;border-radius:8px;padding:8px 12px;border:1px solid var(--color-border-strong);max-width:100%}
button{cursor:pointer;font-size:13px;font-weight:500;line-height:1.5;background:transparent;transition:background 150ms}
button:hover{background:var(--color-surface-hover)}
.strong{background:var(--color-brand-strong);color:white;font-weight:600;padding-inline:14px;border:0}
.strong:hover{background:var(--color-brand-deep)}.danger{border:0;color:var(--color-danger);padding:6px 10px}
.danger:hover{background:var(--color-danger-soft)}
button:disabled,button[aria-disabled=true]{opacity:.5;cursor:default}
[role=switch]{width:40px;height:24px;position:relative;border-radius:99px;border-color:var(--color-border-control);background:var(--color-surface-hover)}
[role=switch]:before{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:white;transition:left 150ms}
[role=switch][aria-checked=true]{background:var(--color-brand-strong);border-color:var(--color-brand-strong)}
[role=switch][aria-checked=true]:before{left:19px}
input,textarea{background:var(--color-bg);border-color:var(--color-border-control);width:100%}
textarea{resize:vertical}::placeholder{color:var(--color-fg-subtle)}:focus-visible{outline:2px solid var(--color-brand);outline-offset:2px}
output{display:block;user-select:all;font:600 22px/1.4 ui-monospace,monospace;letter-spacing:.04em}
#messages{position:sticky;top:8px;z-index:1}#messages p{margin-top:12px;padding:8px 12px;border-radius:8px;background:var(--color-surface);color:var(--color-fg);border:1px solid var(--color-border-strong)}
#messages [role=alert]{color:var(--color-danger);border-color:#ff5c5c66}
#notes p,.warn,#services p{white-space:pre-wrap}
.list:empty{display:none}
dialog{margin:auto;padding:24px;border-radius:16px;border:1px solid var(--color-border-strong);width:min(26rem,92%);color:inherit;overflow-wrap:anywhere}
dialog::backdrop{background:#0009}dialog .buttons{justify-content:end;margin-top:20px}
@media(max-width:1023px){main{padding-top:32px}section{grid-template-columns:minmax(0,1fr);gap:16px}}
@media(max-width:639px){main{padding-inline:20px}h1{font-size:36px}.row,details{padding-inline:16px}input,textarea{font-size:16px}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
</style><!--session--></head>
<body><main>
<header><h1>Linked computers</h1><p id="status">Connecting to Switchyard…</p></header>
<div id="messages"><p id="offline" role="alert"></p><p id="error" role="alert"></p><p id="notice" role="status"></p></div>
<div id="settings" hidden>
  <section id="connection">
    <div><h2>Connection</h2><p id="capacity"></p><p class="warn" id="problem"></p></div>
    <div class="stack">
      <div class="row">
        <div class="line"><div><h3 id="selfName"></h3><p id="selfSpecs"></p></div><span class="state online">This computer</span></div>
        <div class="line" id="peer"><div><h3 id="peerName"></h3><p id="peerSpecs"></p></div><span class="state" id="peerState"></span></div>
      </div>
      <div class="row stack" id="link">
        <div><h3>Link another computer</h3><p>Both computers can share computing power and back up and recover each other’s Switchyard project data and selected folders. Neither gets desktop access.</p></div>
        <div id="offer" class="stack">
          <div class="line" id="create"><div><p>Enter the code on your other computer.</p></div><button class="strong" id="invite">Get a code</button></div>
          <form id="pairForm" autocomplete="off">
            <input id="code" aria-label="Pairing code" placeholder="8-digit pairing code" inputmode="numeric" required autocomplete="off" spellcheck="false">
            <button class="strong" id="pair">Pair</button>
          </form>
        </div>
        <div id="request" class="stack">
          <p id="instructions"></p><output id="pairingCode"></output>
          <div class="buttons"><button id="approve" class="strong">Approve link</button><button id="cancel">Cancel</button></div>
        </div>
      </div>
      <details id="manage"><summary>Connection settings</summary>
        <div><div class="line"><div><h3>Sharing</h3><p id="sharing"></p></div>
          <button id="pause" role="switch" aria-label="Allow sharing" aria-checked="true"></button></div>
          <div class="buttons"><button class="danger" id="unlink">Unlink computer</button></div></div>
      </details>
      <details id="work"><summary>Work and models</summary><div>
        <div id="services" class="list"></div><p id="serviceWarnings" class="warn"></p>
        <div class="line"><div><h3 id="running"></h3><p>If a computer disconnects, the other finishes replicated checks.</p></div><button id="check">Test connection</button></div>
        <div class="line"><div><h3>File check</h3><p>Both computers verify the files you choose. Up to 1 MB total.</p></div><button id="verify">Choose files</button><input id="files" type="file" multiple hidden></div>
        <div id="jobs" class="list"></div><div id="models" class="list"></div>
      </div></details>
    </div>
  </section>
  <section id="backups">
    <div><h2>Backups</h2><p id="storage"></p></div>
    <div class="stack">
      <div class="row stack" id="backupInfo">
        <div class="line"><div><h3 id="verified"></h3><p id="backupState"></p></div><button id="backup">Back up now</button></div>
        <p id="alerts" class="warn"></p>
      </div>
      <div class="row stack" id="takeover">
        <div><h3 id="recoveryState"></h3><p id="recoveryAlerts" class="warn"></p></div>
        <div class="list" id="copies"></div>
      </div>
      <details id="versions"><summary>Recover a backup</summary><div>
        <p>Recover a copy on this computer, even when the other computer is offline.</p>
        <div id="incoming" class="list"></div>
      </div></details>
      <details id="sent"><summary>Copies on the other computer</summary><div><div id="outgoing" class="list"></div></div></details>
      <details id="folders"><summary>Included projects and folders</summary><div>
        <div class="line" id="dashboardRow"><div><h3>Include tested Switchyard backups</h3><p>These backups can contain app secrets. Enable only if you trust the other computer.</p></div>
          <button id="dashboard" role="switch" aria-checked="false" aria-label="Include tested Switchyard backups"></button></div>
        <div id="projects" class="list"></div><div class="line"><p>Git projects include tracked files only. Check for secrets before sharing.</p><button id="addProject">Add folder</button></div>
      </div></details>
      <details id="notebook"><summary>Project notes</summary><div>
        <form id="noteForm"><textarea id="noteText" rows="2" maxlength="2048" placeholder="Write a project note" aria-label="Project note" required></textarea>
          <button id="note">Save note</button></form>
        <div id="notes" class="list"></div>
      </div></details>
    </div>
  </section>
</div>
<dialog id="question" aria-labelledby="questionText">
  <h3 id="questionText"></h3><div class="buttons"><button id="dismiss" autofocus>Cancel</button><button id="confirm"></button></div>
</dialog>
</main><script nonce="${nonce}">(${client.toString()})()</script></body></html>`;
}

// Serialize this function as the nonce-bearing script. All server data enters the DOM as text.
function client() {
  const $ = id => document.getElementById(id);
  const text = (id, value = "") => {
    if ($(id).textContent !== value) $(id).textContent = value;
  };
  const show = (id, on) => { $(id).hidden = !on; };
  const time = value => value ? new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
  const count = (n, unit) => n.toLocaleString() + " " + unit + (n === 1 ? "" : "s");
  const bytes = n => {
    const i = n > 0 ? Math.min(4, Math.floor(Math.log2(n) / 10)) : 0;
    return (n / 1024 ** i).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " " + ["B","KB","MB","GB","TB"][i];
  };
  const words = (...parts) => parts.filter(Boolean).join(" · ");
  const specs = d => words(count(d.slots, "slot"), count(d.cpus, "CPU"), bytes(d.freeBytes) + " of " + bytes(d.memoryBytes) + " RAM free");
  let state, busy = false, offline = true, reading = false, version = 0, timer;

  function controls() {
    for (const button of document.querySelectorAll("#settings button")) {
      const disabled = busy || offline || button.dataset.blocked === "true";
      if (button.getAttribute("role") === "switch") button.setAttribute("aria-disabled", disabled);
      else button.disabled = disabled;
    }
  }

  // Preserve open disclosures, focused actions and in-progress edits across status polls.
  const previous = new Map();
  function list(id, rows, empty = "") {
    const key = JSON.stringify(rows);
    if (previous.get(id) === key) return;
    previous.set(id, key);
    const lines = rows.map(([title, line, action, label, key]) => {
      const row = document.createElement("div");
      row.className = "line";
      const copy = document.createElement("div");
      const heading = document.createElement("h3"), detail = document.createElement("p");
      heading.textContent = title;
      detail.textContent = line;
      copy.append(heading, detail);
      row.append(copy);
      if (action) {
        const button = document.createElement("button");
        button.textContent = label;
        button.dataset.action = action;
        button.dataset.id = key;
        button.setAttribute("aria-label", label + " " + title);
        if (action === "removeProject") button.className = "danger";
        row.append(button);
      }
      return row;
    });
    if (!lines.length && empty) {
      const line = document.createElement("p");
      line.textContent = empty;
      lines.push(line);
    }
    $(id).replaceChildren(...lines);
  }

  function canCopy(s, service) {
    return s.peer && !s.paused && !s.peer.paused && service?.enabled === true;
  }
  function serviceFor(s, id) {
    return id === "inference" ? s.inference : s.apps?.find(app => app.id === id);
  }
  function render(s) {
    const { self, peer, invite, pending, requesting, jobs, models, backup, paused } = s;
    const online = !!peer && (peer.online ?? s.connected), sharing = online && !paused && !peer.paused;
    const device = id => id === self.id ? self.name : id === peer?.id ? peer.name : "Other computer";
    text("status", "Switchyard on " + self.name);
    text("problem", s.problem);
    text("selfName", self.name);
    text("selfSpecs", specs(self));
    show("peer", peer);
    show("manage", peer);
    show("link", !peer);
    if (peer) {
      const slots = self.slots + (sharing ? peer.slots : 0);
      text("capacity", words((online ? 2 : 1) + " online", count(slots, "job slot")));
      text("peerName", peer.name);
      text("peerSpecs", online ? specs(peer) : peer.lastSeen ? "Last seen " + time(peer.lastSeen) : "Waiting to reconnect");
      text("peerState", !online ? "Offline" : !sharing ? "Paused" : "Online");
      $("peerState").className = sharing ? "state online" : "state";
      $("pause").setAttribute("aria-checked", !paused);
      text("sharing", paused ? "Paused on this computer." : peer.paused ? "Paused on " + peer.name + "." : "Allow work and backups between computers.");
    } else {
      text("capacity", "Use a pairing code to link two computers you trust.");
      show("offer", !pending && !invite && !requesting);
      show("create", !s.canConnect);
      show("pairForm", s.canConnect);
      show("request", pending || invite || requesting);
      show("approve", pending);
      show("pairingCode", !requesting);
      text("instructions", pending ? "Approve " + pending.name + " only if the codes match."
        : requesting ? (requesting.expiresAt <= Date.now() ? "Reconnecting to check approval on " + requesting.name + "." : "Waiting for approval on " + requesting.name + ".")
        : invite ? "Enter this code on the other computer before " + time(invite.expiresAt) + "." : "");
      text("pairingCode", String(pending?.code ?? invite?.code ?? ""));
    }
    show("work", peer || jobs?.jobs?.length || models?.local?.model || s.apps?.length || s.inference || s.serviceWarnings?.length);
    $("check").dataset.blocked = !sharing;
    $("verify").dataset.blocked = !sharing;
    text("running", jobs ? count(jobs.running, "job") + " running" : "Shared work");
    list("jobs", (jobs?.jobs || []).map(job => [
      words(job.kind === "primes" ? "Connection test" : "File check", job.state === "done" ?
        (job.verified === false ? "Verification failed" : job.verified ? "Verified" : "Done") : job.state, job.completed + " of " + job.total),
      words(...Object.entries(job.byDevice || {}).map(([id,n]) => device(id) + " × " + n),
        job.takeovers && count(job.takeovers, "takeover"), job.replicated && "Replicated"),
    ]));
    const computer = side => side === "local" ? self.name : side === "remote" ? peer?.name : null;
    const sides = ["local", "remote"];
    const names = new Set(sides.map(side => models?.[side]?.model).filter(Boolean));
    names.delete(s.inference?.model);
    list("models", Array.from(names, name => [name, words(...sides.map(side => {
      const model = models[side];
      return model?.model === name && computer(side) + (model.online ? models.selected === side ? " (selected)" : " (online)" : " (offline)");
    }))]));
    const services = (s.apps || []).map(app => [app.id, app.label || app.id, app]);
    if (s.inference) services.unshift(["inference", s.inference.model, s.inference]);
    list("services", services.map(([id, name, service]) => {
      const selected = computer(service.selected);
      const route = paused || peer?.paused ? "Sharing paused" : !service.enabled ? "Disabled"
        : selected ? "Serving on " + selected : "Unavailable";
      const url = service.port ? "http://127.0.0.1:" + service.port + (id === "inference" ? "/v1" : "") : "";
      const writes=service.writer && service.writer!==service.selected && computer(service.writer);
      return [name, words(route, service.readOnly && "Read-only", writes && "Writes on " + writes) + (url ? "\n" + url : ""),
        canCopy(s, service) && "accessKey", "Copy API key", id];
    }));
    text("serviceWarnings", s.serviceWarnings?.join("\n"));

    const recovery = s.takeover;
    const copies = recovery?.copies || [];
    const recoveryStates = { waiting: "Waiting to recover", recovering: "Recovering verified backups…", ready: "Recovered copies", error: "Check automatic recovery" };
    show("backups", peer && (backup || s.projects || s.notes || recovery));
    show("takeover", (!online && copies.length) || recovery?.alerts?.length || recoveryStates[recovery?.state]);
    text("recoveryState", recoveryStates[recovery?.state] || "Recovered copies");
    text("recoveryAlerts", recovery?.alerts?.join("\n"));
    list("copies", copies.map(copy => [copy.label, words("Recovered " + time(copy.recoveredAt),
      copy.fallback && "Earlier verified version"), "openCopy", "Open", copy.id]));
    show("backupInfo", backup);
    show("versions", backup);
    show("sent", backup?.outgoing?.length);
    show("folders", s.projects);
    show("dashboardRow", typeof s.includeDashboard === "boolean");
    $("dashboard").setAttribute("aria-checked", !!s.includeDashboard);
    text("storage", backup ? bytes(backup.usedBytes) + " of " + bytes(backup.quotaBytes) + " used on this computer." : "Choose what to back up.");
    if (backup) {
      text("verified", backup.lastVerifiedAt ? "Last verified " + time(backup.lastVerifiedAt) : "No verified backup yet");
      const states = { running: "Backing up…", error: "Check your backups", pending: "Waiting to send", ready: "Ready", idle: "Waiting for a backup" };
      text("backupState", words(!peer ? "Link another computer to send backups" : paused || peer.paused ? "Sharing paused" :
        !online ? "Waiting for " + peer.name : states[backup.state] || backup.state, backup.pending && backup.pending + " pending"));
      text("alerts", (backup.alerts || []).join("\n"));
      $("backup").dataset.blocked = !sharing || backup.state === "running";
      for (const side of ["incoming", "outgoing"]) {
        list(side, (backup[side] || []).map(copy => [
          words(copy.label, time(copy.createdAt)),
          words(count(copy.files, "file"), bytes(copy.bytes), !copy.healthy ? "Failed verification" : copy.verifiedAt ? "Verified " + time(copy.verifiedAt) : "Awaiting verification"),
          side === "incoming" && copy.healthy && "restore", "Recover", copy.id,
        ]), "No copies on this computer yet.");
      }
    }
    list("projects", [
      ["Linked computers workspace", "Notes sync when connected. Switchyard checks for changes every " +
        (backup?.intervalMs ? Math.round(backup.intervalMs/60000) : 5) + " minutes."],
      ...(s.projects || []).map(project => [
        project.label, project.kind === "repository" ? words("Tracked project files",s.excluded && count(s.excluded, "exclusion")) : "",
        "removeProject", "Remove", project.id,
      ])
    ]);
    show("notebook", s.notes);
    list("notes", (s.notes || []).map(note => [words(time(note.createdAt), note.origin && device(note.origin)), note.text]));
    show("settings", true);
  }

  async function api(route, body) {
    const headers = { "X-Switchyard": "1" };
    const init = { headers, cache: "no-store", redirect: "error" };
    if (body) {
      headers["X-Switchyard-Revision"] = state.revision;
      headers["Content-Type"] = "application/json";
      init.method = "POST";
      init.body = JSON.stringify(body);
    } else init.signal = AbortSignal.timeout(6000);
    const response = await fetch("/api/" + route, init);
    const result = await response.json();
    if (!response.ok || result.error) throw Object.assign(new Error(result.error || "The request failed. Try again."),{status:response.status});
    return result;
  }

  async function refresh() {
    if (reading || busy) return;
    reading = true;
    const start = version;
    try {
      const next = await api("status");
      if (start !== version) return;
      render(next);
      state = next;
      offline = false;
      text("offline");
    } catch (error) {
      if (start !== version) return;
      offline = true;
      text("offline", error.status===401 ? "Reopen Linked computers from the shortcut on this computer." : "Switchyard isn't responding on this computer. Retrying…");
      text("status", state ? "Showing the last known status." : "Waiting for Switchyard…");
    } finally {
      reading = false;
      controls();
    }
  }

  async function send(action, body = {}) {
    if (busy || offline) return;
    busy = true;
    version++;
    clearTimeout(timer);
    controls();
    text("error");
    text("notice", action === "addProject" ? "Choose a folder on this computer." : "Working…");
    try {
      if (action === "accessKey" && (!canCopy(state, serviceFor(state, body.id)) || !navigator.clipboard?.writeText)) {
        throw new Error();
      }
      const response = await api(action, body);
      if (action === "accessKey") {
        if (typeof response.token !== "string" || !response.token) throw new Error();
        await navigator.clipboard.writeText(response.token);
      }
      if (action === "pair") $("code").value = "";
      if (action === "note" && body.text === $("noteText").value.trim()) $("noteText").value = "";
      const done = { backup: "Backup requested.", check: "Connection test started.", verify: "File check started.", note: "Note saved.", accessKey: "API key copied." };
      text("notice", action === "restore" ? "Recovered to " + response.directory : done[action]);
      if (action !== "restore") timer = setTimeout(() => text("notice"), 5000);
    } catch (error) {
      text("notice");
      text("error", action === "accessKey" ? "Couldn’t copy the API key. Check sharing and clipboard access." : error.message);
    } finally {
      busy = false;
      await refresh();
      controls();
    }
  }

  function confirmAction(question, label, action, body) {
    const revision = state.revision;
    text("questionText", question);
    text("confirm", label);
    $("confirm").className = ["restore", "verify", "accessKey"].includes(action) ? "strong" : "danger";
    $("confirm").onclick = () => {
      $("question").close();
      if (state.revision !== revision) return text("error", "The linked computer changed. Check the connection and try again.");
      send(action, body);
    };
    $("question").showModal();
  }
  $("dismiss").onclick = () => $("question").close();
  $("verify").onclick = () => $("files").click();
  $("files").onchange = async () => {
    const chosen = Array.from($("files").files);
    $("files").value = "";
    if (!chosen.length) return;
    const peer = state.revision;
    if (chosen.length > 128 || chosen.reduce((n,f) => n+f.size,0) > 1048576)
      return text("error","Choose up to 128 files totaling at most 1 MB.");
    try {
      const files = [];
      for (const file of chosen) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
        const sha256 = Array.from(digest,b => b.toString(16).padStart(2,"0")).join("");
        let binary = "";
        for (let i=0; i<bytes.length; i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
        files.push({name:file.name, data:btoa(binary), sha256});
      }
      if (!peer || state.revision !== peer || !state.peer) return text("error","The connection changed. Choose your files again.");
      confirmAction("Send " + count(chosen.length,"file") + " to " + state.peer.name + " for verification?", "Check files", "verify", {kind:"verify",files});
    } catch {text("error","Couldn’t read the selected files.");}
  };
  for (const action of ["invite","approve","cancel","check","backup","addProject"]) $(action).onclick = () => send(action);
  $("pairForm").onsubmit = event => {
    event.preventDefault();
    const code = $("code").value.replace(/\s/g, "");
    if (/^\d{8}$/.test(code)) send("pair", { code });
    else text("error", "Enter the eight digits shown on your other computer.");
  };
  $("noteForm").onsubmit = event => {
    event.preventDefault();
    const note = $("noteText").value.trim();
    if (note) send("note", { text: note });
  };
  $("pause").onclick = () => send("pause", { paused: !state.paused });
  $("dashboard").onclick = () => send("dashboard", { includeDashboard: !state.includeDashboard });
  $("unlink").onclick = () => confirmAction("Unlink " + state.peer.name + " and stop sharing work and backups?", "Unlink", "unlink");
  $("settings").addEventListener("click", event => {
    const { action, id } = event.target.dataset;
    if (action === "accessKey") {
      const service = serviceFor(state, id);
      if (canCopy(state, service)) {
        const name = id === "inference" ? service.model : service.label || id;
        confirmAction("Copy the API key for " + name + " to your clipboard? Only paste it into a trusted app.", "Copy API key", action, { id });
      }
    } else if (action === "openCopy") {
      if (state.takeover.copies.some(row => row.id === id)) send(action, { id });
    } else if (action === "restore") {
      const copy = state.backup.incoming.find(row => row.id === id && row.healthy);
      if (copy) confirmAction("Recover " + copy.label + " from " + time(copy.createdAt) + " to a new folder on this computer?", "Recover", action, { id });
    } else if (action === "removeProject") {
      const project = state.projects.find(row => row.id === id);
      if (project) confirmAction("Stop backing up " + project.label + "?", "Remove", action, { id });
    }
  });
  refresh();
  setInterval(refresh, 2000);
}
