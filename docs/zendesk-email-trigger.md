# Zendesk email trigger

An email to the support address creates a ticket in Zendesk. A Zendesk trigger then calls this automation through a webhook. The automation:

1. reads that exact ticket;
2. runs the selected task;
3. only after the task is verified, posts **one** public completion reply and marks the ticket **Solved**.

If the task fails, the ticket is left unsolved and no reply is sent. Retries never rerun a completed task or send a second reply.

- Zendesk account: `excitel-bss`
- Branch: `feature/zendesk-email-trigger` (original); `feature/cli-from-gui` (this CLI copy); `feature/erp-api-zendesk` (GUI copy)

## Current status (2026-12-06)

| Phase | What it covers | Status |
| --- | --- | --- |
| 1. OAuth connection | Sign-in with a local OAuth client; read one ticket (`tickets:read`) | Done; verified on ticket 14170 |
| 2. Reply + Solved | One public reply, required fields, status Solved, no duplicates (`tickets:write`) | Done; verified on ticket 14170 |
| 3. Email trigger | Zendesk trigger → webhook → Cloudflare tunnel → this laptop → task → reply | Done; verified end to end on ticket 14171 |
| 4. Workforce preview from email | Email body template → Workforce access **preview** → plain-language reply + Solved (clean), or internal note (needs attention) | Verified: internal note on #14174, plain-language reply + Solved on #14175 |

**What runs today:** `ZENDESK_AUTOMATION_TASK` selects the task:
- **`workforce-preview`** (phase 4): reads the email body template and runs a Workforce access **preview** (never `--apply`). Then:
  - a **clean** check is sent to the requester as a plain-language public reply, and the ticket is marked **Solved**;
  - anything needing attention becomes a plain-language **internal note**, and the ticket stays open.

  No changes are made in Workforce; real changes stay manual.
- **`test-echo`** (phase 3):  a no-op that always reports success, then a public reply and Solved. Used to test the email → reply path. Only tickets requested by the allowed test requester are processed; everything else is refused before any task runs.

## How it works

```
Email ──► Zendesk ticket created
            │  Trigger "Automation – test emails"
            │  (Ticket is Created + Channel is Email + Requester is Manav Kumar)
            ▼
          Webhook "Excitel Support Task Automation"
            │  POST {"ticket_id": "<id>"}, signed with HMAC-SHA256
            ▼
          Cloudflare quick tunnel (https://<random>.trycloudflare.com)
            ▼
          npm run zendesk:serve  (127.0.0.1:38918/zendesk/webhook)
            │  1. check the signature, answer 202
            │  2. read the ticket (tickets:read) and check the requester lock
            │  3. run the task, require "verified"
            │  4. reply + Solved + required fields + tag in one update (tickets:write)
            │  5. re-read the ticket to confirm
            ▼
          Requester receives the reply email; ticket is Solved
```

### Design decisions

