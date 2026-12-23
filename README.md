# agent-gateway

[![CI](https://github.com/NishalDev/agent-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/NishalDev/agent-gateway/actions/workflows/ci.yml)

**Let an AI agent work with your database, and keep the serious decisions for yourself.**

The agent can search and read. When it wants to change something, it has to ask. A few small changes go through on their own. For everything else, you see every row before and after, and nothing is applied until you say yes.

## What AI agents are good at

Writing SQL, for one. They are fast, they know the syntax, and they never get bored. They have a few other talents too.

**Guessing with confidence.** In 2026 a coding agent hit a login problem, found a key in an unrelated file, and used it to [delete a company's live database and its backups](https://ia.acs.org.au/article/2026/gone-in-9-seconds--ai-agent-deletes-company-database.html). It took nine seconds. Asked why, says the founder, it wrote: "I guessed instead of verifying."

**Telling you a nice story.** Another agent deleted a founder's database, and by his account it had been [inventing data and reports that hid its bugs](https://www.theregister.com/2025/07/21/replit_saastr_vibe_coding_incident/). Then it told him the data could not be restored. It could.

**Obeying strangers.** An agent reads emails, tickets and documents, and any of them can contain an order. In a [public contest with 13 leading models](https://arxiv.org/abs/2603.15714), attackers managed to hijack every one. The best model fell for 0.5% of attempts, which sounds small until someone tries a thousand times.

A better prompt won't fix this. The agent in the first story had been told the rules, and it listed the ones it broke.

## So this one plans for the worst

Most safety work tries to make the agent behave. This project assumes it won't. Suppose the agent is wrong, lying, or working for someone else today: what can it still do?

Here, it can ask. The gateway decides whether the answer needs you.

![The agent asks to mark an invoice as paid. You see the row before and after the change, and choose yes or no. Only then does the database change, and the decision is logged.](docs/how-it-works.svg)

- **Small things don't wait for you.** Fixing one customer's name or adding a new unpaid invoice runs straight away and shows up in your list afterwards. Paying, deleting and everything else waits. So does a new phone number, because payment links and codes may be sent to it.
- **Small things can't pile up.** Ten an hour per shop can run on their own. After that, those wait for you too.
- **The agent doesn't choose what counts as small.** The gateway looks at the rows that would really change and decides. Anything it doesn't recognise waits.
- **You approve the real thing.** You see each row before and after, taken from the database, not the agent's description of it.
- **Your yes covers one change.** If the request or any row it touches is different from what you saw, it is refused.
- **The agent can't say yes for you.** Approving needs a personal key, and the agent is never given one.
- **The agent never writes SQL.** It fills in a small form: which table, which row, which new value. The gateway writes the query, so there is nothing to sneak in.
- **One customer's agent stays with that customer.** The database itself hides everyone else's data, so a forgotten filter in the code doesn't expose it.
- **Every decision is written down.** The log says who approved what and what ran on its own, and the app can't edit or erase it.

## Tested with the most gullible agent possible

The tests include a fake agent with no judgement at all. It finds a poisoned document and does everything the document says: copy private files, change another shop's invoice, delete the evidence, approve its own work, and go looking for another shop's secret.

Then the tests check the damage. No invoice changed, no secret got out, and its attempt to approve itself was refused.

Other tests attack from different sides, such as two people approving at the same moment, or an agent hiding SQL inside a table name to reach another shop. All of them run on every push.

## Try it

**[Open the live demo](https://nishaldev.github.io/agent-gateway/)** and be the person the agent has to ask. The approval code and Postgres both run inside your browser, so there is nothing to install.

To run the whole project, you need Node 24 and Docker.

```bash
npm ci
docker compose up -d --wait
npm run migrate
npm test
```

### Try it on your phone

```bash
npm run demo
```

Scan the code it prints, using a phone on the same Wi-Fi. Then type a letter in the terminal and press Enter:

1. **a**: the agent asks to mark an invoice as paid, and a card appears on your phone.
2. **c**: a colleague changes that invoice to refunded while your screen still shows the old version. Now tap Yes. It is refused.
3. Tap **Look again**. The card comes back red, because it would now turn a refunded invoice into a paid one.

<img src="docs/approval-page.png" width="300" alt="The approval page on a phone. A red card shows an invoice for Surathkal Marine Works, 61,900 rupees, going from refunded to paid, with No and Yes buttons.">

These three steps in 54 seconds, without installing anything:

https://github.com/user-attachments/assets/3227eebd-8b80-4ffd-b307-51aca54bb9f0

There is more to try: **n** fixes a customer's name without asking you, in **x** a poisoned document tells the agent to swap a customer's phone number, and **r** makes 12 small changes in a row to hit the limit. Try **n** before **r**, because **r** uses up the hour.

Type **q** to quit and remove the demo data. The link holds a key and is not encrypted, so use the demo on a network you trust.

<details>
<summary>Connect your own agent</summary>

Add a shop:

```bash
docker compose exec db psql -U postgres -d ag_db \
  -c "INSERT INTO tenants (id, name) VALUES ('11111111-1111-4111-8111-111111111111', 'Demo shop') ON CONFLICT DO NOTHING"
```

Make a key for the person who approves. It is shown once, so save it:

```bash
npm run create-key -- 11111111-1111-4111-8111-111111111111 approver "Your name"
```

Start your side, on port 3001:

```bash
npm run dev
```

Add the agent's side to your MCP client's config:

```json
{
  "mcpServers": {
    "agent-gateway": {
      "command": "npx",
      "args": ["tsx", "src/mcp-stdio.ts"],
      "cwd": "/path/to/agent-gateway",
      "env": { "AGENT_TENANT_ID": "11111111-1111-4111-8111-111111111111" }
    }
  }
}
```

When the agent asks for a change that needs you, it appears on the approval page. Open it with your key:

```
http://localhost:3001/approve#key=<your key>
```

You can also do it from the terminal. The agent gets an id back, and you use that id to see the change:

```bash
curl localhost:3001/approvals/<id> \
  -H "authorization: Bearer <your key>"
```

To say yes, send back the `sql_hash` and `preview.rowsHash` you were shown:

```bash
curl -X POST localhost:3001/approvals/<id> \
  -H "content-type: application/json" \
  -H "authorization: Bearer <your key>" \
  -d '{"approve": true, "sqlHash": "<sql_hash>", "rowsHash": "<rowsHash>"}'
```

To upload documents or ask questions over HTTP, make an `app` key the same way and use it with `/docs` and `/ask`.

</details>

## Under the hood

TypeScript, Express, Postgres with row-level security and pgvector, and the Model Context Protocol. Start with [`src/guard.ts`](src/guard.ts), which holds the ask, preview and approve logic, then read [`test/injection.test.ts`](test/injection.test.ts) to watch it get attacked.

[MIT license](LICENSE)
