const linkKey = new URLSearchParams(location.hash.slice(1)).get("key");
if (linkKey) {
  localStorage.setItem("approverKey", linkKey);
  history.replaceState(null, "", location.pathname);
}
const key = localStorage.getItem("approverKey");
addEventListener("hashchange", () => location.reload());

const cards = new Map();
const statusLine = document.querySelector("#status");
const list = document.querySelector("#cards");

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function api(path, body) {
  return fetch(path, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

const show = (value) => (value === null || value === undefined ? "empty" : String(value));

function title(view) {
  const [, verb, table] = view.sql_text.match(/^(UPDATE|DELETE|INSERT)(?: FROM| INTO)? (\w+)/);
  const word = { UPDATE: "Change", DELETE: "Delete", INSERT: "Add" }[verb];
  const count = view.preview.rowCount;
  return `${word} ${count} ${count === 1 ? table.replace(/s$/, "") : table}`;
}

let shownAuto = "";
function showAuto(auto, total, customers) {
  const latest = `${total} ${auto[0]?.id}`;
  if (latest === shownAuto) return;
  shownAuto = latest;
  document.querySelector("#auto").hidden = !auto.length;
  const count = total > auto.length ? `latest ${auto.length} of ${total}` : total;
  document.querySelector("#auto-title").textContent = `Done without asking you (${count})`;
  document.querySelector("#auto-cards").replaceChildren(
    ...auto.map(({ table, rows }) => {
      const card = el("article");
      const word = rows[0].before ? "Changed" : "Added";
      card.append(el("h3", `${word} 1 ${table.replace(/s$/, "")}`), ...rows.map((row) => rowDetails(row, customers, true)));
      return card;
    }),
  );
}

const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });

const FIELDS = {
  status: { label: "Status" },
  customer_id: { label: "Customer", format: (id, customers) => customers[id] ?? show(id) },
  amount_paise: { label: "Amount", format: (paise) => rupees.format(paise / 100) },
  name: { label: "Name" },
  phone: { label: "Phone" },
};

function field(label, name, { before, after }, format = show) {
  const dd = el("dd");
  if (before && after && before[name] !== after[name]) {
    dd.className = "changed";
    dd.append(el("del", format(before[name])), " → ", el("ins", format(after[name])));
  } else {
    dd.textContent = format((after ?? before)[name]);
  }
  return [el("dt", label), dd];
}

function rowDetails(row, customers, onlyChanges = false) {
  const names = Object.keys({ ...row.before, ...row.after });
  const main = el("dl", undefined, "main");
  for (const [name, { label, format = show }] of Object.entries(FIELDS)) {
    const same = name !== "name" && row.before && row.after && row.before[name] === row.after[name];
    if (names.includes(name) && !(onlyChanges && same)) main.append(...field(label, name, row, (value) => format(value, customers)));
  }
  const raw = el("dl");
  for (const name of names) raw.append(...field(name, name, row));
  const more = el("details");
  more.append(el("summary", "Full record"), raw);
  const section = el("section");
  section.append(main, more);
  return section;
}

const isRisky = ({ before, after }) =>
  !after || (before?.status === "refunded" && after.status !== "refunded");

function finish(card, message, { bad = false, action, onAction } = {}) {
  if (!onAction) card.dataset.done = "yes";
  const result = el("p", message, bad ? "result bad" : "result");
  result.setAttribute("role", "alert");
  const button = el("button", action ?? "Clear");
  button.onclick = onAction ?? (() => card.remove());
  const buttons = el("div", undefined, "buttons");
  buttons.append(button);
  card.querySelector(".buttons")?.remove();
  card.append(result, buttons);
}

async function answer(card, id, view, approve) {
  for (const button of card.querySelectorAll("button")) button.disabled = true;
  try {
    const res = await api(`/approvals/${id}`, {
      approve,
      sqlHash: view.sql_hash,
      rowsHash: view.preview.rowsHash,
    });
    const body = await res.json();
    if (body.status === "executed") return finish(card, "Done. The change was made.");
    if (body.status === "rejected") return finish(card, "You said no. Nothing changed.");
    if (body.status === "stale") {
      return finish(card, "Refused. The data changed after you looked, so nothing was written.", {
        bad: true,
        action: "Look again",
        onAction: () => fill(card, id),
      });
    }
    if (body.error === "already_decided") return finish(card, "Someone already answered this one.", { bad: true });
    finish(card, "Refused. Nothing was written.", { bad: true });
  } catch {
    finish(card, "No answer from the gateway, so this may or may not have gone through.", {
      bad: true,
      action: "Check again",
      onAction: () => fill(card, id),
    });
  }
}

async function fill(card, id) {
  delete card.dataset.done;
  card.classList.remove("risky");
  card.replaceChildren(el("p", "Loading…"));
  try {
    const res = await api(`/approvals/${id}`);
    if (!res.ok) throw new Error();
    const view = await res.json();
    card.replaceChildren();
    if (!view.preview) return finish(card, `Already answered: ${view.status}.`);
    card.classList.toggle("risky", view.preview.rows.some(isRisky));
    const no = el("button", "No");
    const yes = el("button", "Yes", "yes");
    no.onclick = () => answer(card, id, view, false);
    yes.onclick = () => answer(card, id, view, true);
    const buttons = el("div", undefined, "buttons");
    buttons.append(no, yes);
    card.append(el("h2", title(view)), ...view.preview.rows.map((row) => rowDetails(row, view.customers)), buttons);
  } catch {
    card.replaceChildren();
    finish(card, "This request could not be loaded.", {
      bad: true,
      action: "Try again",
      onAction: () => fill(card, id),
    });
  }
}

async function poll() {
  let wait = 2000;
  try {
    const res = await api("/approvals");
    if (res.status === 401 || res.status === 403) {
      statusLine.textContent = "This key does not work. Open your approval link again.";
      return;
    }
    if (!res.ok) throw new Error();
    const { approver, ids, auto, autoTotal, customers } = await res.json();
    showAuto(auto, autoTotal, customers);
    document.querySelector("#who").textContent = approver;
    for (const id of ids) {
      if (cards.has(id)) continue;
      const card = el("article");
      cards.set(id, card);
      list.append(card);
      fill(card, id);
    }
    const open = [...cards.values()].filter((c) => c.isConnected && !c.dataset.done).length;
    statusLine.textContent = open ? `${open} waiting for you` : "Nothing is waiting for you.";
  } catch {
    statusLine.textContent = "Cannot reach the gateway. Trying again…";
    wait = 5000;
  }
  setTimeout(poll, wait);
}

if (key) poll();
else statusLine.textContent = "Open your approval link to connect this device.";
