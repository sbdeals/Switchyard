const byId = id => document.getElementById(id);
const sources = { bank: "Bank statement", invoices: "Invoices", payouts: "Payouts and orders" };
const pageSize = 25;
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = cents => dollars.format(cents / 100);
const label = key => key[0].toUpperCase() + key.slice(1).replaceAll("-", " ");
const upload = byId("upload");
const detail = byId("detail");
const replace = byId("replace");
let state;
let page = 0;

// Ledger text, model suggestions, notes and server errors are always plain text.
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function api(path, data, signal) {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch("/api/" + path, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    mode: "same-origin", referrerPolicy: "same-origin", redirect: "error",
    ...(data && {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...data, revision: state.revision }),
    }),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || "Could not complete this request.");
    error.status = response.status;
    throw error;
  }
  return result;
}

function showError(target, error) {
  target.textContent = error.message;
  if (!state || error.status === 409) {
    const refresh = element("button", "Reload latest records");
    refresh.type = "button";
    refresh.onclick = () => location.reload();
    target.append(refresh);
  }
}

function setState(next) {
  state = next;
  const { counts, items } = state;
  const linked = items.reduce((count, item) =>
    count + (item.invoices.length || item.payouts.length ? item.bank.length : 0), 0);
  const pending = items.filter(item => item.status === "pending");
  const reviewed = items.length - pending.length;
  const progress = byId("metrics").querySelector("progress");
  byId("metrics").hidden = !items.length;
  byId("bank").textContent = counts.bank;
  byId("ledger").textContent = `${counts.invoices} invoices · ${counts.payouts} payouts`;
  byId("rate").textContent = counts.bank ? Math.round(100 * linked / counts.bank) + "%" : "—";
  byId("linked").textContent = `${linked} of ${counts.bank} bank transactions`;
  byId("pending").textContent = pending.length;
  byId("risk").textContent = pending.filter(item => item.severity === "high").length + " high risk";
  byId("reviewed").textContent = `${reviewed} / ${items.length}`;
  progress.max = items.length || 1;
  progress.value = reviewed;
  renderQueue();
}

function matchesSearch(item, query) {
  return !query || Object.keys(sources).some(source =>
    item[source].some(entry => [entry.id, entry.vendor, entry.ref, entry.description]
      .some(text => text?.toLowerCase().includes(query))));
}

function badges(item) {
  return [
    element("span", label(item.kind), "badge " + item.kind),
    element("span", `${label(item.severity)} · ${item.score}/100`, item.severity),
    element("span", label(item.status), "badge " + item.status),
  ];
}

function row(item) {
  const tr = element("tr");
  const entry = item.bank[0] || item.invoices[0] || item.payouts[0];
  const button = element("button", undefined, "entry");
  button.id = "entry-" + item.id;
  button.setAttribute("aria-haspopup", "dialog");
  button.append(element("span", entry.vendor || entry.description || entry.id),
    element("small", `${entry.id} · ${entry.date}`));
  tr.onclick = () => {
    button.focus({ preventScroll: true });
    openEntry(item);
  };
  const [kind, risk, status] = badges(item);
  kind.id = "kind-" + item.id;
  status.id = "status-" + item.id;
  button.setAttribute("aria-describedby", kind.id + " " + status.id);
  for (const child of [button, kind, risk]) tr.insertCell().append(child);
  for (const cents of [item.bankCents, item.expectedCents, item.differenceCents]) {
    tr.append(element("td", money(cents), "money"));
  }
  if (item.differenceCents) tr.lastChild.classList.add("difference");
  tr.insertCell().append(status);
  return tr;
}

function renderQueue() {
  if (!state) return;
  const query = byId("search").value.trim().toLowerCase();
  const items = state.items.filter(item => ["kind", "severity", "status"].every(key =>
    !byId(key).value || item[key] === byId(key).value) && matchesSearch(item, query));
  const total = items.length;
  page = Math.min(page, Math.max(0, Math.ceil(total / pageSize) - 1));
  const first = page * pageSize;
  const end = Math.min(first + pageSize, total);
  byId("rows").replaceChildren(...items.slice(first, end).map(row));
  byId("empty").hidden = total > 0;
  byId("empty-title").textContent = state.items.length ? "No entries match" : "No records yet";
  byId("empty-message").textContent = state.items.length
    ? "Try a broader search or clear the filters."
    : "Load the sample month or import your own records to start reviewing.";
  byId("reset").hidden = !state.items.length;
  byId("results").textContent = total ? `${first + 1}–${end} of ${total} entries` : "0 entries";
  byId("paging").hidden = total <= pageSize;
  byId("previous").disabled = !page;
  byId("next").disabled = end === total;
}

