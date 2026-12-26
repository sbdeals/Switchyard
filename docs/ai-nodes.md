# Connect a service to an AI model

An AI node represents an existing model server. Your service calls the server
directly. Switchyard checks model discovery and prepares service variables.

1. In Workspace, choose **Add app → Connect AI** in Simple or **Add AI Node**
   on the Pro canvas. You can also right-click an empty spot on the canvas to
   place the node there. Check the project and environment.
2. The [dialog](images/dx-add-ai-node-progressive.png) reveals one choice at
   a time. Choose **Cloud / ChatGPT & Hosted**
   and pick a provider, or **Self-Hosted / Local AI** and pick a runtime such
   as Ollama, LM Studio, vLLM or MLX.
3. Check the default model ID and server address. **Advanced options** is
   collapsed by default. Open it to change the name, API protocol or fallback
   model, set a hosted endpoint or add a local API key. For llama.cpp, use
   **OpenAI-compatible**. Use HTTPS for hosted providers and put credentials
   in the separate **API key** field. OpenAI / ChatGPT needs an OpenAI API
   key. Gemini needs a trusted OpenAI-compatible `/v1` gateway.
4. Choose **Connect** to save the node and check for models. If discovery
   finds a different model, select it and choose **Save changes**.
   **Test Connection & Refresh Models** checks again on demand.
5. Under **Wire to Service**, pick an application or Compose service. Include
   the stored key only if you trust that service with the credential. Choose
   **Preview variables**, review the additions and updates, then **Apply variables**.
6. Use the service's [pending changes](pending-changes.md) controls to deploy.
   For Compose, make sure the Compose file passes the variables to the containers
   that need them. Saving variables alone leaves running containers unchanged.

Owners and admins can also use a saved node to
[draft an automation](../dashboard/AGENT_RUNTIME.md#drafting-automations)
without wiring it to a service.

## Plan hardware and privacy

Open **Stacks & AI → Plan your AI setup** or search **More tools** for
**[Local AI catalog](images/dx-local-ai-prosumer.png)**. Each of the 17
entries has a hardware badge.
**Your hardware** filters the six chat model presets. The other 11 entries
cover memory savings, fine-tuning, routing, voice and computer control.
Selecting an entry leaves installation and runtime settings to you.

For example, **8GB Laptop** suggests **Loyal 6GB**. It needs a patched
llama.cpp runtime and extra memory for the conversation. Check available
memory before loading the model. The optional TurboQuant setting records a
plan. Enable it separately on a compatible server.

The optional **Privacy goal** records your intent. The endpoint and any
forwarding or fallbacks determine where your data goes.

| Goal | What to check |
| --- | --- |
| **100% Local / Self-Hosted** | To keep data on one device, run every component there and disable forwarding, external logs and cloud fallbacks. A self-hosted peer still receives requests. |
| **Verified Hardware TEE Confidential Cloud** | Verify the enclave attestation for your endpoint independently. Switchyard cannot verify it. |
| **Policy Zero-Retention Cloud** | Check the provider's terms for your model and account, including logs and retention exceptions. This tier relies on the provider's promise without a hardware guarantee. |

For a chat model, choose **Review in workspace** to start a separate
connection without changing the stack. In **Add AI Node**, the same planner
opens from **Choose hardware & privacy** under the local runtime picker or
in a hosted provider's **Advanced options**. Select **Use in connection** to
apply the plan. Changing the model or goal replaces the connection fields
and clears any typed key. Check the suggested local address and loaded model
ID. Cloud plans open **Advanced options** for the required HTTPS address.

In **Compute Router → Policy preview**, choose **Compare a privacy goal and
AI hardware**. Only the goal filters the preview. Local limits it to
self-hosted workers, which can include another machine. The router declines
both cloud goals because workers lack verified attestation or retention
evidence. Private and restricted PII data always require local workers.

## Check connectivity

Use a URL reachable from both the dashboard and the deployed service. A
successful check measures the dashboard's path to the model list. It does
not test inference or connectivity from the service container.

| Server | Example endpoint |
| --- | --- |
| Ollama on a Docker Desktop host | `http://host.docker.internal:11434` |
| Ollama on a Tailscale peer | `http://mac-mini.tailnet.ts.net:11434` |
| vLLM | `http://host.docker.internal:8000/v1` |
| LM Studio | `http://host.docker.internal:1234/v1` |
| OpenAI-compatible cloud | `https://api.openai.com/v1` |
| Anthropic-compatible cloud | `https://api.anthropic.com` |

Inside a container, `localhost` refers to that container. If the Docker host
alias does not resolve, use a reachable private address or a shared network's
service name. Check the model server's listening address, firewall and tailnet
permissions. HTTP sends credentials without transport encryption.

**Online** means discovery returned the configured default. **Degraded** means
the list was empty or lacked that model. **Offline** includes failed
authentication, timeouts and invalid responses. Checks take up to six seconds.
On an active canvas, users with edit access refresh up to two stale nodes per
workspace poll, with at least two minutes between automatic checks per node.

## What wiring saves

Each service has one Switchyard AI connection. The preview identifies each
variable as added, updated or unchanged. If the service variables or proposed
values change after review, preview them again.

| Variable | Value |
| --- | --- |
| `SWITCHYARD_AI_BASE_URL` | Native root for Ollama and Anthropic, OpenAI-compatible base ending in `/v1` otherwise |
| `SWITCHYARD_AI_MODEL` | Default model ID |
| `SWITCHYARD_AI_PROVIDER` | Provider type |
| `SWITCHYARD_AI_FALLBACK_MODEL` | Optional fallback ID for application code that handles retries |
| `OPENAI_BASE_URL` | OpenAI-compatible base, including Ollama's `/v1` interface |
| `ANTHROPIC_BASE_URL` | Anthropic providers use this root in place of the OpenAI variable |
| `SWITCHYARD_AI_API_KEY` and the provider SDK key | Opt-in only. The SDK variable is `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` |

Canvas edges record explicit wiring. Editing a node or manually editing a
service does not resynchronize them. Rewire to copy changes. Unlisted variables
stay intact, including any former fallback model or credentials. Remove those
in **Variables** when no longer needed. Deleting a node removes its stored
configuration and edges. It leaves the service variables in place.

## Access and storage

Switchyard checks the current Dokploy session, project and environment on
every request. Owners, admins and editors can manage, probe and wire nodes.
Members and viewers can read visible nodes. The key is write-only. Leaving
it blank preserves it. To change the endpoint or provider, clear or replace the key.

Node records use the dashboard data volume under `/app/data/ai-nodes`
(`dashboard/data/ai-nodes` in development). Set `SWITCHYARD_AI_NODES_DIR`
to override this directory. Like pending changes, this store supports a single
dashboard writer. Back up the data volume and keep `SWITCHYARD_SESSION_SECRET`
stable. Switchyard uses it to encrypt node keys and the service-specific copies.
Variables shows a revision marker for each saved key. Leave the marker in
place to preserve the key or remove the variable to disconnect it. After rotating this secret, replace node keys
and rewire affected services.

When you include a key, Switchyard supplies its value to Dokploy for the target
service's runtime environment. Anyone with access to that environment can
use it. The encrypted reference is bound to that service and endpoint.
To rotate a provider key, update the node, rewire each service with the key
option selected, deploy the changes and revoke the old credential.
