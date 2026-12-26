# Call Agent Studio

Open **Calls** in the dashboard or go to `/calls`. You can design an intake flow and try it in the browser with no phone number, microphone, model or API key. The simulator uses the same routing rules as the server. Connecting a phone system is a separate step.

![Call Agent Studio showing an HVAC intake, a highlighted capture step and the simulator asking for the caller’s name](images/call-agent-studio.png)

## Try a dispatch call

1. Choose **Plumber & HVAC dispatch**. Other presets cover clinic intake, restaurant reservations and catering, and a CPA receptionist. Choose the custom preset to start with a general receptionist.
2. Open **Greeting & persona**. Change the greeting to your business name. The simulator uses predictable prompts. For audio intake, a local language model can rephrase the next question in the saved persona.
3. Set **Business hours**, including the time zone, open days and after-hours route. An overnight shift belongs to the day it starts. Choose callback, voicemail or on-call transfer.
4. Use **Capture fields** to choose required information, change labels and move questions up. A caller can supply custom answers such as `Boiler model: Horizon`. Separate multiple labelled answers with semicolons. Under **Escalation rules**, choose urgent phrases, frustrated callers, VIP transfers and voicemail fallback.
5. In **Call simulator**, select **My water heater is leaking.** The flow highlights the next step. Try the burst pipe example to trigger an escalation, then toggle **After hours** to see how the same conversation routes. Use **Reset** to start over.
6. **Save agent** stores a reusable flow. **Save call to board** sends the current draft and caller messages to the dashboard, which recomputes the ticket. Simulated calls have their own source label. Saving an agent alone never connects a phone line.

## Work the call board

**Live call board** refreshes every 15 seconds while the page is visible. **New missed** and **New escalations** show the tickets that need attention. One call may appear in both filters. These alerts appear in the Studio. Search by agent or filter by source and disposition.

Open a ticket to read the captured fields and masked transcript. Change the disposition to **Callback Scheduled**, **Dispatched** or **Resolved**, then choose **Save disposition**. This removes the new-call alert. Set it back to **New** to reopen. **Hide caller details** conceals fields and transcripts on the current screen. Deleting an agent keeps its historical tickets.

| Active organization role | Access |
| --- | --- |
| Owner or admin | Design, simulate, save and delete agents and calls, update dispositions and check local services |
| Member | Preview drafts, simulate locally and read masked tickets |
| Unknown, blocked or signed out | No Studio data |

The board belongs to the active Dokploy organization across its projects. Each browser request checks the current membership and the `X-Switchyard-Call-Org` value from the rendered page. Reload after switching organizations. The dashboard checks same-origin evidence on writes. The signed relay endpoint uses separate authentication.

## Protect the records

Keep test messages fictional. The simulator holds unmasked drafts in the tab, and you can turn off **Mask personal details** for the preview. Saved contacts and recognizable sensitive details are masked before storage. The board has no unmask operation. Keep callback numbers and recordings in your authorized phone system if your team needs them. Free-text detection is heuristic. Avoid collecting credentials, card numbers and sensitive medical or tax details.

The server encrypts agents, calls and replay records with AES-256-GCM. Each agent and call collection is bound to its Dokploy server and organization. Use one persistent local volume shared by all dashboard workers. The managed container uses `/app/data/calls`. A source checkout defaults to `.switchyard/calls` unless `SWITCHYARD_AGENT_KEY_FILE` is set, in which case the calls directory sits beside that file. Set `SWITCHYARD_CALL_DATA_DIR` to override the directory.

Set a strong, stable `SWITCHYARD_CALL_ENCRYPTION_SECRET` before saving the first record. By default the key is derived from `SWITCHYARD_SESSION_SECRET`. Changing the active secret makes previous files unreadable. Back up the directory and protect the secret separately. Keep `DOKPLOY_URL` stable. Each organization can have up to 100 agents. The board retains the newest 500 calls or about 8 MiB, whichever comes first. A crashed writer can leave a lock directory. Stop all writers and back up the data before removing a confirmed stale `.lock` directory.

## Connect a phone system

The Studio accepts **one signed intake per call** from a trusted relay. The relay handles the live phone connection, gathers earlier turns, and carries out the returned transfer or recording instruction. Switchyard does not run a SIP registrar or stream a live microphone. A direct initial Twilio webhook lacks the required signed freshness fields.

1. Save an agent and open **Local voice** or **Voice setup**. Copy `SWITCHYARD_CALL_ORG_ID` and `SWITCHYARD_CALL_AGENT_ID` from the dialog into the **dashboard server** environment. The server selects one destination. Request data cannot change it.
2. To allow transfers, set `SWITCHYARD_CALL_TRANSFER_NUMBER` to an E.164 number, including the leading `+`. Without a valid destination, the board flags an attempted escalation for follow-up and may request voicemail.
3. Configure the relay credentials described below. See [the environment template](../dashboard/.env.example). For a source deployment use `dashboard/.env.local`. For a self-managed container pass the variables to the dashboard process at runtime. The managed CLI container does not automatically forward arbitrary shell variables. Restart the dashboard after changing settings.
4. Send a server-side HTTPS POST to `/api/call-agent/webhook` with no query string, session cookie, browser origin or Server Action headers. Limit access to your relay and disable request-body logging. Keep both clocks synchronized.

