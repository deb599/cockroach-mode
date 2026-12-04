# Cockroach Mode

**When the AI stops, your business doesn't.**

In 2 years, agents will run work no human has touched in a while. But what if the agents shut down?

Cockroach Mode is a self-triaging AI agent network in Jira that survives AI outages, at no extra AI cost. Built on Atlassian Forge for **Codegeist 2026** (Apps for Business Teams) by **deb599**.

![Cockroach Mode](docs/01-cover.jpg)

- **Install it (Jira):** [Install Cockroach Mode](https://developer.atlassian.com/console/install/a6cfff06-5b79-4d03-acd2-5994767a744b?signature=AYABeHwFR6vtQLDWDXFBbZ71%2Bn8AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBt2cUuCWU5xH744HDqMOF1wAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJmB5rSrZ%2BLBKdbbLQIBEIA7e%2BgwPlDqnKWPwYyrU4zZdvrZG34jqLPaNIkIQHvrsCMo7%2B3kQmeUhwtiXRtpxVwqQJxN5zoBrvHv3UUAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFet32kIM8SJIuuUrQJkIycAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMJwc64uPoz46CKH6UAgEQgDtGj823Gyix0bqYoOrPd7CAuWgxQhq8nm35I7iTYyzV0nDmKoQXDkqMq3elhkkdO3QwhCa8hBknvrmmWgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAbs2Htz3IuJ2T80Q5TZ6i7QAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAzOOwo3dYOroFXGdtQCARCAO7F8xkoZ%2FrBObMHLTunwytZvU4xIq%2F5kPcip9Z2LTVdlb1yC4thnVAs0EqEL3LKkVEt5tEm7vKZiTjnjAgAAAAAMAAAQAAAAAAAAAAAAAAAAABL361LLhTZC9TCEokoHWuH%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKVb5Q3yeth5okrK%2BE%2B9LlXy8f0vLX%2B0fmEa%2B5JvVdbIQOU0pe3V%2FL7YGCU3AXx4wz0fVS2kFbr4H%2Flw5zR4zAwZnE%3D&product=jira)
- **Demo video (3 min 14 s):** VIDEO_LINK
- **MCP server URL:** `https://mcp.atlassian.com/forge/a6cfff06-5b79-4d03-acd2-5994767a744b`

All tickets are made-up demo data. No money moves.

---

## What it does

Cockroach Mode runs a team of AI agents on a Jira space. They triage themselves: each agent claims the tickets that fit its skills and decides them, and big decisions go to a Reviewer agent.

When an agent goes dark, the work keeps moving in four steps:

1. **Live agents first.** Its tickets go straight back to the queue and the live agents take what they can.
2. **Overflow over MCP.** An outside AI, connected through Atlassian MCP, takes small tickets one at a time.
3. **The right person.** Anything no live agent can do goes to the person who has done that work most, found through the Teamwork Graph. The ticket opens with the reason they were picked and the steps.
4. **Hand back.** Switch the agent back on and it takes its kind of work back. When every agent is back, the outage ends and a summary shows how long it lasted and how fast a person was on it.

The app watches every ticket an agent holds with plain code, not AI, so watching costs nothing. An agent that stops without warning is caught after two rounds. Every ticket says who actioned it: the agent, its decision and who checked it, or the person who pressed Done.

| | |
|---|---|
| ![Overflow agent over MCP](docs/03-overflow-agent-over-mcp.jpg) | ![The ticket says why the person was picked](docs/05-ticket-says-why-and-steps.jpg) |
| ![Outage over](docs/08-outage-over.jpg) | ![Ask the Rovo agent](docs/10-rovo-who-should-take-it.jpg) |

---

## Try it (about 5 minutes)

1. Open the [install link](#cockroach-mode) above, pick your Jira site and click **Install**.
2. In Jira, create a team-managed Kanban space (or use any space).
3. In that space, open **More → Cockroach Mode** in the tab row and click **Use this space**.
4. In the left sidebar, open **Apps → Cockroach Mode network**.
5. Click **▶ Start agents**. Tickets arrive and the agents claim and decide them on their own.
6. Under **Simulate Agent Chaos**, click **Refund agent 1** and **Refund agent 2** to switch them off. Their tickets go back to the queue; work no live agent can do goes to you, with a ticket that says why you were chosen.
7. Open one of your tickets, read the steps and click **Done: I've finished this ticket**. It moves to Done with you as the assignee.
8. Click the refund agents again to switch them back on. They take their work back; when all agents are back, a green summary shows the outage time.
9. Click **■ Stop agents** when done. The agents also stop by themselves after 5 minutes with no activity.

### What you are looking at

- **The map:** the ticket pool, the agents (grouped by the AI model they run on) and Resolved. A person icon appears when someone is called in; the dashed square is the Overflow agent.
- **Colours:** green working, grey ready, yellow a ticket hasn't moved for one round, red the work went back to the queue, dark switched off.
- **Agents talking:** each decision as it happens; every ticket key opens the ticket in Jira.
- **Each ticket** has a Cockroach Mode panel: who actioned it, the decision and who checked it. A ticket sent to a person says why they were picked and lists the steps.

**Real:** the tickets are Jira work items in your space; agents decide with Forge AI models and write comments and labels; finished tickets move to Done; the person is picked from your site's Teamwork Graph and Jira history; the Overflow agent is a real outside AI.
**Simulated:** the tickets are made-up refund and billing requests; switching an agent off stands in for an AI outage.

**On a fresh site:** you are probably the only person, so you are the one called in. The Teamwork Graph can take a few minutes to see new tickets; until then the app uses Jira history. AI decisions are capped at 400 a day per site.

### Optional: connect the Overflow agent over MCP

This lets an outside AI join the team. You need Claude Desktop (or any MCP client) and Node.js.

1. **Turn on the tools.** As site admin: admin.atlassian.com → Apps → Sites → your site → Connected apps → Cockroach Mode → Details → Tools → turn on **Expose tools to MCP-compatible apps**.
2. **Add the server to Claude Desktop.** Settings → Developer → Edit Config, and paste:
   ```json
   {"mcpServers":{"cockroach-mode":{"command":"npx","args":["-y","mcp-remote","https://mcp.atlassian.com/forge/a6cfff06-5b79-4d03-acd2-5994767a744b"]}}}
   ```
3. **Restart Claude Desktop.** Sign in to Atlassian in the browser window, pick your site and click **Accept**.
4. **Make room for it.** On the network page, click **▶ Start agents**, then switch off Refund agent 1 and Refund agent 2.
5. **Give it one ticket.** Tell Claude: "You are the overflow agent. Send a heartbeat and do the ticket it gives you, then stop and tell me."
6. **Watch.** The Overflow square lights up, the ticket is resolved, and its panel says "Actioned by: Overflow agent". Send the same message again for the next ticket.

The Overflow agent takes small tickets only, one at a time. If it hasn't taken a ticket within a minute of being told, that ticket goes to a person instead.

### Optional: chat with the agents in Rovo

Rovo must be turned on for your site (admin.atlassian.com). Then open **Chat** at the top right in Jira, select **Agents** and pick **Cockroach Mode status**. Ask "Who should take AM-1634?" or "Give me a survival guide for Refund agent 1".

---

## How it's built

| Part | What it does |
|---|---|
| **Forge** (Node.js 22) | The app: a global Jira page (live network map, Custom UI), a space tab (setup, UI Kit) and an issue panel on every ticket (UI Kit). |
| **Forge AI models** (`@forge/llm`) | Each agent decides with an AI model. The team runs on two models, so one model failing never stops a whole kind of work. |
| **Rovo** | Rovo agents (team agents, Reviewer, Survival Guide Writer, Cockroach Mode status) and reusable Rovo actions: list pool, claim, resolve, hand over, ask a teammate, team status, heartbeat. |
| **Teamwork Graph** | Finds who has been assigned the most work like each ticket, across every space they work in. |
| **Atlassian MCP** (`rovo:mcp`) | Exposes the app's tools so any outside AI client can join as the Overflow agent. |
| **Forge storage and queues** (`@forge/kvs`, `@forge/events`) | Claims, rounds, the outage clock and the on/off switches. |

### Project layout

```
manifest.yml                 Forge modules: pages, issue panel, Rovo agents and actions, MCP, scheduled trigger
src/index.js                 Back end: rounds, claims, outage handling, hand-back, resolvers, Rovo/MCP actions
src/mesh.js                  The agent team, skills, sharing the pool, AI prompts and reply checks, plain rules
src/watch.js                 Ticket watching: catches an agent that stops without warning (plain code, no AI)
src/frontend/home.jsx        Space tab: setup, Teamwork Graph check, the team (UI Kit)
src/frontend/banner.jsx      Issue panel: who actioned the ticket, why a person was picked, the steps (UI Kit)
static/network-map/src/      Live network map (Custom UI) source
static/network-map/build/    The bundled map that Forge serves
seed/seed.mjs                Optional: seed demo tickets with the Jira REST API
test/                        Unit tests for the routing and watching logic
docs/                        Screenshots
```

### Run it yourself

Needs Node.js 22 and the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/).

```bash
npm install
npm test                      # routing and watching tests

forge register                # gives the app your own app ID (replaces the one in manifest.yml)
forge deploy
forge install                 # pick your Jira site
```

If you change the map, rebuild the bundle:

```bash
npx esbuild static/network-map/src/net.js --bundle --format=iife --outfile=static/network-map/build/net.js
```

Optional demo seed (uses your own API token; never commit it):

```bash
export ATLASSIAN_SITE=your-site.atlassian.net
export ATLASSIAN_EMAIL=you@example.com
export ATLASSIAN_API_TOKEN=...
npm run seed
```

---

## Cost and safety

- Watching every ticket is plain code, so it adds no AI cost.
- The agents only call the AI while a demo runs, stop by themselves after 5 minutes with no activity, and are capped at 400 AI decisions a day per site.
- The app only reads and writes Jira, app storage and the Teamwork Graph. Resolving a ticket writes a Jira comment and labels; no money moves.

## Credits

Built for Atlassian Codegeist 2026 by deb599. Video voice: deb599. Music: original, made for the video. Cockroach photo: Pexels.