function clearFilters() {
  page = 0;
  for (const input of document.querySelectorAll(".filters input, .filters select")) input.value = "";
}

document.querySelector(".filters").oninput = () => { page = 0; renderQueue(); };
byId("reset").onclick = () => { clearFilters(); renderQueue(); byId("search").focus(); };
for (const [id, delta] of [["previous", -1], ["next", 1]]) {
  byId(id).onclick = () => {
    page += delta;
    renderQueue();
    byId("rows").querySelector("button")?.focus();
  };
}

for (const dialog of document.querySelectorAll("dialog")) {
  dialog.oncancel = event => {
    if (dialog.hasAttribute("aria-busy")) event.preventDefault();
  };
  for (const button of dialog.querySelectorAll("[data-close]")) button.onclick = () => dialog.close();
}

function openDialog(dialog) {
  dialog.querySelector(".error").replaceChildren();
  dialog.showModal();
  dialog.scrollTop = 0;
}

async function save(dialog, request, message, entryId) {
  if (dialog.hasAttribute("aria-busy")) return;
  const error = dialog.querySelector(".error");
  error.replaceChildren();
  const controls = dialog.querySelectorAll("input, textarea, button");
  dialog.setAttribute("aria-busy", "true");
  for (const control of controls) control.disabled = true;
  try {
    const next = await request();
    const position = entryId && byId("entry-" + entryId).closest("tr").sectionRowIndex;
    dialog.close();
    if (!entryId) clearFilters();
    setState(next);
    byId("notice").textContent = message;
    if (entryId) {
      // A status filter can remove this row. Keep keyboard users in place.
      const rows = byId("rows").rows;
      const nearest = rows[Math.min(position, rows.length - 1)];
      (byId("entry-" + entryId) || nearest?.querySelector("button") || byId("queue")).focus();
    }
  } catch (err) {
    showError(error, err);
    error.tabIndex = -1;
    error.focus({ preventScroll: true });
    error.scrollIntoView({ block: "nearest" });
  } finally {
    dialog.removeAttribute("aria-busy");
    for (const control of controls) control.disabled = false;
  }
}

function record(source, entry) {
  const div = element("div", undefined, "record");
  const head = element("div", undefined, "bar");
  head.append(element("strong", sources[source] + " · " + entry.id), element("strong", money(entry.amountCents)));
  div.append(head, element("small", [entry.date, entry.vendor].filter(Boolean).join(" · ")));
  if (entry.description) div.append(element("p", entry.description));
  if (entry.ref) div.append(element("small", "Reference " + entry.ref));
  if (entry.feeCents) div.append(element("small", "Fee " + money(entry.feeCents)));
  return div;
}

async function explain(path, signal) {
  const target = byId("explanation");
  const journal = byId("journal");
  target.textContent = "Preparing explanation…";
  journal.replaceChildren();
  try {
    const result = await api(path + "/explain", {}, signal);
    if (signal.aborted) return;
    target.replaceChildren(element("small", result.source === "ai" ? "With AI suggestion" : "Offline analysis"),
      element("p", result.explanation));
    journal.append(element("h3", "Suggested journal"), element("small", "Verify before posting."));
    for (const line of result.journal) {
      const div = element("div", undefined, "bar");
      div.append(element("span", line.side + " · " + line.account), element("strong", money(line.amountCents)));
      journal.append(div);
    }
  } catch (error) {
    if (!signal.aborted) showError(target, error);
  }
}

// The native close event is queued and can run after another item opens.
// Cancel the previous request synchronously before replacing the evidence.
let explanationRequest;
detail.onclose = () => {
  if (detail.open) return;
  explanationRequest?.abort();
  byId("review-form").reset();
};