- **OAuth instead of API tokens.** This is a local OAuth client for our single account, using Authorization Code + PKCE. A global Marketplace OAuth client is only for apps distributed to many Zendesk customers and needs Zendesk's approval; internal apps are exempt. Legacy API tokens and Basic Auth are not used.
- **Why not Client Credentials.** Those tokens always act as the admin who created the client, have no refresh token, and stop working if that admin loses access. Authorization Code tokens act as the agent who signed in, and they renew themselves.
- **Webhook, not polling.** Zendesk calls the automation when a matching ticket is created.
- **Quick tunnel (testing only).** No Cloudflare account is needed, but the URL changes every time `cloudflared` restarts (see [Restarting](#restarting-after-a-reboot-or-tunnel-restart)).
- **Replies act as the signed-in agent.** Replies currently appear as Manav Kumar, and Zendesk appends that agent's signature. To use a separate "automation" agent, sign in as that agent with `--login`.

## Phase 4: Workforce preview from email

### Email body template

Only these lines are read. Other text, such as greetings and signatures, is ignored; keys are case-insensitive.

```
Task: workforce-access
Action: grant
Tenant: both
Username: new.agent1
```

- **Action:** `grant` or `remove`.
- **Tenant:** `north`, `south` or `both`. The aliases `delhi`/`del` and `hyderabad`/`hyd` also work.
- **Username:** repeat the line, or separate several usernames with commas (up to 20).
- If a line appears twice with different values, or anything is missing or invalid, **nothing runs**. An internal note explains why and shows the template.

### What happens

1. The ticket is checked against the requester lock, and skipped if it already has the `automation_previewed` tag.
2. `node src/cli.mjs --task workforce-access --username … --tenant … --action …` runs **without `--apply`**. The code refuses to build or run an `--apply` command in this mode. A visible browser opens on the laptop, and the run times out after 15 minutes.
3. The verdict comes from the task's own `output/<run>/report.json`:
   - clean only if the exit code is `0`, the mode is `dry-run` and the status is `PREVIEW_COMPLETED`;
   - anything else (for example `USER_NOT_FOUND`, or a login failure) is flagged **needs review**.
4. **Clean check:** one plain-language **public reply** goes to the requester, using the same update as phase 2: Solved, the required fields, any CCs, and the `automation_completed` tag. The reply says it was a check only and that no changes were made.
5. **Needs attention** (user not found, sign-in failure, timeout, or a request that couldn't be read): one plain-language **internal note** plus the `automation_previewed` tag. The status is not changed.
6. Neither text contains commands, status codes or file paths; they are written for non-technical readers. The report folder is kept in the server log and the ledger (`report_dir`).

Example reply (from ticket #14174's real preview):

```
Hello,

We have checked your Workforce access request. This was a check only: no changes have been made.

Request: Give Sales group access in Workforce
Region: North (Delhi) and South (Hyderabad)
User: new.agent1

Results:
• new.agent1, North (Delhi): Ready to give access.
• new.agent1, South (Hyderabad): Ready to give access.

This ticket has been marked as solved. Reply to this email if anything needs to change.
```

Progress states in the ledger: `running → preview_ready → completed` (clean) or `→ noted` (needs attention). If the Zendesk update fails, the next webhook sends only the update; the preview isn't run again.

### Later (agreed, not built)

- Rules by sender: which people may request which tasks.
- Reading free-form emails rather than the template, based on sample tickets you'll provide.
- An approval step before `--apply` runs automatically.

## Auto-close rules (MSG91 alerts)

Some tickets are automated alerts that only need to be acknowledged and closed. These are listed in `config/zendesk-rules.json`. Every incoming ticket is checked against the rules first. A matching ticket gets the rule's public reply, CC and fields and is marked Solved in one verified update, and no task runs. A ticket that matches no rule continues to the normal task and requester lock.

A rule matches only when all three agree: the email sender address recorded by Zendesk (exact), the subject (exact, ignoring case and spacing) and a phrase in the body. The ticket must also still be open and must not already have the `automation_completed` tag.

The first rule, `msg91-failed-sms-alert`, handles the "Alert for Failed SMS API | MSG91" emails (about two a day, morning and evening):

| Setting | Value |
| --- | --- |
| Sender | `no-reply@msg91.com` |
| Subject | `Alert for Failed SMS API \| MSG91` |
| Body phrase | `your MSG91 SMS API has Failed due to error code` |
| Reply | "This is an automated MSG91 "Failed SMS API" alert… it is being closed automatically." Zendesk adds the agent signature. |
| CC | `software.hq@excitel.in` |
| Fields | Type Task, Priority Low, Assignee Manav Kumar (`11124369388316`), System Name `msg91`, Task Owner `manav_kumar` |

It was checked read-only against tickets 14176, 14207 and 14208 (all match) and 14175 (no match).

**Zendesk trigger for the rule.** The test trigger only fires for Manav's own emails, so add a second trigger (Admin Center → Objects and rules → Business rules → Triggers → Create trigger):

| Field | Value |
| --- | --- |
| Trigger name | `Automation – MSG91 alerts` |
| Trigger category | `Automation` |

Meet ALL of: **Ticket** Is **Created**; **Channel** Is **Email**; **Subject text** Contains the following string `Alert for Failed SMS API`. Action: **Notify by → Active webhook → Excitel Support Task Automation** with the JSON body `{"ticket_id": "{{ticket.id}}"}`.

The automation re-checks the sender and body, so a lookalike subject from another sender is not closed. If the receiver (`npm run zendesk:serve`) or the tunnel is not running when an alert arrives, nothing happens and the ticket stays open for a person; there is no catch-up.

To add another auto-close email, add an entry to `config/zendesk-rules.json` with its own `name`, `match`, `reply`, `solve` and `cc`, restart `npm run zendesk:serve`, and add a matching Zendesk trigger.

## Files

| File | Purpose |
| --- | --- |
| `src/integrations/zendesk-oauth.mjs` | OAuth sign-in (PKCE + state check), token storage, renewal, API requests |
| `src/integrations/zendesk-tickets.mjs` | Completion step: requester lock, reply + Solved + fields + tag in one update, verification |
| `src/integrations/zendesk-webhook.mjs` | Webhook receiver and signature verification |
| `src/integrations/zendesk-jobs.mjs` | Per-ticket job runner (reply + Solved, or internal note), progress record, task registry |
| `src/integrations/zendesk-request.mjs` | Parses the email body template |
| `src/integrations/zendesk-rules.mjs` | Loads and matches the auto-close rules |
| `config/zendesk-rules.json` | Auto-close rules (MSG91 alerts) |
| `src/integrations/zendesk-task-runner.mjs` | Runs the Workforce preview as a separate process, reads `report.json`, builds the note |
| `scripts/zendesk-check.mjs` | `npm run zendesk:check`: read-only check of one ticket |
| `scripts/zendesk-complete.mjs` | `npm run zendesk:complete`: manual reply + Solved for one ticket (preview by default) |
| `scripts/zendesk-serve.mjs` | `npm run zendesk:serve`: the webhook receiver |
| `tests/zendesk-*.test.mjs` | Offline tests against a simulated Zendesk |

Local files (gitignored, owner-only):

- `.env`: configuration and secrets
- `.state/zendesk/oauth-token.json`: OAuth tokens
- `.state/zendesk/jobs.json`: per-ticket progress record

## Setup from scratch

Follow these in order. Nothing secret goes in chat, logs, or git; secrets go only in `.env`.

### 1. Register the OAuth client

Go to Admin Center → **Apps and integrations → APIs → OAuth clients → Add OAuth client**. You need to be an admin, or an agent with the Manage APIs permission.

| Field | Value used |
| --- | --- |
| Name | `Excitel Support Task Automation` (shown on the approval screen) |
| Description | `Reads the ticket linked to an incoming email and replies after the task is completed.` |
| Company | `Software Support` |
| Logo | none |
| Identifier | `excitel_support_task_automation` (never use the `zdg-` prefix, which is for global clients) |
| Client kind | **Confidential**. *Public* does not work with the client secret. |
| Redirect URLs | `http://127.0.0.1:38917/zendesk/oauth/callback` (exactly) |
| Allowed scopes | `tickets:read` and `tickets:write`. Don't leave it empty: empty allows every scope. |
| Expire tokens | **On**: 30-minute access tokens with renewal. This can't be turned off later. |

1. Click **Save**. A **Secret** appears; copy it immediately, because it is shown in full only once.
2. Click **Save** again.
3. If the secret is lost, regenerate it on the client's edit page and update `.env`.

The redirect URL is served by the automation itself, on this laptop and only during sign-in. Zendesk allows `http` only for `localhost` and `127.0.0.1`.

### 2. Fill in `.env`

Open the Zendesk block at the bottom of `.env`; `.env.example` has the same keys with no secrets.

```env
ZENDESK_SUBDOMAIN=excitel-bss
ZENDESK_CLIENT_ID=excitel_support_task_automation
ZENDESK_CLIENT_SECRET=<secret from step 1>
ZENDESK_REDIRECT_URI=http://127.0.0.1:38917/zendesk/oauth/callback
ZENDESK_SCOPES=tickets:read tickets:write
# Writes are refused unless the ticket's requester has this ID (Manav Kumar, the test requester):
ZENDESK_ALLOWED_REQUESTER_ID=11124369388316
# Fields Zendesk requires before a ticket can be Solved:
ZENDESK_SOLVE_TYPE=question
ZENDESK_SOLVE_FIELDS=17537333158300=others,29967378979356=manav_kumar
# Fixed CC list added to every completion reply (comma-separated; empty = no CC):
ZENDESK_REPLY_CC=
# Optional domain limit for CCs (comma-separated, e.g. excitel.com); empty = no limit:
ZENDESK_REPLY_CC_DOMAINS=
ZENDESK_WEBHOOK_SECRET=<secret from step 5>
ZENDESK_WEBHOOK_PORT=38918
ZENDESK_AUTOMATION_TASK=workforce-preview   # or test-echo
```

**Required fields on Solve.** Zendesk refuses to solve a ticket (`422`) until these are set:

| Field | Field ID | Value used | Notes |
| --- | --- | --- | --- |
| Type | 9562841661852 | `question` | Built-in field: `question`, `incident`, `problem` or `task` |
| System Name | 17537333158300 | `others` | Label "Others" |
| Task Owner | 29967378979356 | `manav_kumar` | Label "Manav Kumar" |

**CC on the completion reply.** Every address in `ZENDESK_REPLY_CC` is added as an email CC in the same single update as the reply and the Solved status, so CC'd people receive the reply email.

- Addresses are validated at startup. If `ZENDESK_REPLY_CC_DOMAINS` is set, any address outside those domains stops the server from starting.
- CCs stay on the ticket, so they also receive any later public replies on it.
- Don't list the requester's own address; Zendesk does not add a requester as a CC.
- The CC count is checked after the update. A shortfall is logged as a warning; the reply and Solved status are already verified at that point.
- Restart `npm run zendesk:serve` after changing these settings.

Drop-down fields need the option's **tag value**, not its label. You can find tag values in Admin Center → **Objects and rules → Tickets → Fields** → open the field.

### 3. Sign in once

```bash
npm run zendesk:check -- --ticket <TEST_TICKET_ID> --login
```

1. A browser opens on Zendesk's approval page. Sign in as the agent who should author the replies and click **Allow**.
2. The tokens are saved to `.state/zendesk/oauth-token.json`.
3. The command then reads the ticket. It is read-only.

After this, access tokens renew automatically. The refresh token lasts 30 days; if the automation doesn't run for 30 days, run the same command again. Use `--login` whenever the scopes change: Zendesk does not add new scopes to an existing token.

### 4. Install and start the tunnel

Install `cloudflared`. Either install the `.deb` system-wide:

```bash
curl -L -o /tmp/cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i /tmp/cloudflared.deb
```

or use a user-local binary, as on this laptop (`~/.local/bin/cloudflared`).

In terminal 1, start the tunnel and leave it running:

```bash
cloudflared tunnel --url http://127.0.0.1:38918
```

It prints a URL like `https://something-random.trycloudflare.com`. Your webhook endpoint is that URL plus `/zendesk/webhook`.

### 5. Create the webhook

Go to Admin Center → **Apps and integrations → Webhooks → Webhooks → Create webhook**.

1. **Select a way to connect:** choose **Trigger or automation**, *not* "Zendesk events". This can't be changed later. Click **Next**.
2. **Add details:**

| Field | Value |
| --- | --- |
| Name | `Excitel Support Task Automation` |
| Description | `Starts the task automation for new test-email tickets` |
| Endpoint URL | `https://<random>.trycloudflare.com/zendesk/webhook` |
| Request method | `POST` |
| Request format | `JSON` |
| Authentication | `None required` (the signature protects the endpoint) |
| Headers | none |

3. Click **Create webhook**. If Zendesk asks to connect a trigger, choose to finish later.
4. On the webhook page, click **Reveal secret** and put the value in `.env` as `ZENDESK_WEBHOOK_SECRET`.

### 6. Start the receiver

In terminal 2:

```bash
npm run zendesk:serve
```

Expected output:

```
Listening on http://127.0.0.1:38918/zendesk/webhook (task: test-echo, requester lock: 11124369388316).
```

**Optional check:** on the webhook page, click **Test webhook** and replace the JSON body with `{"ticket_id": "14170"}`. Expected results:

- Zendesk shows `202`;
- terminal 2 shows `Webhook accepted for ticket #14170` and then `already completed; ignoring duplicate webhook`.

If the test still sends Zendesk's sample body, a `400 ticket_id required` also proves the signature matched. Only `401` means the secret is wrong.

### 7. Create the trigger

Go to Admin Center → **Objects and rules → Business rules → Triggers → Create trigger**.

| Field | Value |
| --- | --- |
| Trigger name | `Automation – test emails` |
| Description | `Sends new tickets from Manav's test emails to the task automation webhook.` |
| Trigger category | `Automation` |

**Meet ALL of the following conditions:**

| Category (dropdown path) | Operator | Value |
| --- | --- | --- |
| Object → Ticket → **Ticket** | Is | **Created** |
| Object → Ticket → **Channel** | Is | **Email** |
| Relationships → Requester → **Requester** | Is | **Manav Kumar** |

Leave **Meet ANY** empty.

**Actions:**

1. Choose **Notify by → Active webhook** and select **Excitel Support Task Automation**.
2. Set the JSON body to:

```json
{"ticket_id": "{{ticket.id}}"}
```

Don't add Solved or tag actions; the automation does those after the task succeeds. Because the trigger fires only on **Created**, the automation's own reply (an update) does not trigger it again.

### 8. Test end to end

Send a new email from the test requester's address to the support address. Terminal 2 should show:

```
Webhook accepted for ticket #<id>.
Refreshed the Zendesk access token.           (only when the token was due for renewal)
Ticket #<id>: task test-echo verified.
Ticket #<id>: Reply posted once and ticket marked Solved; verified by re-reading.
```

The requester receives the reply. The ticket is then Solved, with the `automation_completed` tag and the required fields set.

## Daily use

### Restarting after a reboot or tunnel restart

1. Terminal 1: `cloudflared tunnel --url http://127.0.0.1:38918`. Note the **new** URL.
2. Zendesk: open the webhook and update **Endpoint URL** to `https://<new-url>/zendesk/webhook`. The secret stays the same.
3. Terminal 2: `npm run zendesk:serve`.

While the laptop sleeps or either terminal is closed, emails are not processed. Zendesk retries a failed delivery a few times only.

### Commands

| Command | Effect |
| --- | --- |
| `npm run zendesk:check -- --ticket <ID>` | Read-only: prints ticket id, subject, status, channel, requester |
| `npm run zendesk:check -- --ticket <ID> --login` | Same, after a fresh browser sign-in |
| `npm run zendesk:complete -- --ticket <ID>` | Preview of the reply + Solved for one ticket; changes nothing |
| `npm run zendesk:complete -- --ticket <ID> --apply` | Sends the reply + Solved, then verifies (allowed requester only) |
| `npm run zendesk:serve` | Starts the webhook receiver |
| `node --test tests/zendesk-*.test.mjs` | Offline Zendesk tests |

## Safety rules built in

- **Requester lock.** Any ticket whose requester is not `ZENDESK_ALLOWED_REQUESTER_ID` is refused before a task runs or anything is written. The only exception is a ticket that matches an auto-close rule (exact sender, subject and body phrase); it gets that rule's reply and nothing else.
- **Signed webhooks only.** The signature is `base64(HMAC-SHA256(secret, timestamp + body))`, in the headers `X-Zendesk-Webhook-Signature` and `X-Zendesk-Webhook-Signature-Timestamp`. Unsigned, wrongly signed, or more than one hour old requests get `401`. The receiver listens on `127.0.0.1` only and accepts only POST, bodies up to 16 KB, and a numeric `ticket_id`.
- **Reply only after a verified task.** A failed or unverified task leaves the ticket unsolved, with no reply.
- **One update.** The reply, Solved status, required fields and the `automation_completed` tag go in one update, so Zendesk applies all of them or none. `safe_update` rejects the update (`409`) if the ticket changed after it was read.
- **No duplicates.** A ticket that already has the tag is never replied to again. Tickets already Solved or Closed by someone else are refused.
- **Progress record (`.state/zendesk/jobs.json`).** Each ticket goes through these states:

| State | Meaning | On a repeated webhook |
| --- | --- | --- |
| `running` | Task in progress | Ignored |
| `task_succeeded` | Task verified, reply not yet confirmed | Only the reply step is retried |
| `completed` | Reply + Solved verified | Ignored |
| `preview_ready` | Preview finished, internal note not yet confirmed | Only the note is retried |
| `noted` | Internal preview note posted | Ignored |
| `failed` | Task failed; no reply sent | Ignored (needs a person) |
| `refused` | Requester lock or ticket state blocked it | Ignored |
| `interrupted` | Process stopped mid-task | Never rerun automatically (needs a person) |

- **Secrets.** Secrets and tokens are never printed or committed. `.env` and `.state/` are gitignored and owner-only (`600`).

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Fill these in the local .env: ...` | Missing configuration | Fill the named keys |
| Browser shows `invalid_scope` | Client's Allowed scopes don't include what `.env` requests | Add the scope to the client, then `--login` |
| Sign-in fails with the secret | Client kind is *Public* | Set it to **Confidential** |
| `Zendesk sign-in is required` (server) | No token, or refresh token expired or revoked | `npm run zendesk:check -- --ticket <ID> --login` |
| `422 ... is required when solving a ticket` | A required field isn't set | Add it to `ZENDESK_SOLVE_TYPE` / `ZENDESK_SOLVE_FIELDS` (tag values) |
| `409` on update | Ticket changed after it was read | Run again; nothing was applied |
| Test webhook: `401 unauthorized` | `ZENDESK_WEBHOOK_SECRET` doesn't match | Reveal it again, update `.env`, restart the server |
| Test webhook: `400 ticket_id required` | Zendesk's sample body was sent; the signature was fine | Use `{"ticket_id": "14170"}` |
| Tunnel URL returns `502` | Tunnel up but `zendesk:serve` not running | Start the server |
| No webhook arrives | Tunnel restarted (new URL), laptop asleep, or trigger conditions not met | Update the Endpoint URL; check the trigger |
| `ZENDESK_REPLY_CC entry ... is not a valid email address` / `outside ZENDESK_REPLY_CC_DOMAINS` | Bad or disallowed CC address | Fix `ZENDESK_REPLY_CC` or `ZENDESK_REPLY_CC_DOMAINS`, then restart |
| `warning - Expected N CC(s) but the ticket shows M` | Zendesk didn't add every CC (for example, the requester was listed) | Check the CCs on the ticket |
| `Requester ... is not the allowed test requester` | Expected for anyone else's ticket | None; this is the lock working |

## Verification history

- **2026-12-05, phase 1 (#14170):** OAuth sign-in. Token granted `tickets:read`; the ticket was read with no changes.
- **2026-12-05, phase 2 (#14170):**
  - The first two writes were rejected (`422`: Type, System Name, Task Owner required). Nothing was applied.
  - With the fields set, one public reply and Solved were applied.
  - Verification initially reported 0 matching replies because Zendesk appends the agent signature. Matching was fixed to "starts with the message".
  - Rerun returned `already_done` and sent nothing.
- **2026-12-05, phase 3 (#14171):**
  - The new email triggered the webhook; `test-echo` was verified.
  - The reply and Solved were applied and verified. The token renewed automatically.
  - A signed duplicate webhook returned `202`, and the ticket was unchanged: still 2 comments, 1 automation reply.
- **2026-12-05, CC on completion reply (#14173):** the fixed CC list from `ZENDESK_REPLY_CC` was added in the same update. The ticket shows the configured CC, 1 automation reply, Solved. (#14172 was an earlier end-to-end run.)
- **2026-12-05, phase 4 (#14174):** an email with the template ran a real Workforce preview for `new.agent1` in both regions (clean). The internal note and tag were posted, and the ticket stayed open. The wording was then changed to plain language, with reply + Solved for clean checks.
- **2026-12-05, phase 4 reply (#14175):** a clean preview got one plain-language public reply (no technical terms). The ticket is Solved, with Type question, System Name and Task Owner set, 1 CC, the `automation_completed` tag, and no internal note.
- **Tests:** 172 passing in the full suite, 31 of them Zendesk tests.
- **Commits:**
  - `648a48f`: phases 1–2
  - `e566b6f`: phase 3

## Next plan

1. **Phase 4 follow-ups.** First, test the Workforce preview on a real ticket. Then:
   - Add sender-based rules (who may request which task).
   - Read free-form emails, based on the sample tickets you'll provide.
   - Add an approval step so `--apply` can run from Zendesk after a person approves. Until then, `--apply` stays manual.
   - Connect the other tasks: ERP deactivation, Procare subscriber synchronization, Deposit refundability.
   - Vary the reply text and solve fields (System Name, Type) per task.
2. **Widen the requester lock carefully.** Move from the single test requester to an approved list of requesters, with refusal replies for anything not allowed.
3. **Stable hosting.** The quick tunnel needs manual URL updates and depends on this laptop. Options:
   - a named Cloudflare tunnel, for a stable URL on a domain in a Cloudflare account;
   - an internal server.
4. **Optional:** a dedicated "automation" agent account for replies, and a `ticket_fields:read` scope to validate solve-field tag values automatically.
5. **Merge** `feature/zendesk-email-trigger` into `main` after review, following [branching and recovery](branching.md).
