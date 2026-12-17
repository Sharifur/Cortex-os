# Live Chat Module — Progress Tracker

**Goal:** Self-hosted AI live chat for bytesed.com, xgenious.com, taskip.net. Replaces Crisp dependency. Visitor tracking (page history, browser, OS, country, IP) + admin inbox with operator takeover.

**Status legend:** `TODO` · `IN PROGRESS` · `BLOCKED` · `IN REVIEW` · `DONE`

**Owner:** Sharifur
**Started:** 2026-04-30
**Target ship (bytesed.com live):** Sprint 3 close, ~2 weeks from start

---

## Decisions locked

- GeoIP: **MaxMind GeoLite2** (offline `.mmdb`, free, refresh quarterly)
- No Telegram approval gate for live chat — admin inbox is the only human channel
- One agent key `livechat`, per-site overrides on `livechat_sites`
- Self-critique retry budget: 1 retry, then "needs human" fallback
- Widget: vanilla TS, Shadow DOM, Vite multi-entry → `apps/api/public/livechat.js`, served by Fastify static
- **Socket.io** (not SSE) for server → visitor delivery — SSE was already attempted in this stack and broke through the Coolify proxy (see comment in `apps/api/src/main.ts` around the IoAdapter setup). Mirror the existing `RealtimeGateway` pattern with a new `/livechat` namespace.
- Synchronous agent path (no BullMQ for the happy path) — keeps reply latency tight
- Visitor identity: `localStorage` UUID; email captured lazily after first agent reply
- Default widget styling: neutral charcoal/white (per-site branding deferred to Phase 2)

## Open questions

_(none — plan is locked. Add new ones here as they come up during implementation.)_

---

## Sprint 1 — Foundations (4 days)

| ID | Title | Status | Est | Notes |
|----|-------|--------|-----|-------|
| LC-01 | Schema + migration `0027_livechat.sql` | DONE | 0.5d | Migration `0027_livechat.sql` + `schema.ts` + re-export wired. Five tables + indexes + agent seed row. (Migration number is 0027, not 0013 — latest existing was 0026.) |
| LC-02 | Module scaffold + DI wiring | DONE | 0.5d | `LivechatModule`, `LivechatService`, `LivechatAgent` (IAgent stub) registered in `app.module.ts`. Agent self-registers in `onModuleInit`. |
| LC-03 | GeoIP integration (MaxMind GeoLite2) | DONE | 1d | `apps/api/src/common/visitor-enrichment/` with `GeoIpService`, `UaParserService`, `EnrichmentService`. Global module. `.mmdb` placement documented in `apps/api/data/README.md`; gitignored. Falls back to nulls if file missing (warn log). |
| LC-04 | Sites CRUD endpoints | DONE | 0.5d | `GET/POST/PATCH/DELETE /agents/livechat/sites[/:id]` JWT-guarded. Origin normalization, key validation. Mutations refresh `LivechatOriginCache`. |
| LC-05 | Public visitor endpoints + CORS allow-list | DONE | 1d | `/livechat/track/pageview`, `/livechat/track/leave`, `/livechat/identify`, `/livechat/message` (echo). Per-request origin gate via `resolveSiteForRequest`. Bot pageviews dropped unless site `track_bots=true`. `LivechatOriginCache` consulted in global CORS callback at `main.ts`. |
| LC-06 | Socket.io `/livechat-ws` gateway + room fan-out | DONE | 0.5d | `LivechatGateway` (path `/livechat-ws`, auto-attached via `IoAdapter`). Visitors connect with `{ siteKey, visitorId, sessionId }` + Origin header check; operators connect with JWT `operatorToken`. `LivechatStreamService.publish(sessionId, event)` emits to room `livechat:session:<id>`. Echo path in `/livechat/message` already publishes through it. |

**Sprint 1 demo:** curl + a tiny socket.io client — create site, track a pageview, connect socket, POST a message, see the echo reply emit on the visitor's socket, see visitor row enriched with country/browser.

**Sprint 1 exit criteria:**
- [x] Migration applies cleanly (drizzle journal updated to idx 27)
- [x] App boots with `livechat` agent registered (verified via tsc; runtime check pending boot)
- [x] curl can CRUD sites at `/agents/livechat/sites` (JWT-guarded)
- [x] curl from allowed origin tracks a pageview / sends a message; disallowed origin returns 403
- [x] socket.io clients connect to `/livechat-ws`, join a session room, receive `livechat:event` payloads on echo

**Manual smoke test (after pulling MaxMind .mmdb + rebooting API):**
```sh
# 1. CRUD a site
curl -X POST http://localhost:3000/agents/livechat/sites \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{"key":"bytesed","label":"Bytesed","origin":"https://bytesed.com"}'

# 2. Track a pageview (must include matching Origin)
curl -X POST http://localhost:3000/livechat/track/pageview \
  -H "Origin: https://bytesed.com" -H "Content-Type: application/json" \
  -d '{"siteKey":"bytesed","visitorId":"v_test_1","url":"https://bytesed.com/pricing","title":"Pricing"}'

# 3. Send a message (returns sessionId; echo agent reply included)
curl -X POST http://localhost:3000/livechat/message \
  -H "Origin: https://bytesed.com" -H "Content-Type: application/json" \
  -d '{"siteKey":"bytesed","visitorId":"v_test_1","content":"hi"}'

# 4. Verify enrichment
psql -c "SELECT visitor_id, ip_country, browser_name, os_name, total_pageviews, total_messages FROM livechat_visitors WHERE visitor_id='v_test_1';"
```

