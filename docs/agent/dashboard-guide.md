# Agent

Owners and admins start in **Agent** by default. From **Simple** or **Pro**,
open **View settings** and choose **Agent** under [**Default view**](../dashboard-guide.md#choose-your-default-view).

Name your assistant, pick a model in **Brain**, then wake it up. This also starts
monitoring, scheduled backups and project network isolation. Opening the view
alone leaves those services off on a new installation.

## Model and permissions

Local and subscription models start with the full tool set and 90 steps per
turn. Expand **Model settings** to adjust the step count, tools, reasoning
and supported output limits, or preview the instructions sent to the model.
Local app hints are optional.

Choose when to ask for approval and which projects to share. The terminal
runs inside Agent's computer. A programming helper can run commands there
without further prompts once you approve its job. Your external clients keep
their own approval settings. See [other assistants](other-assistants.md).

Use **Memory** to opt in to saved notes. Deleting a conversation removes
its linked notes unless you choose to keep them. Existing backups and data
already sent to a provider are unaffected. In **Brain**, disconnecting a
host model leaves the original in Ollama. Deleting it is a separate action.

## Computer use

To work on a separate computer, start the [NVIDIA NOCA controller](https://docs.nvidia.com/noca/docs/how-it-works/controllers)
for the capability you need on that machine. Start with an isolated test
account. A terminal command can read or change anything that account can.

1. In **Settings → Computer use**, choose **Desktop**, **Browser** or **Terminal**.
2. Enter a device name, its HTTPS address, the controller token and the CA
   certificate in the form. Keep the token out of chat. Each connection is optional.
3. In **Talk**, ask the assistant to list the desktop windows, open a page or
   run a command. Review the device, action and model before approving.
   Window titles, accessibility text, page contents or command output may go
   to your selected model. Desktop observation currently returns text and
   geometry only. A subscription model can process that text off this computer.
4. A paired Windows desktop defaults to **Ask once per task**. **Allow this task**
   permits reading, clicking, scrolling, typing and pressing keys for that request.
   While the banner is visible, press **Esc** in any app or choose **Stop** to
   cancel. A new request needs a new approval. To review each step instead,
   select **Ask before every action** under **Settings → Computer use**.
   Browser and terminal connections still ask before each action.
5. Use **Disconnect** in the same section to revoke access. Disconnecting
   invalidates pending approvals. It cannot undo an action already performed.

The built-in terminal still runs inside Agent's own computer. Computer use
is available in direct conversations for both local and subscription models.
Scheduled tasks and external MCP clients cannot operate a connected computer.

If you paired a controller on this Windows PC, the installed app can start
it when you sign in. It runs while Switchyard is open, including in the tray.
**Disconnect** revokes the pairing. Quitting Switchyard stops the controller
it started. Controllers you started separately remain under your control.
See [Windows pairing](../../desktop/README.md#windows-pairing) for setup details.

## Running from source

Release builds provide two optional images. Before their first release,
build the ones you need from the repository root on the same Docker engine
as Switchyard. These downloads can take several gigabytes.

```sh
docker build -t ghcr.io/sbdeals/switchyard:engine-1 engine
docker build -t ghcr.io/sbdeals/switchyard:voice-1 voice
```

The first image supplies the built-in model engine. The second handles voice.
Connecting an existing Ollama server or using a subscription for text chat
doesn't require either image.

## App addresses

Open **Agent → Apps**, choose an app and check the address on **Overview**.
An address ending in `.localhost` opens only on the computer running the app.
A private network address such as `192.168.1.20` usually works only on your
home or office network.

## So that your customers can open it

1. Choose a server that customers can reach over the internet. Its web router
   needs to accept traffic on ports 80 and 443. Keep the dashboard and database
   ports private.
2. In your DNS settings, point an **A** record for a name such as
   `bakery.example.com` at the server's public IPv4 address.
3. In the app's **Networking** tab, open **Add a domain**. Enter the name
   and the port where the app listens inside its container. Choose
   **Let's Encrypt**, then **Add**. If Dokploy needs a contact email for
   certificates, enter it under **Settings → Web Server** in Dokploy.
4. Once DNS updates, open `https://bakery.example.com` from a device outside
   your network. A phone on mobile data works well for this check.

Anyone who knows the public address can try to open the app. If only certain
customers should have access, require them to sign in before you publish it.

See the [dashboard guide](../dashboard-guide.md) for other ways to manage apps.