Use a fresh, unpredictable nonce of 8–128 letters, digits, underscores or hyphens and a ten-digit Unix timestamp in seconds. The server accepts up to five minutes of clock skew. Once authenticated, the nonce and call ID are reserved for ten minutes per provider, even if routing fails. Check the board before handling an uncertain delivery. Invalid signatures and replays return 401, a local-only agent rejects Twilio with 403, and unavailable routing returns 503.

### Local SIP and voice

Keep **Require local SIP intake** enabled. Set a unique random `SWITCHYARD_SIP_SECRET` on the dashboard and your private relay. The relay sends UTF-8 `application/json` up to 768 KiB. Include a unique `callSid` of 1–128 letters, digits or `._:@-`. Optional fields are `from` for caller ID, `missed` as a boolean, `utterances` for earlier caller messages, and either `utterance` for the last message or `audio` for base64 WAV data. Send at most 30 caller turns of 1,000 characters each.

For a text-only smoke test on an isolated test agent, set `DASHBOARD_ORIGIN` and `SWITCHYARD_SIP_SECRET` in the relay environment. Running this example creates one ticket.

```js
import { createHmac, randomUUID } from "node:crypto";

const timestamp = String(Math.floor(Date.now() / 1000));
const nonce = randomUUID();
const body = JSON.stringify({ callSid: randomUUID(), utterance: "My water heater is leaking." });
const signature = createHmac("sha256", process.env.SWITCHYARD_SIP_SECRET)
  .update(`${timestamp}.${nonce}.${body}`).digest("base64");
const response = await fetch(new URL("/api/call-agent/webhook", process.env.DASHBOARD_ORIGIN), {
  method: "POST", redirect: "error", body,
  headers: {
    "Content-Type": "application/json",
    "X-SIP-Timestamp": timestamp,
    "X-SIP-Nonce": nonce,
    "X-SIP-Signature": signature,
  },
});
console.log(response.status);
```

Sign the exact transmitted body. The JSON response contains `reply`, `voicemail`, an optional E.164 `transfer`, and optional base64 WAV `audio`. Pass a single 16-bit PCM WAV stream, mono or stereo, 8–48 kHz and up to 512 KiB. Use 16 kHz mono for speech. The server strips WAV metadata and does not save the audio.

| Dashboard variable | Default | Local service contract |
| --- | --- | --- |
| `SWITCHYARD_WHISPER_URL` | `http://127.0.0.1:8080` | whisper.cpp, multipart POST to `/inference` returning JSON with `text` |
| `SWITCHYARD_OLLAMA_URL` | `http://127.0.0.1:11434` | Check the installed model at `/api/tags`, then POST to `/api/generate` |
| `SWITCHYARD_OLLAMA_MODEL` | `llama3.2` | Local model name with optional tag, default tag `latest` |
| `SWITCHYARD_PIPER_URL` | `http://127.0.0.1:5000` | [Piper HTTP server](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/API_HTTP.md) with `/health` and JSON POST to `/synthesize` returning WAV |

Run the services on hardware you control. Preload voices and models, [disable Ollama cloud features](https://docs.ollama.com/faq) and block outbound traffic from the relay and inference services for fully local operation. Loopback inside a container refers to the container itself. Use only HTTP(S) origins on loopback or a private IPv4 literal in `10/8`, `172.16/12` or `192.168/16`. The dashboard pins `localhost` to `127.0.0.1` and rejects other hostnames, credentials, paths, queries and redirects.

Select **Check local services** to test reachability. Only Whisper receives caller audio. Ollama gets the saved persona and next question. Routing and transfers stay deterministic. If transcription fails, the call is flagged. When generation or synthesis is unavailable, the relay gets a text response. Test all three stages on the target hardware before accepting live calls.

### Optional Twilio relay

Twilio can process caller data outside your network. Clear **Require local SIP intake**, apply the draft and save the agent only if you intend to use this integration.

Configure the fixed external HTTPS URL in `SWITCHYARD_TWILIO_WEBHOOK_URL` and the relay signing key in `SWITCHYARD_TWILIO_AUTH_TOKEN`. Have the relay validate incoming Twilio requests before constructing and signing a new form. Use `application/x-www-form-urlencoded` up to 128 KiB with each allowed field appearing only once.

- Require `CallSid` (the `CA` prefix and 32 hexadecimal digits), `Timestamp` and `Nonce`.
- Optionally include `From` (E.164 or `anonymous`), `SpeechResult`, `Utterances` (a JSON array of earlier caller messages) and `CallStatus`. Busy, failed, no-answer and canceled calls are flagged as missed.
- Compute `X-Twilio-Signature` as base64 HMAC-SHA1 over the configured URL followed by the decoded field names and values, sorted by field name and concatenated without separators. The response is escaped TwiML with a spoken reply and, when appropriate, a transfer or voicemail instruction.

See [the signed webhook fixtures](../dashboard/src/lib/call-agent/webhook.test.ts) for examples of both wire formats and failure cases.