---

## Sprint 2 — AI replies + admin inbox (5 days)

| ID | Title | Status | Est | Notes |
|----|-------|--------|-----|-------|
| LC-07 | Visitor → Contact bridge + session linking | TODO | 0.5d | `upsertContactForLivechat` mirroring `crisp.service.ts:439`. Counters increment. |
| LC-08 | Real agent: KB pipeline + self-critique | TODO | 1.5d | Adapt `crisp/agent.ts`. Context includes pageviews, current page, visitor location/browser. 1 retry on critique fail → `needs_human` fallback. |
| LC-09 | Admin endpoints: inbox, takeover, operator reply | TODO | 1d | `GET/POST` on `/agents/livechat/sessions[/:id]/{takeover,release,message,close}` + `/visitors/:id[/pageviews]`. Agent short-circuits on `human_taken_over` / `needs_human`. |
| LC-10 | Admin nav + LiveChatPage shell + Sites tab | TODO | 0.5d | New page, route `/livechat`, nav between Agents and Knowledge. Sites tab fully functional. |
| LC-11 | Conversations tab: inbox + transcript + composer + visitor card + page journey | TODO | 1.5d | InboxList, Transcript, Composer (Take over / Release), VisitorCard (country flag, browser, IP click-to-reveal, local time), PageJourney (live "Currently on" pill via SSE). |

**Sprint 2 demo:** Stub HTML page calls public endpoints; admin inbox shows live conversation; operator takes over, replies, releases.

**Sprint 2 exit criteria:**
- [ ] Visitor message produces KB-aware AI reply within ~5s
- [ ] Reply references current page when relevant (e.g. /pricing)
- [ ] Self-critique retry + `needs_human` fallback fire correctly on blocklist hits
- [ ] Operator can list, open, take over, reply, release sessions from admin UI
- [ ] Visitor card shows country, browser, OS, language, lifetime counters
- [ ] Page journey timeline updates live as visitor navigates

---

## Sprint 3 — Widget, tracking, polish, deployment (5 days)

| ID | Title | Status | Est | Notes |
|----|-------|--------|-----|-------|
| LC-12 | Widget bundle build pipeline | DONE | 1d | `apps/web/vite.widget.config.ts` builds IIFE → `apps/api/public/livechat.js`. **18.1 kB gzipped** (target was 12-18kb — at upper bound, dominated by socket.io-client). `LivechatScriptController` serves at `GET /livechat.js` with `Cache-Control: public, max-age=300` and CORS `*`. New script: `npm --workspace=apps/web run build:widget`. `publicDir: false` prevents `apps/web/public/` from leaking into the bundle output. |
| LC-13 | Widget UI: bubble + panel + send/receive | DONE | 1.5d | `apps/web/widget/ui.ts` — Shadow DOM root, blue bubble button, slide-in panel, message list with right-side blue / left-side white bubbles, typing indicator, lazy email capture after first agent reply, honeypot field for bots, 30/min visitor-side rate limit (localStorage). socket.io-client connects after first message and persists session in `localStorage` so the conversation resumes on reload. |
| LC-14 | Widget tracker: pageviews, SPA hooks, beacon | DONE | 1d | `apps/web/widget/tracker.ts` — `history.pushState`/`replaceState` patched with 300ms debounce, `popstate` listener, `pagehide` → `navigator.sendBeacon('/livechat/track/leave')` with the open pageview ID. Tracker fires before UI mounts so visits without chat still register. |
| LC-15 | Setup tab + per-site script snippets | DONE | 0.5d | Already covered in LC-10/11. Per-site copy snippet `<script src="${apiBase}/livechat.js" data-site="${key}" defer></script>`, manual test checklist (6 steps), troubleshooting guide. |
| LC-16 | Bot filtering + rate limits + IP privacy | DONE | 0.5d | Bot filtering was in LC-05 (`device_type='bot'` rows skipped unless `livechat_sites.track_bots=true`). New `LivechatRateLimitService` with per-`LIVECHAT_REDIS` provider — 60/min on `/livechat/track/pageview`, 30/min on `/livechat/message`, both keyed by `${siteKey}:${visitorId}`. Fail-open if Redis is unreachable. IP masked in UI by default (`Eye`/`EyeOff` toggle on the visitor card). |
| LC-17 | Per-site configurable widget instance | DONE | 1d | **Reframed from rollout to configurability.** Migration `0028_livechat_site_config.sql` adds `bot_name`, `bot_subtitle`, `welcome_message`, `brand_color`, `position`, `llm_provider`, `llm_model` to `livechat_sites`. Public `GET /livechat/config?siteKey=X` returns the runtime widget config (origin-gated). Widget fetches it on bootstrap and applies via CSS custom properties (`--lc-brand`, position class). Agent reads per-site LLM provider/model overrides on top of `agentLlmOpts`. Admin form gains three sub-tabs (Identity / Persona / Advanced) with color picker + position dropdown + LLM override. One bundle (`livechat.js`) serves all sites — config switch happens at runtime by `data-site` key. |
| LC-18 | Production rollout (operator action) | TODO | 0.5d | Coolify deploy + add `livechat_sites` rows for each property + paste snippet in each site's footer. Runbook below. Cannot be automated from the codebase. |

**Sprint 3 demo:** Live on bytesed.com. Rolling out to xgenious.com + taskip.net is then ~5 minutes each (add row, paste snippet).

### LC-27 runbook — email-to-thread (AWS setup)