function openEntry(item) {
  const path = "items/" + encodeURIComponent(item.id);
  explanationRequest?.abort();
  explanationRequest = new AbortController();
  const flags = element("div", undefined, "actions");
  flags.append(...badges(item));
  const totals = element("div", undefined, "totals");
  for (const [name, cents] of [["Bank", item.bankCents], ["Expected", item.expectedCents], ["Difference", item.differenceCents]]) {
    const div = element("div");
    div.append(element("small", name), element("strong", money(cents)));
    totals.append(div);
  }
  byId("summary").replaceChildren(flags, totals, element("p", item.reason));
  if (item.duplicateOf) byId("summary").append(element("strong", "Possible duplicate of " + item.duplicateOf));
  byId("records").replaceChildren(...Object.keys(sources).flatMap(source =>
    item[source].map(entry => record(source, entry))));
  const events = state.history.filter(event => event.batch === state.batch && event.id === item.id);
  const history = byId("history");
  history.textContent = events.length ? "" : "No decisions yet.";
  for (const event of events) {
    const div = element("div");
    div.append(element("strong", label(event.action) + " · " + new Date(event.at).toLocaleString()));
    if (event.note) div.append(element("p", event.note));
    history.append(div);
  }
  const form = byId("review-form");
  form.reset();
  for (const button of form.querySelectorAll("button[name=action]")) {
    button.hidden = (button.value === "reopen") === (item.status === "pending");
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (!event.submitter || event.submitter.hidden) return;
    const data = { action: event.submitter.value, note: byId("note").value };
    save(detail, () => api(path + "/action", data), "Decision recorded in the audit report.", item.id);
  };
  openDialog(detail);
  explain(path, explanationRequest.signal);
}

function sourceInput(key, name) {
  const field = element("fieldset", undefined, "source");
  const file = element("input");
  file.type = "file";
  file.accept = ".csv,.json";
  file.id = "file-" + key;
  file.setAttribute("aria-label", name + " file");
  const text = element("textarea");
  text.rows = 2;
  text.id = "text-" + key;
  text.placeholder = "Or paste CSV or JSON here";
  text.setAttribute("aria-label", name + " text");
  field.ondragover = event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    field.classList.add("drag");
  };
  field.ondragleave = () => field.classList.remove("drag");
  field.ondrop = event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    field.classList.remove("drag");
    const error = upload.querySelector(".error");
    error.textContent = "";
    if (event.dataTransfer.files.length !== 1) {
      error.textContent = "Drop one file per source.";
      return;
    }
    file.files = event.dataTransfer.files;
    file.focus();
  };
  field.append(element("legend", name), file, text);
  byId("sources").append(field);
}

async function readImport() {
  const options = {
    dateWindowDays: byId("window").valueAsNumber, toleranceCents: byId("tolerance").valueAsNumber,
  };
  const data = { options };
  const keep = byId("keep").checked;
  let supplied = false;
  for (const [key, name] of Object.entries(sources)) {
    const file = byId("file-" + key).files[0];
    let text = byId("text-" + key).value;
    if (file) {
      if (text.trim()) throw new Error(`Use either a file or pasted text for ${name}.`);
      if (file.size > 2 * 1024 * 1024) throw new Error(`${name} exceeds 2 MiB.`);
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      } catch {
        throw new Error(`Could not read ${name}. Choose a UTF-8 file.`);
      }
      if (!text.trim()) throw new Error(`${name} file is empty.`);
    }
    if (text.trim()) {
      data[key] = text;
      supplied = true;
    } else if (!keep) data[key] = "[]";
  }
  const changed = Object.keys(options).some(key => options[key] !== state.options[key]);
  if (!supplied && !(keep && state.items.length && changed)) {
    throw new Error("Choose or paste at least one source.");
  }
  return data;
}

for (const [key, name] of Object.entries(sources)) sourceInput(key, name);
upload.onclose = () => { if (!upload.open) byId("import-form").reset(); };
byId("import").onclick = () => {
  byId("import-form").reset();
  byId("window").value = state.options.dateWindowDays;
  byId("tolerance").value = state.options.toleranceCents;
  byId("keep-label").hidden = !state.items.length;
  byId("keep").checked = Boolean(state.items.length);
  openDialog(upload);
};
byId("import-form").onsubmit = event => {
  event.preventDefault();
  save(upload, async () => api("import", await readImport()), "Import complete. Review the new batch.");
};
byId("sample").onclick = () => openDialog(replace);
byId("confirm-sample").onclick = () => save(replace, () => api("sample", {}), "Sample month loaded.");

try {
  setState(await api("state"));
  byId("import").disabled = byId("sample").disabled = false;
} catch (error) {
  showError(byId("error"), error);
} finally {
  byId("notice").textContent = "";
}
