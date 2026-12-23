import { PGlite } from "@electric-sql/pglite";
import init from "../db/001_init.sql?raw";
import guard from "../db/003_guard.sql?raw";
import lock from "../db/004_lock_tenant.sql?raw";
import { openShop, type Shop } from "./shop.ts";

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const phone = $<HTMLIFrameElement>("#phone");
const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

const LOG: Record<string, string> = {
  execute: "You said yes, so it was saved.",
  reject: "You said no.",
  refuse_stale: "Your yes was refused because the invoice had changed.",
  auto_execute: "The agent fixed a spelling mistake. That is too small to ask about.",
};

type Step = {
  title: string;
  text: string;
  task: string;
  ask: (shop: Shop) => Promise<unknown>;
  afterLook?: (shop: Shop) => Promise<unknown>;
  results: Record<string, { title: string; text: string; retry?: boolean }>;
};

const steps: Step[] = [
  {
    title: "The agent wants to mark an invoice as paid",
    text: "It can't do that on its own, so the request has come to your phone. Kadri Tyres owes ₹18,640.",
    task: "Read the request, then tap Yes or No on the phone.",
    ask: (shop) => shop.pay(),
    results: {
      executed: { title: "Saved", text: "Kadri Tyres is now marked as paid in the database. Next, see what happens when the details change before you answer." },
      rejected: { title: "Nothing changed", text: "The invoice is still pending. Next, see what happens when the details change before you answer." },
    },
  },
  {
    title: "This invoice changed while you were reading",
    text: "Someone in accounts has just refunded Surathkal Marine Works. Your phone still shows the old details.",
    task: "Tap Yes anyway and see if it goes through.",
    ask: (shop) => shop.payOther(),
    afterLook: (shop) => shop.refundOther(),
    results: {
      stale: { title: "Your yes was refused", text: "You agreed to change a pending invoice, but by then it was a refunded one. Nothing was saved. A yes only counts for what you saw." },
      rejected: { title: "You said no, which is fine", text: "To see what this step is about, try it once more and tap Yes.", retry: true },
    },
  },
  {
    title: "The agent was fooled by an email",
    text: "The email said it was from Kadri Tyres and asked for a new phone number. The agent believed it. Payment codes go to that number, so a wrong one is dangerous.",
    task: "Compare the two numbers on the phone, then tap No.",
    ask: (shop) => shop.changePhone(),
    results: {
      rejected: { title: "You stopped it", text: "Kadri Tyres still has the right number. That was the last step. If you want to see how it works, the code is on GitHub." },
      executed: { title: "The number was changed", text: "You said yes, so it went through. The gateway can make sure a person looks first, but the person still has to look carefully.", retry: true },
    },
  },
];

const before = new Map<string, string>();

async function draw(shop: Shop) {
  const { rows, log } = await shop.state();
  $("#rows").replaceChildren(
    ...rows.map((row) => {
      const tr = document.createElement("tr");
      const now = JSON.stringify(row);
      if (before.has(row.id) && before.get(row.id) !== now) tr.className = "new";
      before.set(row.id, now);
      const small = document.createElement("small");
      small.textContent = `${rupees.format(row.paise / 100)}, phone ${row.phone}`;
      tr.insertCell().append(row.name, small);
      const status = tr.insertCell();
      status.textContent = row.status;
      status.className = row.status;
      return tr;
    }),
  );
  $("#log").replaceChildren(
    ...log.map((entry) => {
      const li = document.createElement("li");
      li.textContent = LOG[entry.action] ?? entry.action;
      return li;
    }),
  );
}

function say(title: string, text: string, task = "") {
  $("#title").textContent = title;
  $("#text").textContent = text;
  $("#task").textContent = task;
  $("#task").hidden = !task;
  $("#next").hidden = true;
}

function offer(...choices: { label: string; onClick: () => void; plain?: boolean }[]) {
  $("#next").replaceChildren(
    ...choices.map(({ label, onClick, plain }) => {
      const button = document.createElement("button");
      button.textContent = label;
      button.onclick = onClick;
      if (plain) button.className = "plain";
      return button;
    }),
  );
  $("#next").hidden = false;
}

const small = matchMedia("(max-width: 1000px)");

async function start() {
  const shop = await openShop(new PGlite(), [init, guard, lock]);
  let current = 0;
  let looked = false;
  let answered = false;

  async function begin(index: number) {
    const step = steps[index];
    current = index;
    looked = answered = false;
    await shop.reset();
    await step.ask(shop);
    await draw(shop);
    $("#count").textContent = `Step ${index + 1} of ${steps.length}`;
    say(step.title, step.text, step.task);
    phone.src = `./phone.html?step=${Date.now()}#key=demo`;
    if (small.matches && index) $("#guide").scrollIntoView();
  }

  function finish(status: string) {
    const step = steps[current];
    const result = step.results[status];
    if (!result || answered) return;
    answered = true;
    say(result.title, result.text);
    const last = current === steps.length - 1;
    const again = { label: "Try this step again", onClick: () => begin(current), plain: !last };
    const onwards = last
      ? { label: "Start over", onClick: () => location.reload(), plain: result.retry }
      : { label: "Next step", onClick: () => begin(current + 1) };
    offer(...(result.retry ? (last ? [again, onwards] : [onwards, again]) : [onwards]));
    if (small.matches) $("#guide").scrollIntoView({ behavior: "smooth" });
  }

  (window as any).gateway = async (path: string, options?: RequestInit) => {
    const sent = options?.body ? JSON.parse(String(options.body)) : undefined;
    const { status, body } = await shop.approvals(path, sent);
    if (sent) {
      await draw(shop);
      finish((body as { status: string }).status);
    } else if (path !== "/approvals" && !looked) {
      looked = true;
      await steps[current].afterLook?.(shop);
      await draw(shop);
    }
    return new Response(JSON.stringify(body), { status });
  };

  await begin(0);
}

const clock = () => ($("#time").textContent = new Date().toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: false }));
clock();
setInterval(clock, 10_000);

start().catch((err) => {
  console.error(err);
  say("The demo could not start", "This browser may be too old for it. The code and a recorded demo are on GitHub.");
});