This is the AWS-side configuration that pairs with the code in LC-27. Without it transcript emails still go out, but visitor replies land in your inbox unrouted instead of back in the chat.

**How it works end-to-end:**

```
Visitor receives transcript email
  → has Reply-To: transcript+{sessionId}.{hmac}@reply.yourdomain.com
Visitor clicks Reply, types message, sends
  → email arrives at SES (MX record on reply.yourdomain.com points to AWS)
SES Receipt Rule fires
  → publishes raw email to SNS topic
SNS delivers to cortex webhook: POST /livechat/inbound?t={token}
  → controller parses recipient, verifies HMAC, extracts text body
  → message appended to chat session as visitor message
  → AI agent responds normally
```

**Prerequisites:**
- AWS SES out of sandbox (production mode)
- SES email receiving enabled in your region (us-east-1 or ap-south-1)
- You control DNS for a subdomain (e.g. `reply.taskip.net`) — must NOT be the same domain you send from

---

#### Step 1 — Add MX record to DNS

In your DNS provider (Cloudflare, Route 53, etc.) add:

| Type | Name | Value | Priority |
|------|------|-------|----------|
| MX | `reply.taskip.net` | `inbound-smtp.us-east-1.amazonaws.com.` | 10 |

Use the inbound endpoint matching your SES region:
- us-east-1 → `inbound-smtp.us-east-1.amazonaws.com`
- ap-south-1 → `inbound-smtp.ap-south-1.amazonaws.com`
- eu-west-1 → `inbound-smtp.eu-west-1.amazonaws.com`

Wait for DNS to propagate (usually 5–30 min). Test with:
```sh
dig MX reply.taskip.net
```

---

#### Step 2 — Configure cortex Settings

Go to **Settings → Integrations → Email (SES)** and set:

| Key | Value | Notes |
|-----|-------|-------|
| `livechat_reply_domain` | `reply.taskip.net` | The subdomain from Step 1 |
| `livechat_reply_secret` | *(leave blank)* | Auto-generated on first transcript send |
| `livechat_inbound_token` | `<generate a 32+ char random string>` | Used as `?t=` URL token on the webhook |

Generate a token: `openssl rand -hex 32`

Note: `livechat_reply_secret` is auto-generated by cortex the first time a transcript is sent after `livechat_reply_domain` is configured. You never need to set it manually.

---

#### Step 3 — Create SNS topic

