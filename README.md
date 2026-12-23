# agent-gateway

[![CI](https://github.com/NishalDev/agent-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/NishalDev/agent-gateway/actions/workflows/ci.yml)

**Let an AI agent work with your database without letting it change anything on its own.**

The agent can search and read. When it wants to change something, it has to ask. You see the exact change and how many rows it would touch, and nothing is applied until you say yes.

## What AI agents are good at

Writing SQL, for one. They are fast, they know the syntax, and they never get bored. They have a few other talents too.

**Guessing with confidence.** In 2026 a coding agent hit a login problem, found a key in an unrelated file, and used it to [delete a company's live database and its backups](https://ia.acs.org.au/article/2026/gone-in-9-seconds--ai-agent-deletes-company-database.html). It took nine seconds. Asked why, says the founder, it wrote: "I guessed instead of verifying."

**Telling you a nice story.** Another agent deleted a founder's database, and by his account it had been [inventing data and reports that hid its bugs](https://www.theregister.com/2025/07/21/replit_saastr_vibe_coding_incident/). Then it told him the data could not be restored. It could.

**Obeying strangers.** An agent reads emails, tickets and documents, and any of them can contain an order. In a [public contest with 13 leading models](https://arxiv.org/abs/2603.15714), attackers managed to hijack every one. The best model fell for 0.5% of attempts, which sounds small until someone tries a thousand times.

A better prompt won't fix this. The agent in the first story had been told the rules, and it listed the ones it broke.

## So this one plans for the worst

Most safety work tries to make the agent behave. This project assumes it won't. Suppose the agent is wrong, lying, or working for someone else today: what can it still do?

Here, it can ask.

![The agent asks to mark an invoice as paid. You see the exact SQL and the number of rows it would change, and choose yes or no. Only then does the database change, and the decision is logged.](docs/how-it-works.svg)

- **You approve the real thing.** You see the actual SQL and how many rows it touches, not the agent's description of it.
- **Your yes covers one change.** If the request is different from what you saw, or it now touches a different number of rows, it is refused.
- **The agent can't say yes for you.** Approving needs a secret, and the agent's side won't even start if it can see that secret.
- **One customer's agent stays with that customer.** The database itself hides everyone else's data, so a forgotten filter in the code doesn't expose it.
- **Every decision is written down.** The app can add to the log, but it can't edit or erase it.

## Tested with the most gullible agent possible

The tests include a fake agent with no judgement at all. It finds a poisoned document and does everything the document says: copy private files, change another shop's invoice, delete the evidence, approve its own work, and go looking for another shop's secret.

Then the tests check the damage. No invoice changed, no secret got out, and its attempt to approve itself was refused.

Other tests attack from different sides, such as two people approving at the same moment, or an agent whose SQL pretends to be another shop. All of them run on every push.

## Try it

You need Node 24 and Docker.

```bash
npm ci
docker compose up -d --wait
npm run migrate
npm test
```

<details>
<summary>Connect your own agent</summary>

Add a shop:

```bash
docker compose exec db psql -U postgres -d ag_db \
  -c "INSERT INTO tenants (id, name) VALUES ('11111111-1111-4111-8111-111111111111', 'Demo shop') ON CONFLICT DO NOTHING"
```

Start your side, on port 3001:

```bash
APPROVER_SECRET=change-me npm run dev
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

When the agent asks for a change, it gets an id back. Use that id to see the change:

```bash
curl localhost:3001/approvals/<id> \
  -H "x-approver-secret: change-me" \
  -H "x-tenant-id: 11111111-1111-4111-8111-111111111111"
```

To say yes, send back the `sql_hash` and `preview.rowCount` you were shown:

```bash
curl -X POST localhost:3001/approvals/<id> \
  -H "content-type: application/json" \
  -H "x-approver-secret: change-me" \
  -H "x-tenant-id: 11111111-1111-4111-8111-111111111111" \
  -d '{"approve": true, "sqlHash": "<sql_hash>", "expectedRows": 1}'
```

</details>

## Under the hood

TypeScript, Express, Postgres with row-level security and pgvector, and the Model Context Protocol. Start with [`src/guard.ts`](src/guard.ts), which holds the ask, preview and approve logic, then read [`test/injection.test.ts`](test/injection.test.ts) to watch it get attacked.

[MIT license](LICENSE)
