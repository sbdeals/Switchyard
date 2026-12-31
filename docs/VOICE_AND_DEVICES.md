# Voice and linked computers

[Linked computers](linked-computers.md) runs independently on Windows and macOS. Its signed-in user services persist pairing, distribute checks, synchronize project notes, transfer approved snapshots and recover read-only project copies after a disconnect. The [Docker and model drill](../scripts/ha/README.md) adds HTTP routing, synchronous PostgreSQL standby reads and failover for an explicitly enrolled text model. The temporary dashboard worker below is still used for the MLX model pilot.

The first target is a Windows laptop using a Mac for inference. A user should be able to interrupt a spoken request, change the target computer and see one result. If a machine drops, continue work that is safe to repeat. Keep an independently recoverable project copy for everything else.

## What works in the development checkout

**Settings → Voice** keeps one hands-free provider choice. The microphone button still dictates locally. The existing voice setup downloads the lightweight local speech package. When a local or approved paired model is available, **Self-hosted only** blocks Switchyard cloud inference, cloud coding helpers and paid live calls. It keeps the chosen peer pinned. A missing peer stops the request. Web access granted to tools and the behavior of an independently hosted model remain separate trust decisions.

| Hands-free choice | Where speech goes | What is available |
| --- | --- | --- |
| Switchyard (default) | Local speech recognition and playback. The selected brain receives text. | Existing Agent, conversation and permission checks. Use a supported subscription connection, a local model or an approved linked computer. |
| [GPT-Live](https://developers.openai.com/api/docs/guides/voice-webrtc) | Browser audio to OpenAI over WebRTC. | Conversation only. Uses an OpenAI API key. |
| [Gemini Live](https://aistudio.google.com/docs/live-api/ephemeral-tokens) | Browser audio to Google using a short-lived session token. | Conversation only. Uses a Google API key. |
| [AmphionLive](https://github.com/AmphionTeam/AmphionLive/blob/main/mac/README.md) | Browser audio to a separately operated local or tunneled Mac server. | Conversation only. Requires a compatible Q&A server and local connection. |

Native conversation sessions cannot operate tools or resume Agent history. Switching providers requires confirmation before sharing audio. Cloud calls reuse a matching saved API key or a separate voice key stored in the vault. A chat subscription login is never sent as an API key. [Eligible plan credits](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions) depend on the account. Native cloud calls stay disabled while a monthly limit is set because the existing ledger cannot meter them.

**Settings → Computer use → Linked computers** accepts a one-use code from a temporary SSH helper. The owner sees capacity, tests a split job, pauses sharing or unlinks. **Use model** separately confirms the computer and model that will receive conversation text, notes and tool results. Linking grants no desktop or file access. Each model must fit on one machine. Follow the [compute guide](compute-peer.md) for this pilot.

**Manual recovery** is also available. The [recovery guide](peer-backup.md) covers encrypted versions of approved completed snapshots, copying over SSH, digest verification and restore into a fresh directory. The storage peer needs no decryption key. Keep a separate recovery key available after loss of the source. The tools do not enable scheduled replication.

### Optional Mac voice test

Start a compatible [AmphionLive Mac server](https://github.com/AmphionTeam/AmphionLive/blob/main/mac/README.md) in Q&A mode on Mac loopback port 8080. Use the [MLX 4-bit checkpoint](https://huggingface.co/AmphionLive/AmphionLive-1.0-9B-MLX-4bit) as a test candidate. Verify weights, license and free memory before installation. A working MLX text server alone cannot handle this audio protocol.

For a Windows dashboard opened at `http://127.0.0.1`, run the following with a previously verified SSH alias on the computer running the browser.

```sh
ssh -N -o ExitOnForwardFailure=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -L 127.0.0.2:8080:127.0.0.1:8080 macmini
```

Select **AmphionLive** and start a call in Talk. The browser uses `ws://127.0.0.2:8080/ws/amphionlive` to keep dashboard cookies off the voice connection. For a dashboard on `localhost` or `[::1]`, use `127.0.0.1` as the first address in the forward instead. End the call and stop the tunnel with Ctrl+C.

## Evidence and limits

- A development dashboard test paired two Windows slots and four on a 64 GB M4 Pro Mac mini over trusted SSH. Both machines sorted parts of 24,576 integers. In a forced disconnect the completed part survived, one unfinished part retried and the combined result verified. General scheduling remains open.
- A Mac MLX model streamed an answer, selected the expected function in a readiness probe and answered through the Switchyard model relay with **Self-hosted only** enabled. The probe did not execute a privileged action. An initial request failed while the server was starting. After separating model availability from computer status, the cold retest passed. Compute was available during the roughly 36 seconds it took the model server to listen. This timing measures server startup, not speech latency.
- An encrypted disposable SQLite copy transferred once. A repeat skipped the identical version. After removal of the test source, the Mac recovered the expected row, passed the SQLite integrity check and matched the source SHA-256. Full application recovery with a powered-off source remains open.
- Browser tests used simulated audio and provider endpoints. No paid sessions, physical microphone benchmark or Mac speech model run took place. The voice pilot left the installed desktop unchanged. The persistent companion is installed separately.

## Delivery order and acceptance tests

1. **Fix the existing call first.** [#241](https://github.com/sbdeals/Switchyard/issues/241) now separates recognition, synthesis and playback errors, preserves the first word after an interruption and cancels obsolete audio. The earlier 3.3-second wait included only 142 ms until the first synthesis chunk once synthesis began. Measure the full path on Windows with cold and warm runs. Record speech end, transcript, first text, synthesis and audible playback. Browser timing marks estimate output. Use a real microphone and speakers to verify interruption, long pauses and two-sentence answers. Compare [Pipecat Smart Turn](https://docs.pipecat.ai/api-reference/server/utilities/turn-detection/smart-turn-overview) against the existing silence thresholds before adding a dependency.
2. **Make pairing survive a restart.** [#239](https://github.com/sbdeals/Switchyard/issues/239) now has a Windows and macOS companion. Linux and initial SSH provisioning remain separate. Approve a short code on both devices, persist individual identities and allow a user to cap CPU, memory and storage. Reconnect without a terminal. Test expired and replayed codes, sleep, restart, unlink and offline revocation. Preserve the separate availability checks for the computer and its model.
3. **Run useful jobs and protect the data.** Connect the existing [Compute Router](../dashboard/README.md#wire-bus-and-compute-routing) to the linked devices. Start with independent test files at one revision. Track assignment, expiry, completed results and a stable job ID. Run a real 2+4 split, interrupt a worker and return one report. Never retry a write whose outcome is unknown. In parallel, [#189](https://github.com/sbdeals/Switchyard/issues/189) should automatically copy approved, consistent snapshots after a successful backup test. Show one copy, last verified copy, exclusions, pending bytes and space used. Alert within a day of failure. With the source off, restore a project, query a known row and start the app using an independently held key.
4. **Connect calls to the same Agent.** For [#235](https://github.com/sbdeals/Switchyard/issues/235) and [#236](https://github.com/sbdeals/Switchyard/issues/236), route delegated work through the existing permission system and Activity. Bind each approval to device, action and revision. Keep NOCA desktop control, browser, terminal and compute grants independent. Test “check the desktop backup” followed by “I meant the laptop” during speech. Cancel stale work, preserve committed results and require the real confirmation card for writes. Reconnecting or handing off must never submit the action twice. Compare native providers and [open-cascade](https://github.com/egotv/open-cascade) on the same interruption and tool tests.
5. **Prove takeover without two writers.** Begin with read-only recovery and explicit promotion after the previous writer is fenced off. Surface changes since the last copy and conflicts on reconnect. For automatic database takeover, add consistent replication, a third independent vote and enforceable write leases. [Two Swarm managers need both online for quorum](https://docs.docker.com/engine/swarm/admin_guide/#maintain-the-quorum-of-managers). Test a network partition, simultaneous restart and a stale primary returning. Measure data loss and recovery time before claiming uninterrupted service.