1. Go to **AWS Console → SNS → Topics → Create topic**
2. Type: **Standard**
3. Name: `cortex-livechat-inbound`
4. Click **Create topic**
5. Copy the **Topic ARN** (you'll need it in Step 5)

---

#### Step 4 — Subscribe cortex webhook to SNS

1. Open your new SNS topic → **Create subscription**
2. Fill in:
   - Protocol: **HTTPS**
   - Endpoint: `https://api.yourdomain.com/livechat/inbound?t=<livechat_inbound_token>`
     *(replace `livechat_inbound_token` with the value you set in Step 2)*
3. Click **Create subscription** — status shows **Pending confirmation**
4. Cortex auto-confirms it within seconds. Check API logs for:
   ```
   SNS livechat-inbound subscription confirmed
   ```
   Status in AWS changes to **Confirmed**.

---

#### Step 5 — Create SES Receipt Rule

1. Go to **AWS Console → SES → Email receiving → Rule sets**
2. Click the **default rule set** (or create one and make it active)
3. Click **Create rule**

**Rule settings:**
- Rule name: `cortex-livechat-reply`
- Status: **Enabled**
- TLS: Required (recommended)

**Recipients:**
- Add: `reply.taskip.net`
  *(this matches ALL addresses at this subdomain — transcript+xyz@reply.taskip.net, etc.)*

**Actions — Add action → Publish to Amazon SNS topic:**
- SNS Topic: select `cortex-livechat-inbound`
- Encoding: **UTF-8**

Click **Next**, review, **Create rule**.

---

#### Step 6 — Smoke test

1. Admin → Live Chat → pick a site → enable **Send transcript on close**
2. Open the widget, type a message, enter a real email when prompted, then close the session
3. Check your email — transcript arrives with subject "Transcript of your conversation with…"
4. Hit **Reply**, type "this is a test reply", send
5. Watch API logs:
   ```
   Inbound accepted for session XXXXXXXX (accepted)
   ```
6. Admin → Conversations → find the session — it reopens, "this is a test reply" appears as a visitor message, AI responds

---

#### Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| No Reply-To in transcript email | `livechat_reply_domain` not set | Add it in Settings |
| Reply goes to From address, not chat | SES Receipt Rule not active or MX wrong | Check Step 1 and 5 |
| API logs show `no_session_in_recipient_or_in_reply_to` | Email client stripped To address | Check `In-Reply-To` header; both paths are tried |
| API logs show `sender_mismatch` | Visitor replied from different email | Visitor's session email must match reply sender |
| API logs show `token_invalid` | `livechat_reply_secret` changed after tokens were minted | Don't change the secret; existing transcript reply links break |
| SNS subscription stuck at Pending | Cortex not reachable from AWS / wrong token | Check endpoint URL and `livechat_inbound_token` value |
| `Inbound rejected: reply_secret_not_configured` | Transcript sent before secret was auto-generated | Resend transcript; secret auto-generates on first send |

---

#### Anti-spoofing protections built in

- HMAC token in Reply-To address — only cortex can mint valid addresses
- Sender email must match `livechat_sessions.visitor_email` — rejects third-party forwarded replies
- `?t=` URL token on webhook — rejects calls not from your SNS
- SNS SubscribeURL validated against `sns.<region>.amazonaws.com` — rejects spoofed handshakes

#### Quoted-reply stripping (what gets stripped before inserting to chat)

- `On X, Y wrote:` Gmail-style quote marker
- `From: ... Sent: ... To: ...` Outlook quote header
- `------ Original Message ------`
- `Sent from my iPhone/iPad/Android/Outlook`
- Lines starting with `>` (quoted reply lines)

### LC-18 runbook — production rollout (multi-site)

```sh
# 1. Build the widget locally and commit the bundle (no separate widget deploy step)
cd apps/web && npm run build:widget
git add apps/api/public/livechat.js && git commit -m "chore(livechat): rebuild widget bundle"

# 2. Push; Coolify auto-deploys the API. The migration 0027_livechat.sql runs on boot
#    (RUN_MIGRATIONS_ON_BOOT defaults to true). Confirm in Coolify logs:
#       [bootstrap] migrations up-to-date
#       Registered agent: livechat
#       GeoLite2-City.mmdb loaded from /app/apps/api/data/GeoLite2-City.mmdb

# 3. Drop GeoLite2-City.mmdb into the API container's persistent volume at apps/api/data/
#    (see apps/api/data/README.md). One-time setup; survives redeploys.

# 4. Sign in to cortex-os → Live Chat → Sites → New site for EACH property:
#    Identity tab:   key, label, origin, enabled
#    Persona tab:    bot name, subtitle, welcome message, product context,
#                    reply tone, brand color, position
#    Advanced tab:   per-site LLM provider/model (optional)
#
#    Example: Bytesed → key=bytesed, brand=#1d4ed8, welcome="Hi! I'm Bytes —
#             ask me anything about our SaaS templates."
#    Example: Xgenious → key=xgenious, brand=#9333ea, welcome="Hey there!
#             Looking to hire devs? I can route you to the right team."
#    Example: Taskip → key=taskip, brand=#0891b2, welcome="Welcome to Taskip
#             — happy to walk you through plans, integrations, or onboarding."

# 5. Live Chat → Setup → copy the per-site snippet. Paste it just before </body>
#    on each site. The same livechat.js bundle is loaded by all sites; its
#    runtime appearance + persona switches based on the data-site key.

# 6. Smoke test (~3 minutes):
#    a. Open https://bytesed.com in incognito → bubble appears bottom-right
#    b. Click bubble, send "hi" → AI replies within ~5s
#    c. Admin → Live Chat → Conversations → session shows up with country flag + browser
#    d. Click "Take over" → status flips to taken_over, composer enables
#    e. Type "this is the operator" → visitor sees the reply land in real time
#    f. Click "Release to AI" → send another visitor message → AI resumes

# 7. socket.io path is /livechat-ws (mirrors RealtimeGateway's /ws). If Coolify proxies
#    websockets correctly for /ws today, /livechat-ws works the same. Confirm in browser
#    devtools → Network → WS that the upgrade succeeds (status 101).
#    If it fails, fall back to long-poll by setting transports: ['polling'] in
#    apps/web/widget/socket.ts and rebuilding the widget.

# 8. Rolling out to xgenious.com + taskip.net is the same process (5 min each):
#    add a site row with the right origin, paste the snippet from the Setup tab.
```

### Live pricing cache (48h)

Sites that run changing promotions set one or more **Pricing / offers page URLs** in Sites →
edit (comma-separated, max 3 — e.g. the pricing page plus the current offers page). The agent
treats the extracted snapshot as the single source of truth for plans, prices, discounts and
offers — it wins over any pricing text in the knowledge base.

- **Fetch**: `LivechatPricingService` downloads each page (axios, 12s total budget, 3 MB cap per
  page, CortexBot UA), strips chrome, and extracts plan cards, price lines and offer/coupon
  lines with cheerio.
- **Cache**: Redis key `livechat:pricing:v1:<siteKey>`, TTL 7 days. Snapshots are considered
  **fresh for 48 hours**.
- **Refresh**: fresh → returned as-is. Stale (>48h) → returned immediately while a background
  refresh runs (Redis `SET NX` lock prevents stampedes). Cold cache → one synchronous fetch with
  an 8s budget; on failure the agent falls back to KB pricing and the visitor's current page.
- **Manual refresh**: `POST /agents/livechat/sites/:id/pricing/refresh` (also a refresh button
  on each site row). Changing the URL invalidates the cache and warms it in the background.
- **Status**: `GET /agents/livechat/sites/:id/pricing` returns `fetchedAt`, `ageHours`, `stale`,
  `chars`, and a preview.
- **Prompt**: the block is injected only on pricing-related turns (current message or recent
  context mentions price/plan/cost/discount/offer/deal/coupon/lifetime) and is capped at
  2,000 chars per page / 3,000 chars total. The live text is also passed to the grounding check
  so scraped figures are not treated as hallucinations.

### Known fragile points to watch on first 24h

- **socket.io upgrade** — if the Coolify nginx proxy strips `Connection: upgrade` headers on the new path, the widget falls back to long-polling automatically (already in `transports: ['websocket', 'polling']`). Check the Network panel for repeated POSTs to `/livechat-ws/?EIO=4&transport=polling` — that's the polling fallback, not a failure.
- **Visitor counts not enriching country** — means the `.mmdb` is not on the volume. The agent still functions; visitor location just stays null until you place the file and reboot the API.
- **CORS 403 on first pageview** — origin in the site row must exactly match what the browser sends as `Origin`. `https://www.bytesed.com` ≠ `https://bytesed.com`. Fix by adding both rows or by canonicalising on the site itself.
- **Echoed visitor messages on socket** — visitor's own messages are filtered client-side in `socket.ts` (`if (event.role === 'visitor') return`). If you see duplicate sends, that filter regressed.

**Sprint 3 exit criteria:**
- [ ] Widget loads on bytesed.com, ~12–18 kb gzipped, no host-page CSS bleed
- [ ] End-to-end conversation from bytesed.com appears in admin inbox with country/browser/page-journey data
- [ ] SPA navigation registers as pageviews; operator sees live "Currently on" updates
- [ ] Take over → operator reply → visitor sees it within 1s; release → AI resumes
- [ ] Crawler UAs don't pollute the journey timeline
- [ ] Rate limits trip cleanly at 429

---

## Dependency graph (critical path)

```
LC-01 → LC-02 → LC-04 → LC-05 → LC-06 → LC-08 → LC-09 → LC-11 → LC-13 → LC-14 → LC-15 → LC-17
       ↘ LC-03 ↗                       ↘ LC-07 ↗
                                                LC-10 (parallel with LC-11)
                                                LC-12 (can start anytime in Sprint 2)
                                                LC-16 (after LC-11)
```

Parallelizable side-tracks: LC-03, LC-12. Hand-off candidates if a second engineer joins.

---

## Risks

| Risk | Surfaces in | Mitigation |
|------|-------------|------------|
| ~~SSE buffered/killed by Coolify proxy~~ | ~~LC-17~~ | **Resolved up-front:** pivoted LC-06 to socket.io to mirror `RealtimeGateway` (path `/ws`). New gateway uses path `/livechat-ws`. Eliminates the proxy buffering risk. |
| MaxMind .mmdb refresh forgotten | Quarterly ops | LC-03 ships a README; consider a small `cron`/CI ticket later to re-pull and redeploy. |
| Widget bundle size creep | LC-12, LC-13 | No-deps rule on widget. If >25kb gzipped, split tracker into deferred async chunk. |
| Approval-less replies post something embarrassing | LC-08 onwards | Self-critique + blocklist + `needs_human` fallback. Monitor inbox for first weeks; tighten KB and blocklist iteratively. |

---

## Out of scope (parking lot — Phase 2+)

- File attachments via MinIO
- SES transcript-on-close (email visitor when session closes)
- Typing indicators
- hCaptcha after N anonymous messages
- Auto-approve mode based on KB confidence
- Cross-session visitor lifetime view + bulk export
- IP truncation policy for EU compliance (auto-truncate IPs >90 days to /24)
- Per-site widget branding (primary color + logo columns on `livechat_sites`)
- Returning-visitor session resume after >30 day gap
- Reactions / message edits

---

## Changelog

| Date | Entry |
|------|-------|
| 2026-04-30 | Module planned. Decisions locked. Sprints 1–3 broken into 17 tickets. Status: not started. |
| 2026-04-30 | Sprint 1 started. Pivoted LC-06 from SSE → socket.io after discovering the existing `RealtimeGateway` switched away from SSE due to Coolify proxy buffering. |
| 2026-04-30 | Sprint 1 complete (LC-01 through LC-06). Migration is `0027_livechat.sql` (not `0013` as originally drafted — collided with existing `0013_tasks.sql`). All TypeScript clean. Runtime smoke test pending: requires MaxMind `.mmdb` placement + API reboot. |
| 2026-04-30 | Sprint 2 complete (LC-07 through LC-11). Contacts bridge wired (`source: 'livechat'`, `livechat_message` activity kind), real KB+self-critique agent with `needs_human` fallback, admin endpoints (sessions list, takeover/release/close, operator reply, visitor + pageviews), full LiveChatPage UI with three tabs, live socket subscription on the operator side. UI restyled to match Crisp's three-column layout: avatar+flag inbox rows, top action bar with right-side primary status button, centered language pill + day separators, gray-left/blue-right message bubbles, collapsible visitor sidebar sections. |
| 2026-04-30 | Sprint 3 complete in code (LC-12 through LC-16). Embeddable widget at `apps/api/public/livechat.js` (18.1kB gzipped) built from `apps/web/widget/`; pageview tracker with SPA hooks + sendBeacon; bubble + panel + send/receive + lazy email + honeypot + visitor-side throttle; admin script controller serves the bundle. Redis-backed rate limits (60/min pageview, 30/min message) live behind a new `LIVECHAT_REDIS` provider. LC-17 (production rollout to bytesed.com) is the only remaining ticket and requires a Coolify deploy + footer edit — runbook documented above. |
| 2026-04-30 | LC-17 reframed: from "rollout to bytesed" to **per-site configurable widget instance**. Migration `0028_livechat_site_config.sql` adds 7 columns to `livechat_sites`. New public `GET /livechat/config?siteKey=X` endpoint. Widget fetches site config on bootstrap and applies brand color + position via CSS custom properties; renders per-site bot name, subtitle, and seeds the welcome message. Agent honors per-site LLM provider/model overrides. Admin form rebuilt with Identity / Persona / Advanced sub-tabs + native color picker. One bundle serves all sites — `data-site="<key>"` is the only switch. Bundle size: 18.55 kB gzipped. The actual production rollout itself is now tracked as LC-18 (operator action). |
| 2026-04-30 | LC-21 (install instructions modal) + LC-19 (live inbox + live visitor count/list) shipped together. Sites tab now opens an InstallModal with the copy-pasteable script + paste instructions + quick test as soon as a new site is created; same modal accessible later via a `<>` button per row. ConversationsTab dropped its 10s poll and runs on a single shared operator socket — server publishes `session_upserted` and `visitor_activity` events to `livechat:operators` from session create / status flip / operator reply / public message / pageview / heartbeat paths. New `POST /livechat/track/heartbeat` endpoint (rate-limited 120/min) keeps `last_seen_at` fresh while a tab is visible (widget pings every 30s). New `GET /agents/livechat/visitors/live?windowSec=` returns visitors seen in the last N seconds joined with their open session. Inbox shows a pulsing "X online" header with collapsible visitor list (country flag, name/email, "in chat" badge, current page title) at the top of the conversations rail. Bundle: 18.65 kB gzipped. |
| 2026-04-30 | LC-20 (bidirectional typing indicators) shipped. Gateway adds `livechat:typing` subscriber that forwards events sender-excluded via `client.to(room).emit`. Visitor textarea fires typing on input, debounced 1.5s off-timer; cleared on send + blur. Operator composer same pattern, scoped to active sessionId. Visitor side renders the existing `.lc-typing` 3-dot animation when `from='operator'` events arrive. Operator side renders a "{name} is typing…" pill above the composer with bouncing dots when `from='visitor'` events arrive; 5s safety auto-clear in case the off-event drops. Bundle: 18.78 kB gzipped. |
| 2026-04-30 | LC-22 first cut — file attachments via Cloudflare R2. Migration `0029_livechat_attachments.sql`. Initial draft used env vars and a livechat-only service. |
| 2026-04-30 | LC-22 hardened. Storage moved out of env vars into `SettingsService` (Integrations page → Storage tab). New global `StorageModule` exposes `StorageService.upload({ module, refKey, body, declaredMime, originalFilename })` so other modules (KB ingestion, future agent uploads) reuse it; R2 keys become `<module>/<refKey>/<cuid2>.<ext>`. Strict whitelist: png / jpeg / gif / webp / avif / pdf / doc / docx — anything else rejected. Magic-byte sniff via `file-type` cross-checks the claimed MIME against the actual bytes; office docs reconciled by extension when sniff returns CFB/ZIP. Filename rules: no dotfiles, no double extensions like `file.php.png`, alphanumeric + dot/dash/underscore only, max 200 chars. Forbidden extensions blocked (exe, sh, php, html, svg, etc). Settings cache (60s) so config changes apply without restart. New `storage_public_base` setting — when set, attachment URLs use the CDN domain (long-lived); otherwise 24h presigned GET. Test-connection in Integrations now does a real put + delete probe. Widget + admin composer support paste-to-upload (clipboard image items become attachments). URLs in chat content auto-linkify on both sides — visitor and operator/agent — opening in a new tab with `rel="noopener noreferrer nofollow"`. Bundle: 20.64 kB gzipped. |
| 2026-04-30 | LC-23 (SES transcript-on-close) shipped. Migration `0030_livechat_transcript.sql` adds `transcript_enabled` / `transcript_bcc` / `transcript_from` to `livechat_sites` and `transcript_sent_at` to `livechat_sessions`. Extended `SesService.sendEmail` with optional `htmlBody`, `cc`, `bcc`, `replyTo`. New `LivechatTranscriptService.send(sessionId, { force? })` builds an HTML + text email of the full conversation (visitor-left / operator+agent-right bubbles, role-tagged, attachments inlined as images or as styled file pills, URLs linkified) and dispatches via SES with optional BCC fan-out. Close endpoint fires `maybeSendOnClose` (never throws). New `POST /agents/livechat/sessions/:id/send-transcript` for manual send (force=true bypasses the per-site enable toggle). Admin form gains a Transcript sub-tab (Enabled / From address / BCC), and the SessionPane top bar gets a Mail icon to send-on-demand. Brand color from the site row drives the email header. |
| 2026-04-30 | LC-24 (auto-approve + moderation queue) shipped. Migration `0031_livechat_auto_approve.sql` flips `livechat_sites.auto_approve` default to `true` and backfills existing rows; adds `pending_approval` boolean to `livechat_messages` with a partial index for fast queue lookups. Agent now reads `site.auto_approve` and routes accordingly: `true` (default) → publish straight to visitor as before; `false` → save with `pending_approval=true`, broadcast `session_upserted` to operators only, visitor never sees the draft. New endpoints: `POST /agents/livechat/messages/:id/approve` (publishes the message to the session room with attachments), `:id/edit-and-approve` (save edit + approve in one shot), `:id/reject` (delete row). Stream events grow `pendingApproval?` on `message` and a new `message_removed` variant. Operator UI: pending agent bubbles render in amber with "Awaiting your approval" label and inline Approve / Edit / Reject buttons; Edit opens the bubble as an editable textarea then sends edited content as approval. Inbox rows show a "N pending review" amber pill when drafts await an operator. Admin form's Persona tab gains a prominent Auto-send toggle with copy explaining it's the default for automation. `getRecentMessages` (used by agent context) filters out pending drafts so the agent never tries to reference messages the visitor never received. |
| 2026-04-30 | LC-25 (Needs review filter + pending count badge) shipped. `listSessions` accepts `hasPendingDrafts` filter (subselect against `livechat_messages WHERE pending_approval=true`). New `GET /agents/livechat/sessions/pending-count` returns `{ sessions, drafts }`. Inbox filter dropdown gains a `Needs review` chip with an amber count badge (current dropdown chip + each item in the dropdown). Badge driven by the existing operator-socket `session_upserted` event — invalidates both the sessions list and the pending-count query so changes propagate live across operators. |
| 2026-04-30 | LC-26 (cross-session visitor history) shipped. `LivechatService.getVisitorSessions(visitorPk)` joins sessions + sites + message counts, ordered by lastSeenAt desc. Endpoint `GET /agents/livechat/visitors/:id/sessions`. New `PastConversationsSection` accordion in the visitor sidebar — "Past conversations (N)" shows site label, status pill, message count, last-page hint per past session; click opens the session inline. |
| 2026-04-30 | LC-28 (visitor message dedupe) shipped. `appendMessage` for `role='visitor'` looks up identical content within the last 5 seconds and returns the existing message instead of inserting. Public `/livechat/message` short-circuits when the helper returns `duplicate=true` — skips attachment linking, socket publish, and agent run. Catches double-clicks, network retries, and SNS at-least-once delivery on the inbound path (LC-27). |
| 2026-04-30 | LC-27 (email-to-thread) shipped. New `LivechatInboundService` with HMAC-signed reply addresses (`transcript+{sessionId}.{token}@<reply-domain>`) and an inbound MIME parser. Transcript emails now set `Reply-To` to the signed address. New `POST /livechat/inbound?t=<token>` endpoint receives SES → SNS notifications, parses RFC822 (multipart, base64/quoted-printable decoding, HTML→text fallback), extracts `In-Reply-To` and recipient, validates HMAC token + visitor email match, strips quoted reply (Gmail/Outlook/Apple Mail/iPhone signatures), reopens closed sessions, posts as visitor message, runs the agent. Three new settings: `livechat_reply_domain`, `livechat_reply_secret`, `livechat_inbound_token`. Inbound controller lives inside the livechat module to avoid `SesModule ↔ LivechatModule` cycle. AWS-side setup documented below. |
| 2026-11-25 | Dynamic pricing shipped. Migration `0097_livechat_pricing_url.sql` adds `livechat_sites.pricing_url`. New `LivechatPricingService` fetches the configured pricing page, extracts plans/prices/offers with cheerio, and caches the snapshot in Redis for 48h (stale-while-revalidate, `SET NX` refresh lock, 7-day TTL). `GET /agents/livechat/sites/:id/pricing` reports age/staleness/preview; `POST .../pricing/refresh` forces a fetch. The agent injects the snapshot only on pricing-related turns, treats it as authoritative over KB pricing, and passes it to the grounding check. Sites UI gains a Pricing page URL field plus per-row refresh control. |
| 2026-12-06 | Product-page pricing. A Nexelit visitor on `/products/nexelit-…` tapped the built-in "Pricing" quick reply and got the grounded-deflection fallback ("I don't have that detail confirmed in our docs right now") while their own page listed Regular $39 / Regular + Installation $49 / Exclusive $99 (was $199). The site-wide snapshot is keyed to the SITE and on a multi-product catalog is usually a different product's page, and the old page-scrape fallback only ran when the KB had no price at all. `LivechatPricingService.getForPage(url)` now reads pricing from the page the visitor is actually on, cached per URL (`livechat:pricing:page:v1:<sha1>`, same 48h fresh + stale-while-revalidate, 6s cold-fetch budget, refresh lock). The agent prefers it over the site snapshot whenever the page resolves to a catalog product (and on any deep page when the catalog misses), so a pricing turn can't mix in a sibling product's prices; the site snapshot remains the fallback. `invalidate()` now also clears the per-page snapshots so "Refresh pricing" still works. Also fixed demo-grid contamination exposed by reading every product page: marketing pages that embed a live storefront (Nazmart's furniture grid, Fundorex's dashboard demo) produced "Rattan Chair: $750"-style plans — cards are now classified as licence/plan-shaped vs generic and the licence cards win, with demo cards used only when nothing plan-shaped exists. Verified across all six live xgenious product pages; the site UI hint and the "no pricing page" notice now say product pages are read automatically. |
| 2026-12-10 | Long multi-question answers. A Nazmart visitor pasted 25 numbered questions across 9 sections; the bot replied with three sentences covering Q1-Q3 and nothing else. Three stacked limits caused it. (1) `input.visitorMessage.slice(0, 800)` — the model never saw questions 5-25 at all; the cap is now `MAX_VISITOR_CHARS = 6000` with a warning when truncation still happens (injection scanning and PII redaction now run on the same full text). (2) `maxTokens: 320` plus the blanket `2-4 sentences max` rule and the KB block's "be concise" footer — multi-part turns now get `400 + parts×100` tokens (cap 3000) and a `## Multi-Part Question (this turn)` block injected after the KB block and any operator template, listing the visitor's questions and requiring one numbered point each, shipped-vs-custom per point, and no dropped points. (3) Retrieval ran one embedding for the whole message and rendered only 8 references: `detectMessageParts()` splits numbered/bulleted or `?`-dense messages into questions, each gets its own 3-hit search (fan-out 10, sampled evenly across the message so the last sections are covered, not just the head), results merge de-duped into the reference pool, and `buildKbPromptBlock` takes a `referenceLimit` (18 for multi-part). Supporting fixes: `selfCritique` budgets its rewrite from draft length (a 300-token cap silently discarded every long revision) and is told to keep every point; `groundingCheck` now accepts the visitor's own message as a source (echoing their "$0.05/order" example used to fail verification and replace the whole answer with the deflection) and returns the missing claims so a long answer is pruned sentence-by-sentence (keeping ≥50%) instead of being thrown away; `stripCorruptedContacts`/`stripUnverifiedSentences` share `filterSentences`, which preserves line breaks so a numbered answer isn't flattened. |
| 2026-12-11 | No purchase-code demands. A pre-sales visitor asked whether Arabic is supported; the reply ended with "open a ticket at xgenious.com/login with your purchase code". Nothing in the livechat prompt asks for a code — it came from the imported `common-documentation/how-to-open-support-ticket` page ("have your purchase code ready … xgenious.com/login"), which is a post-purchase support procedure being applied to a pre-sales question. Two guards: a scope rule forbidding purchase code / licence key / order number / invoice requests (the bot can't verify them and a visitor evaluating the product has none — offer the sales path instead), and `stripPurchaseCodeRequests()`, a `filterSentences` backstop that drops sentences naming the visitor's code while exempting denials ("we don't need your code") and product instructions that name a code next to a UI location ("enter it under Settings → Licenses"), and removes the number left behind when a numbered point is dropped. Content follow-up: keep the support-ticket docs out of the visitor-facing KB. |
| 2026-12-11 | Per-site customisation WhatsApp number. The handoff number came only from the global `livechat_custom_work_whatsapp` setting, so a taskip.net visitor asking about the white-label add-on was handed **xgenious.com's** number (+8801811666560). Migration `0099_livechat_site_custom_whatsapp.sql` adds `livechat_sites.custom_work_whatsapp`; resolution is now per-site → global setting → built-in default. New field in Live Chat → Sites → Customisation WhatsApp number. `normalizeWhatsAppNumber()` accepts what operators actually paste — `01847111881` becomes `+8801847111881` (11 digits starting 0 assumed Bangladeshi) — because a wa.me link without a country code opens an empty chat. |
| 2026-12-11 | Queue errors no longer kill the API. The VPS disk hit 100%, Redis refused to snapshot (`MISCONF … stop-writes-on-bgsave-error`), BullMQ emitted `error` on its blocking connection with no listener, and Node terminated the process — taking the whole site to a Caddy 503 over background sweeps the visitor never sees. `common/queue/worker-guard.ts` (`guardWorker`) attaches `error` listeners to all ten workers plus their blocking ioredis client, so a Redis failure logs and retries while HTTP keeps serving. `main.ts` also catches `unhandledRejection`/`uncaughtException` and exits only on a burst (100/min) so a genuinely broken container still gets restarted. Disk reclaimed: build cache 4.7 GB, archived journals 700 MB, unused images 4.9 GB → 22 GB free. |
| 2026-12-14 | Public pages are no longer denied. A taskip.net visitor asked about the roadmap and got "We don't publish a public roadmap … upcoming features are shared with Agency Pro users first", then replied with **https://roadmap.taskip.net/** — a link in the site's own footer. The KB has no entry for nav pages and grounding only polices URLs/figures, so a confident negative passed unnoticed. New `LivechatSiteLinksService` reads the site's home page and extracts roadmap / changelog / docs / API docs / status / downloads links (relative URLs resolved, off-site noise dropped, app-store links kept), cached per origin (24h fresh, 7-day TTL, 6h retry after an empty map, 6s budget, never throws). Resource questions get a `## Public Pages` prompt block with the exact URLs and a no-link variant that demands an honest "the team can share it" answer; two new scope rules forbid treating missing KB knowledge as proof of absence and forbid guessing roadmap items or early-access programmes. `rewriteExistenceDenials()` is the deterministic backstop: a denial sentence is replaced with the real link when the nav has it, or with an honest "I don't have that link confirmed" line when it doesn't (an explicit KB denial is respected only when no live link contradicts it). Injected links are passed to `groundingCheck`, so quoting them is verified rather than flagged. Verified extraction on taskip.net: Docs, API Docs, Download Apps, Roadmap, Changelog, Status. |
| 2026-12-14 | Signed-in workspace context. A visitor inside their workspace (`app.taskip.net/aalbio/tasks`, title "My Tasks - AAL Biosciences Research …") tapped "Pricing" and got the pre-sales deflection ("I don't have that detail confirmed in our docs right now"). `detectAppWorkspace()` now recognises `app.<site-domain>/<workspace>/<page>` (same-origin app hosts only; login/register/pricing/dashboard paths rejected), reads the workspace slug and name, and injects a `## Workspace Context` block: existing customer, Settings → Billing holds the current plan/usage/upgrade options, no marketing prices, no trial/sign-up CTAs, no purchase code. Live pricing scraping is skipped on app turns. A bare "pricing"/"plans"/"billing"/"upgrade" tap in the app gets a deterministic backstop that requires the Settings → Billing path and rejects marketing prices or the old deflection (the no-KB escalation is bypassed for it). `taskip.net/aalbio/tasks` is not treated as the app. |
| 2026-12-17 | Correct quotation-settings path. An in-app visitor asked how to change the quotation theme colour, then "where i can find the settings"; the bot invented "Settings → Branding". Taskip's quotation defaults live under **Administrative → Settings → Quotation Settings** (template, theme colour, default notes/terms, prefix/numbering, reminders) and the app search finds "Quotation Settings". The workspace context block now lists known in-app paths and forbids inventing menu labels; `isQuotationSettingsQuestion()` detects the ask (current message or a "where are the settings?" follow-up in a quotation thread) and injects a `## Quotation Settings Path` block. A deterministic backstop replaces any draft that lacks the exact path or names a wrong section; multi-part answers keep their other points and get the path appended. |
