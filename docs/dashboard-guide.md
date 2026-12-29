# Switchyard dashboard guide

Switchyard is the Railway-style dashboard in [`dashboard/`](../dashboard/) that drives a [Dokploy](https://dokploy.com) install. Everything Dokploy can run — applications, managed databases, docker-compose stacks — appears as a node on one canvas, and each service gets a drawer with its configuration, lifecycle controls, live logs, and live metrics.

This guide tours the features. To install the stack and connect Switchyard to it (admin credentials, `.env.local`, ports), follow [getting-started.md](getting-started.md) first; for how it all works internally, see [architecture.md](architecture.md); when something breaks, see [troubleshooting.md](troubleshooting.md).

Behind HTTPS, session cookies are `Secure` when the proxy sends `X-Forwarded-Proto: https`. For a TLS proxy that omits it, enable `switchyard config set assumeHttps true` (or `SWITCHYARD_ASSUME_HTTPS=1` from source); leave it off for plain HTTP localhost installs. Forward the browser's `Origin` and `Sec-Fetch-Site` headers. For clients that omit fetch metadata, preserve the public `Host` or set `X-Forwarded-Host` to the public host. **Sign out** also asks Dokploy to revoke that session, so copied cookies stop working after successful revocation. Local sign-out still completes if Dokploy is unavailable, but revocation cannot then be guaranteed.

> **Login required — but a login is not TLS.** Switchyard gates every page, action, and log/metric stream behind a per-user Dokploy login (`/login`). What a login can do depends on the role that person has in Dokploy. The first account can do everything. The dashboard can create and delete services and show database passwords and logs, and traffic is plain HTTP — keep it on localhost (the default) or put an HTTPS proxy in front before exposing it. See the [security note in getting-started](getting-started.md#set-up-switchyard-both-platforms) and the security model in [architecture.md](architecture.md).

The screenshots show a small shop: the apps `storefront`, `api`, `worker` and `analytics` (stopped), the databases `orders-db` (PostgreSQL) and `cache` (Redis), and `mail`, a Compose stack.

## Choose your default view

Open http://localhost:3001. Owners and admins start in **[Agent](agent/dashboard-guide.md)** by default. In **Settings**, use **Views & updates** to jump to **About**. Under **Default view**, select **Agent**, **Simple** or **Pro**. Each button opens that view immediately and saves it for this browser on this device. In the legacy workspace, use **View settings** to return to the same choices. Switching views leaves permissions unchanged.

In the Windows app, **Settings → About → Update channel** lets you choose **Stable** or **Beta** for future updates. This is separate from the view. **Check for updates** uses the selected channel. A web browser can check for stable versions but can't change your Windows settings.

To visit the legacy workspace once, open `/?workspace=1` on your Switchyard server. Existing links to specific pages and services still open directly and leave your default unchanged.

## The workspace

In **Simple** or **Pro**, choose **Workspace**. The other four [navigation groups](PLATFORM.md) are **Automations**, **Website**, **Stacks & AI** and **Health & Backups**. On small screens, use the page selector.

**[Simple](images/dx-simple-mode.png)** reveals settings as you choose a task. **Pro** keeps technical controls in view. Tabs, drawers and menus use short transitions that respect your system's reduced-motion setting (`prefers-reduced-motion`).

In either mode, open **More tools** (`Cmd+K` or `Ctrl+K`) to find a page or action. In Workspace, try typing a service name and a tab, such as `storefront logs`. Use ↑ and ↓ to select a result, Enter to open it and Esc to close the launcher.

### First run

On an empty workspace, **Getting started** guides you through three steps. You can dismiss it and reopen it from **More tools**.

1. **Pick a goal** — choose **Launch an app**, **Run private AI** or **Automate a workflow**.
2. **Connect or run Local AI** — review a model and privacy goal. For an app or workflow you can **Continue without AI**.
3. **Launch** — open app templates, AI setup or the workflow editor. Create a project or environment first if prompted. Opening a template or the editor leaves AI setup separate.

Expand **Setup checklist** to track your first project, deployment, domain, variable and second environment. To try the dashboard before deploying anything, choose **More tools → Replay → Try example**.

### Workspace tools

- Select a project or open **Projects** to manage projects and environments. The bell lists recent deployments.
- Choose **Add app** (**New service** in Pro) for QuickDeploy and templates, or **Blueprint** in More tools to preview a stack.
- Switch between **Canvas** and **Grid**. Search and status filters apply to both. Open **Project logs** or **Replay** from More tools, or use **Logs** and **Replay** in Pro.
- **Activity** lists deployments. **[Wire Bus](../dashboard/README.md#wire-bus-and-compute-routing)** shows delivery status, routing and safe retries for failed messages.
- **[Agent Workbench](../dashboard/AGENT_RUNTIME.md)** opens a project session for analysis and approvals. **Connect AI agent** shows how to set up [MCP](../mcp/README.md) in your own client.

### Other pages

- **Automations → Agents** (`/workflows?tab=agents`) keeps your edits intact as you switch tabs. Check connections and [draft a workflow](PLATFORM.md#workflow-agents) with Claude Code, OpenAI Codex or a saved provider. You can also copy the prompt and paste your own agent's JSON reply.
- **Website** (`/publisher`) lists **Project sites**. Select a project, then **Open** a site or choose **Manage deployments in Workspace**. [Role & team delegation](PLATFORM.md#role-based-access-directory) records a shared plan. Each website still enforces visitor sign-in and permissions.
- **Stacks & AI → Plan your AI setup** (`/stacks`) compares 17 [Local AI catalog entries](ai-nodes.md#plan-hardware-and-privacy) with hardware badges. Choose a local, hardware-backed cloud or policy-based cloud privacy goal and verify your setup separately.
- **Health & Backups** opens **Health** (`/ops`) or **Backups** (`/backups`). Expand **What does this store?** to compare [backup modes](BACKUP_STORAGE.md#choose-a-backup-mode). Each schedule covers one database or volume. **Back up Everything** needs extra setup for anything outside those sources.

### Canvas view

![Canvas with the seven services of the shop project. Solid, labeled arrows lead from api to orders-db and cache, dashed arrows show guessed connections, and api shows "1 change not deployed" with a Deploy changes button](images/canvas-overview.png)

Each service is a draggable card: an icon and accent color per kind (purple box for applications, engine-colored database icon for databases, teal layers for compose stacks), the service name, a subtitle with its Docker image or kind, and a status dot on the right. Each card also shows its project and environment, such as `shop / production` above. Once an app or a stack has been deployed successfully, its card shows how many saved changes are not in effect yet, and **Deploy changes** ([details](pending-changes.md)).

Each service card shows a role such as **Worker** or **Database**. The arrows from `api` point to its dependencies. Open **Flow & Health** to follow these paths and jump from an issue to **Logs**, **Variables**, **Settings** or an AI node. See [How canvas connections work](#how-canvas-connections-work) for details.

- Click a service to open its drawer or an [AI model node](ai-nodes.md) to inspect its endpoint and latest check.
- Drag nodes to arrange them, or let **Tidy up** do it. Your browser remembers your layout.
- Use the zoom controls on the left. On larger screens in Pro, the minimap at bottom right pans and zooms the viewport.

### Grid view

Click **Grid** in the header for a flat card list — handy once the canvas gets busy or on narrow windows.

![Grid of the same seven services as cards with their status, and checkboxes to select several](images/grid-view.png)

Each card shows the same identity, status badge, and project/environment scope; click a card to open the drawer. Services that have never been deployed show a one-click **Deploy** button on the card, stopped ones **Start**. With the checkboxes you can redeploy, restart, stop or start several services at once.

### Replay view

Choose **Replay** to see deployments, observed runtime and possible dependency impact in one environment. Select a turning point to move the map to that interval. **Pin to compare** holds a baseline while you step through later observations. **Simulate loss** lets you explore what depends on one or more services without stopping them. The map uses current connections, including optional name-based hints.

**Try example** opens a five-service shop with a recorded database interruption, even on an empty installation. See the [Replay walkthrough and architecture](astra-creation.md) for sampling limits, history storage and how to share an investigation brief.

### Projects and environments

Dokploy organizes services under **project → environment** (for example `My Project / production`). Click **Projects** in the header to manage that tree.

<img src="images/projects-view.png" width="480" alt="Projects & environments panel with the project shop, its environments production and staging, and the fields for new ones">

- Create a project with the **new project name** input at the bottom.
- Add an environment to a project with its inline **new environment** input and **Add env**.
- **Duplicate** copies an environment. A project with two or more environments also has **Compare environments**.
- **Project settings** renames the project and its environments, and deletes the project with everything in it.
- The trash icon deletes an environment with all its services. Type its name to confirm. Volumes stay on the server. The environment that a project started with has no trash icon, because it stays as long as the project.
- The sliders icon holds the project's [shared variables](#managed-database-references).

If no project exists, the first quick deploy creates "My Project" with a default environment automatically. When more than one environment exists, choose the destination in **Add app** or **New service**.

### Statuses and refresh

Service badges and status dots use the following states.

| Badge | Meaning |
|---|---|
| Idle (gray) | Created but not deployed — nothing is running yet |
| Deploying... (amber, pulsing) | A deployment is in progress. Queued, Starting..., Stopping... and the like look the same |
| Starting... · checking its health (amber, pulsing) | It runs, but hasn't passed its health check yet. If it stops, or after 10 minutes, the badge says Not running |
| Running (green) | Deployed and up |
| Degraded (amber) | Some of its containers aren't running |
| Not running (red) | It should be up, but none of its containers is running |
| Stopped (gray) | It was stopped, for example with **Stop** |
| Deployed · live status unknown (gray) | The last deployment succeeded, but Switchyard can't see whether the service runs now: it is on another server, or Docker doesn't answer |
| Error (red) | The last deployment failed, and Switchyard can't see whether an earlier version still runs |

The badge shows what runs now. **Last deploy** in the drawer shows how the last deployment went: a service can be Running although its last deployment failed.

Badges refresh by themselves while the page is visible: every 20 seconds, and every few seconds while a service changes. **Refresh** does it at once. If you see "Can't reach Dokploy" instead of the workspace, Switchyard can't talk to the Dokploy API — see [troubleshooting](troubleshooting.md#switchyard-says-cant-reach-dokploy).

## Creating services

Click **Add app** and pick a source to see its settings. In Pro, **New service** shows the sources together. You can edit deployed services afterward in the drawer.

<img src="images/new-service-menu.png" width="560" alt="New service menu for shop / production: a Docker image with an optional port, a Git URL, From GitHub, Compose stack, App catalog, and the five databases">

- **Application** — from a Docker image, from a public Git URL, from GitHub (including private repositories), or as a Compose stack.
- **App catalog** opens **Switchyard Templates** for curated business and home stacks. Check **Setup details** before deploying. Choose **Community (Dokploy)** to browse Dokploy's ready-made apps.
- **Describe an app** (**Describe a stack (Blueprint)** in Pro) opens the [blueprint dialog](blueprints.md). You can also choose **Build with Blueprint** in the App catalog. Both entry points carry over your selected environment.
- **Add a database** lists the five managed engines with their images (`postgres:18`, `mysql:8.4`, `mariadb:11`, `mongo:8` or `redis:7`).
- **Connect AI** opens [Add AI Node](ai-nodes.md) when you can edit an environment. In Pro, choose **Add AI Node** directly. Start with **Cloud / ChatGPT & Hosted** or **Self-Hosted / Local AI**. Choose a provider or runtime to reveal the connection fields and default model. **Advanced options** starts collapsed for a fresh connection.

### One-click databases

Click an engine row and Switchyard provisions and deploys a database immediately — no form. It auto-generates:

- a friendly name: the engine plus a random suffix (for example `redis-mskd`),
- a random 20-character password,
- the newest curated version of the engine (the tag shown in the menu).

For PostgreSQL, MySQL, and MariaDB the user defaults to `admin` and the database name to the service name; MongoDB gets a user but no database name; Redis takes neither. The menu closes and the new database's drawer opens so you can watch it come up. Name, port and resource limits can be changed later in [Settings](#settings-and-the-danger-zone). So can the version, except for PostgreSQL.

### Deploy from a Docker image

Type any public image reference into the **docker image** field — `nginx:alpine`, `traefik/whoami`, `ghcr.io/org/app:tag` — and click **Deploy** (or press Enter).

<img src="images/deploy-image-filled.png" width="560" alt="New service menu with nginx:alpine in the Docker image field, and Deploy enabled">

If you leave the optional name blank, Switchyard names the application after the image plus a random suffix (for example `nginx-ab12`). It deploys the image and opens the new service's drawer. There are no registry-credential fields in this menu, so the image must be publicly pullable.

### Deploy from a Git repository

Paste a public clone URL (for example `https://github.com/you/my-app.git`) into the **git repo url** field and click **Deploy**. Switchyard creates an application named after the repository and builds its default branch: with the repository's `Dockerfile` if there is one at its root, otherwise with **Nixpacks**, which detects the language ([details](builder-detection.md)). You can change the builder on the **Build** tab and the branch on **Deploys**.

The clone-URL field uses a direct public clone without a GitHub App. Builds take longer than image deploys; the service shows **Deploying** meanwhile, and the [Deploys tab](#deployment-history) records the attempt and lets you change the branch.

For **private GitHub repositories**, choose **From GitHub**. This requires a GitHub App created and installed in Dokploy with access to the repository. App creation happens in Dokploy's Git-provider settings and requires a public callback URL.

1. Choose an **Installation** (selected automatically if there is only one).
2. Choose a **Repository** and **Branch**. Private repositories are marked `(private)`; the repository's default branch is preselected when available.
3. Click **Deploy**. Switchyard creates an application, configures the GitHub source at the repository root, and deploys it. Push auto-deploy is enabled for the selected branch through the App's webhook.

If no GitHub App is connected, the modal shows **Connect GitHub App**, linking to Dokploy's settings. Create and install the App there, then return and click **Refresh**. The public clone-URL field remains available without an App.

### Compose stacks

Choose **Compose stack → Create Compose stack**. In Pro, **Compose stack** creates the service immediately. It appears on the canvas as **Idle** (nothing is running yet) and its drawer opens. The **Compose** tab includes a starter `docker-compose.yml` that runs nginx and publishes it on port 8080.

```yaml
services:
  web:
    image: nginx:alpine
    ports:
      - 8080:80
```

Replace it with your own stack, then click **Save & deploy** to store the file and deploy it in one step (**Save** stores it without deploying). Until you deploy, the stack stays Idle — if you close the drawer without saving, the idle service still exists and can be deployed or destroyed later. Compose stacks have a **Variables** tab for their environment variables; save there and deploy for changes to take effect.

The stack below runs Mailpit, keeps its mails in a volume, and takes its login from the variable `MAIL_LOGIN`.

<img src="images/compose-editor.png" width="480" alt="Compose tab of the stack mail: the docker-compose.yml with one service and one volume, and the buttons Save and Save & deploy">

## Working with a service

Click any node or card to slide in the service drawer from the right. The header shows the service's icon, name, status badge, and its kind and scope (for example "Docker image · My Project / production"). Close it with the X or by clicking the dimmed canvas.

The tab row depends on the service kind:

| Kind | Tabs |
|---|---|
| Application | Overview · Variables · Deploy · Build · Networking · Deploys · Schedules · Volumes & mounts · Metrics · Logs · Console · Settings |
| Database (PostgreSQL, MySQL, MariaDB, MongoDB, Redis) | Overview · Connect · Variables · Volumes & mounts · Metrics · Logs · Console · Backups · Settings |
| Compose stack | Overview · Variables · Networking · Deploys · Compose · Volumes & mounts · Metrics · Logs · Console · Settings |

**Data** also appears immediately after **Overview** for databases whose engine is `postgres` or whose image contains `postgres`, and for compose stacks with an `image:` value containing `postgres` (case-insensitive).

Most tabs have a section below. The others:

- **Deploy** — number of containers, restart policy and health check.
- **Build** — the image, or how the repository is built, and the start command.
- **Schedules** — cron jobs that run a command inside the app's container.
- **Volumes & mounts** — storage that survives deployments, and its size on disk.
- **Console** — runs a command inside the container.
- **Data** — browses the tables of a PostgreSQL database and runs SQL.
- **Backups** — scheduled backups to an S3-compatible bucket.

### Overview and lifecycle

Overview shows lifecycle buttons for the service's current state (see the [lifecycle reference](#lifecycle-reference)) and the service's key facts. For an application:

<img src="images/app-overview.png" width="480" alt="Overview of the app storefront: its public URL, Stop and Redeploy, its private name, source, image, builder and number of containers">

- **Server IP and auto URLs** — compares the server's address with the one in generated URLs ([details](#domains)).
- **Public URL** — choose **Open** to visit the primary URL in a new tab. The button uses the service's role, for example **Open Site**, **Open API** or **Open Dashboard**. Expand the list for additional URLs. If no valid URL exists, **Add domain / Expose URL** takes you to [Networking](#domains) to configure one.
- **Private networking** — the name under which other services reach this one.
- **Source** — where the app comes from (`docker` for image deploys, the Git provider for repo deploys), with the **Image** or **Repository** next to it.
- **Builder** — how Git deploys are built. It has no effect on apps from a Docker image.
- **Replicas** — how many containers of it run.
- **Image updates** — **Check now** tells you whether a newer image was published under the same tag.

A Compose stack shows **Public URL**, **Type** and **App name**. A managed database shows its image, internal port, database and user names, and resource limits.

### Service connections

In **Overview → Connections**, the selected service sits in the center of the [wire diagram](images/dx-overview-wire-diagram.png). Read it as **Upstream → service → Downstream**. **Needs & receives from** shows inputs, such as public traffic or a model. **Feeds & powers** shows outputs, such as storage or an event destination. The columns stack on narrow screens.

Hover or focus a node for details. Select another service to open its drawer, or select an integration to pin its details. The diagram uses configuration, service references, AI connections and Wire Bus routes. Treat inferred links and directions as hints about data flow.

- Drag any node and the wires follow in real time. Drag the background to pan. These changes stay in the diagram and reset when you switch services.
- Zoom from **45% to 220%** with **−** and **+**, `Ctrl` or `Cmd` + mouse wheel, or a supported trackpad pinch. Scrolling without a modifier scrolls the drawer.
- Click the percentage to return to 100% zoom. **Fit and reset layout** also restores the original positions and pan.
- Press Tab to focus the diagram or a node. Arrow keys pan the diagram or move the focused node. Hold Shift for larger steps. Use `+` or `-` to zoom and `0` to fit and reset. Reduced motion skips the wire pulses.

### Database connection strings

Open a managed database's **Connect** tab to copy its password, its address, or a complete command for its command-line client:

<img src="images/db-connect.png" width="480" alt="Connect tab of the PostgreSQL database orders-db: host, port, user, database, and the hidden password, internal URI and psql command with buttons to show and copy them">

The **internal** address works from other services on the same server — not from your laptop. Its host is the service's *app name* (the generated identifier shown in Settings) and its port is the engine's default port. To reach a database from outside, set an **External port** in Settings, which publishes the engine's port on the host. Connect then also shows the external address.

Compose stacks do not have this tab; use the credentials you configured, and the service name or network alias on a shared Docker network.

The format per engine:

| Engine | Internal connection string |
|---|---|
| PostgreSQL | `postgresql://user:password@app-name:5432/database` |
| MySQL / MariaDB | `mysql://user:password@app-name:3306/database` |
| MongoDB | `mongodb://user:password@app-name:27017/admin?authSource=admin` |
| Redis | `redis://default:password@app-name:6379/0` |

### Environment variables

The **Variables** tab (applications, databases, and compose stacks) supports row and raw editors. Raw syntax is one `KEY=value` per line, with `#` lines treated as comments. Comments and formatting are preserved. Choose **Review changes**, then **Confirm changes** to save; the review masks values. If somebody else changed variables while the tab was open, saving keeps their changes too; if you both changed the same one, nothing is saved and the tab names it. Saved changes take effect with the next deployment. Once an app or a stack has been deployed successfully, the drawer counts them and offers **Deploy changes** ([details](pending-changes.md)).

<img src="images/app-variables.png" width="480" alt="Variables tab of the app api: DATABASE_URL and REDIS_URL refer to the databases orders-db and cache, CURRENCY is a plain value, and a bar says 1 change not deployed">

#### Managed database references

Use a reference to keep database credentials out of the variable you author:

```dotenv
DATABASE_URL=${{Postgres.DATABASE_URL}}
REDIS_URL=${{redis-cache.REDIS_URL}}
```

The service name can be its Switchyard display name or Dokploy app name, matched **case-insensitively within the same project and environment**. For example, `${{Postgres.DATABASE_URL}}` and `${{postgres-zd9k.DATABASE_URL}}` can address the same database. Variable names are case-sensitive. If names are ambiguous, use the unique app name. Renaming a service does not break saved references to it.

Managed databases expose these variables without requiring you to add them to the database's Variables tab:

| Engine | Reference variables |
|---|---|
| PostgreSQL | `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`; `DATABASE_PUBLIC_URL` when an external port and public host are known |
| MySQL / MariaDB | `MYSQL_URL`, `MYSQLHOST`, `MYSQLPORT`, `MYSQLUSER`, `MYSQLPASSWORD`, `MYSQLDATABASE` |
| MongoDB | `MONGO_URL`, `MONGOHOST`, `MONGOPORT`, `MONGOUSER`, `MONGOPASSWORD`, `MONGODATABASE` |
| Redis | `REDIS_URL`, `REDISHOST`, `REDISPORT`, `REDISPASSWORD` |

URLs use the private app name and default database port; credentials and database names are URI-encoded. Mongo uses `authSource=admin` and defaults to the `admin` database when none is configured. Redis uses the `default` user and database `0`. Setting an external port does not change the internal URL or host/port variables. The consuming service must share the database's private network.

Switchyard validates references on save and refreshes their values on the server before a **Switchyard deploy or redeploy**. A missing service or variable blocks the operation and reports the missing name and available choices, without showing passwords. You need access to every referenced service, even for a reference that worked on a previous deployment. If you lose access, ask someone with access to refresh the reference or remove it before saving. The editor retains your changes after a failed save. Closing and reopening Variables still shows your `${{…}}` text.

Manage project and environment shared values in **Projects → the project's “Shared variables” button** (the sliders icon beside the project name). **Add shared reference** inserts `${{project.KEY}}` or `${{environment.KEY}}`. These shared references remain supported.

Deployments triggered directly through Dokploy or a Git webhook reuse the values from the last Switchyard save/deploy; they do not refresh database references. After rotating database credentials, redeploy the consumer through Switchyard. You can also change variables with `switchyard variables` or in Dokploy. Variables then shows them as they are now and keeps each `${{…}}` reference whose filled-in value you left alone; where you changed the value, your value replaces the reference. The comment beginning `# switchyard:reference-source:v1:` remembers the references, so leave it in place. See [the storage decision](architecture.md#server-side-variable-references) for the source/runtime distinction.

### Domains

The **Networking** tab attaches hostnames. Enter the **Host** (for example `app.example.com`), confirm the container **Port**, and click **Add**. For an application, the form suggests its primary route's port, then its numeric `PORT`, then the default of `80` for Docker images or `3000` for repo builds. For compose stacks, choose the target **Service** and its listening port (default `80`). The application form also lets you change HTTPS and certificate settings.

<img src="images/app-domains.png" width="480" alt="Networking tab of the app worker: Add a domain with host shop.example.com, container port 80 and the certificate, Generate URL, and below it the published ports">

For custom public hostnames:

- **DNS** — point the domain's records at the server, as the tab's hint says.
- **Traefik** — routing requires a proxy. The Linux installer (getting-started Path A) runs Dokploy's Traefik automatically; on the manual Windows path it's an [optional step](getting-started.md#5-traefik-optional). CLI/desktop local ingress is described below.

Attached domains appear above the form. Overview uses the first valid HTTPS URL, falling back to the first valid HTTP URL. Invalid entries stay visible in Networking for repair.

**Auto-URL.** When `SWITCHYARD_HOST_IP` is set (the CLI detects it on Linux), quick-deploying an app attempts to mint a public URL automatically (a Dokploy `*.traefik.me` host, or `<app-name>-<random>-<server-ip>.sslip.io` — both resolve to the server with no DNS to configure) and it shows up as the Public URL on the Overview tab. Docker image quick deploy accepts an optional **Port**; leave it blank to use the app's `PORT` environment variable, then the lowest TCP port that the image exposes (80, 443 or from 1024 up, if it has one), then HTTP port `80`. For MailHog, Mailpit, Portainer and RabbitMQ with its management page, Switchyard takes the port of the web page instead of the lowest one. Until the image has been pulled, its port can be a guess, for example when the image is private. Switchyard corrects the URL's port once the image is there.

For dashboard repo builds and CLI directory uploads, Switchyard supplies `PORT` before deployment when it can write variables and the app has no user-defined `PORT`. It uses the primary domain's port, or `3000` before the app has a domain. An app that has already been deployed without a domain and without `PORT` keeps its variables, because other apps may reach it on the port it chose itself. It receives `PORT` once it has a domain. The Variables tab labels this value **Switchyard-provided**. Edit the value to manage it yourself. If you remove the line, for example by pasting other variables, saving puts it back. When you change the primary domain's port, aliases on the managed listener follow it. Redeploy to apply the new environment to the app. You can edit a secondary domain independently.

For local apps that ignore `PORT`, Overview can detect a different listener from container sockets or startup logs and offer **Use port X**. This updates the URL without rebuilding the app, including static sites whose nginx listener stays on `80`.

Without `SWITCHYARD_HOST_IP` (Docker Desktop and a default manual/dev setup), deploy-time auto-URL is disabled. **Generate URL** in Networking can still attach an HTTP `.localhost` domain on the form's selected port, which starts as the one that a pulled image exposes. Routing requires a proxy: CLI/desktop installs support opt-in local ingress (`switchyard local-ingress up`, default HTTP port `8080`; open `http://<generated-host>:8080`). A manually run dashboard needs a separately configured proxy or that same local ingress.

**Published ports.** Below the domains, an app can publish a port directly on the server, without Traefik. Only one container can have such a port, so the old version stops before the new one starts, and the app is away for a few seconds during each deployment. If the new version doesn't run, the old one comes back, sometimes only after a minute. Nothing is deployed while another service has the port.

**Server IP changes.** After an ephemeral-IP host restarts, run `switchyard up`
to refresh its detected address. Overview and Networking compare that address
with the IPs embedded in generated domains and offer **Update N auto URLs**.
Review the old and new addresses before clicking. A public address is never
changed to a private one. The bulk action repairs
recognized automatic domains on this host and updates Dokploy's saved server
IP for future generated URLs. It preserves HTTPS, certificate, port, and path
settings; custom domains and services on remote servers are excluded. Application
routing updates immediately. Redeploy the Compose stacks listed after repair
to apply their updated routing labels. See the
[boot-time setup](cli.md#ephemeral-ip-hosts) for hosts with changing addresses.

### Deployment history

The **Deploys** tab (applications and compose stacks) lists every deployment, newest first. Each row shows a status dot (green done, red error, amber in progress), the deployment title, when it ran, how long it took, and the status as text. Above the list are the share of successful deployments and their usual duration. A never-deployed app shows "No deployments yet."

The tab also carries the **push-to-deploy** controls for apps created from a public clone URL (`git` source): the branch and the app's copyable Dokploy webhook URL — add it as a push webhook on your Git host and every push to the configured branch redeploys. The auto-deploy switch and the watch paths are in **Settings**, under **Deploy triggers**. GitHub App deployments use the App's webhook instead. Rows whose deployment produced a registry image snapshot show a **Roll back** button (Dokploy records these only when the app deploys to a registry with rollbacks enabled).

Click **View deployment** to open one. **Build Logs** shows how it was built, **Deploy Logs** what its containers print, and **Network (HTTP) Logs** the requests during its time ([details](network-logs.md)). These logs hide the values of variables with names such as `DB_PASSWORD` or `API_TOKEN`. If a deployment failed, the **Diagnosis** below it quotes the lines that matter, and suggests a fix for common errors.

### Live logs

Every kind has a **Logs** tab that streams the service's container output live — no page reloads. It opens with the last 300 lines and then follows:

<img src="images/db-logs.png" width="480" alt="Logs tab of orders-db: PostgreSQL's startup lines up to database system is ready to accept connections, a filter, buttons to copy and download, and a green Live dot">

- The green **Live** dot confirms the stream is connected.
- Each line is prefixed with its timestamp in your local time.
- The text is exactly what the service prints. Read it before you share it.
- **Filter logs…** narrows the view to lines containing your text (case-insensitive, applied live).
- **Copy visible**, **Download .log** and **Download .json** save the lines. Downloads ignore the filter.
- The view sticks to the bottom as lines arrive; scroll up to pause following, scroll back down to resume. The buffer is capped at a couple thousand lines, so very chatty services roll off the top.

If the service isn't running you'll get a placeholder line instead of a stream. For a dashboard run manually/from source on Windows, check the Docker socket configuration if Logs and Metrics are empty — see [troubleshooting](troubleshooting.md#logs-and-metrics-tabs-are-empty-on-windows). CLI/desktop-managed dashboard containers mount the Docker socket automatically.

### Live metrics

The **Metrics** tab reads the container's CPU and memory every 5 seconds while the tab is open:

<img src="images/db-metrics.png" width="480" alt="Metrics tab of orders-db: CPU and memory now, and a chart of the last five minutes for each">

The two cards show the latest sample — CPU percentage, and memory used "of" the container's limit (without a limit, the server's total). Below them, charts show the last five minutes; hover for exact values. The buttons **15m** to **24h** show recorded history. If it says **history off**, run `switchyard up` again, which sets up the store for it. **HTTP** stays empty for now: to see an app's requests, open a deployment and choose **Network (HTTP) Logs**. A stopped service shows "Service not running."

### Settings and the danger zone

The **Settings** tab depends on the service kind. A database has these:

<img src="images/db-settings.png" width="480" alt="Settings tab of orders-db: name, version, external port, and the resource limits">

- **Name** — rename the service (display name only; the app name is fixed).
- **Version** — the newer versions this database can change to (from MySQL 8.4/8.0, MariaDB 11/10, MongoDB 8/8.0/7/6 one step at a time, Redis 7/6). An older version can't open its data. As the hint warns, changing it redeploys. On a local server, Switchyard waits for Swarm to finish the update or rollback. After a confirmed rollback it saves the previous image, including its digest. For remote servers, check the deployment status in Dokploy. With MongoDB, run [`setFeatureCompatibilityVersion`](https://www.mongodb.com/docs/manual/reference/command/setFeatureCompatibilityVersion/) for the version you have before you change to the next one. PostgreSQL can't open the data of any other version, so its version stays. To move to a newer one, create a new database with that version in Dokploy, then restore a backup into it.
- **External port** — publish the database on the host to reach it from outside the stack; "blank = internal only".
- **Resources** — limits and reservations for CPU cores and memory (`512 MiB` or `1 GiB`), with presets. They take effect with the next deployment.
- **App name** and **Created** — the generated Swarm identity (the hostname other services use) and the creation timestamp.

An application has redirects and basic logins for its domains (they apply right away), name, resources and app name. A Compose stack shows its app name and creation date; set its limits under `deploy.resources` in the Compose file.

Every Settings tab ends in the red **Danger zone**: a **Destroy** button that removes the service and its container(s) — for compose stacks, the whole stack and all its containers. You have to type the service's name first, because there is no undo.

## How canvas connections work

On the project canvas, arrows point from a consumer to its dependency. The [Overview diagram](#service-connections) shows how data may flow through one service. Each canvas label identifies the connection type, such as **Database**, **HTTP** or **AI**. Color shows health. Hover over or select an arrow to see the reason and any referenced variable names. Values stay hidden. In Pro on larger screens, a legend appears when there are connections.

- **Reference** uses a solid arrow for an explicit `${{ServiceName.VAR}}` in saved variables. For example, `DATABASE_URL=${{orders-db.DATABASE_URL}}` on `api` draws **api → orders-db**. Multiple references to the same target share one arrow. Hover, focus or select a healthy reference for a brief highlight unless reduced motion is on.
- **Inferred** uses a dashed arrow when a connection string mentions another service's name or internal app name (longer than two characters). The match ignores case. For example, a `DATABASE_URL` containing `postgres-xyz` can connect to that service.
- **AI model probe** uses a solid arrow for an explicit connection to a model node. The latest discovery result sets the wire's health. Online maps to Healthy, Degraded to Degraded, Offline to Error and Not checked to Idle. Select the arrow and choose **Open AI node** to inspect the model or **Service variables** to check the consumer's configuration. Discovery checks the dashboard's access to the model list. Test inference from the service separately.

Practical consequences:

- Explicit names match either the display name or app name, ignoring case, within the consumer's **project and environment**. Inferred edges also stay within this scope. Neither edge type draws self loops.
- A missing or ambiguous explicit target produces a **broken ref** badge on the consumer, never an edge from that token. Hover the badge for details. Explicit targets in other projects or environments do not resolve.
- An explicit edge wins over an inferred edge for the same consumer/target pair. Removing the explicit reference can reveal the inferred edge if a plain connection-string mention remains. Comments and explicit reference tokens are excluded from inference.
- **Inferred edges can be false positives.** Substring matching can mistake an incidental name mention for a connection, within the same project and environment. Treat dashed lines as hints.
- Saving or removing references updates the graph on refresh. [Managed database references](#managed-database-references) are validated and resolved separately when saving or deploying through Switchyard. The graph itself does not prove that a target variable exists or that a network connection succeeds.

### Verify database references on a Dokploy host

The following checks are for an operator using an isolated test project on their own Dokploy host; they are not performed by unit tests:

1. Create a test application and one managed database of each engine in the same environment. Use disposable credentials, including a password with URI-reserved characters such as `@:/?#%`. Start the databases and ensure the consumer joins their private network.
2. Add each engine's URL reference and a few component references from the table above. Save, close Variables, and reopen it: the authored references should remain intact. Restart Switchyard and check again to confirm the source survives restarts.
3. Deploy and then redeploy the application through Switchyard. Verify database connections using the application's clients, with a success/failure assertion that does not log URLs or passwords. There should be no immediate `Invalid service environment variable` error. Test both display-name and app-name aliases and mixed-case service names.
4. Try an unknown service, an unknown variable, an ambiguous name, and a service in another environment. Saving should show an actionable message and preserve the editor text. After a valid save, rename the referenced test service; the next deploy must still succeed. Then delete the service; the next deploy must fail validation before a new Dokploy deployment is created. Restore the reference and verify deployment succeeds.
5. For Postgres, confirm `DATABASE_PUBLIC_URL` is unavailable without an external port or known host. Configure a test external port and confirm the public URL uses it while `DATABASE_URL` and `PGPORT` retain the private endpoint. No public domain or connection is needed to check the values privately.
6. Rotate a disposable database's password in Dokploy and apply the matching password change to that database engine. Redeploy the consumer through Switchyard and confirm it connects with the new credentials while Variables still displays the original reference.
7. Add project and environment shared variables through the project's sliders button, then use the shared-reference picker. Verify `${{project.KEY}}` and `${{environment.KEY}}` still work alongside managed database references and ordinary literal variables.
8. Trigger a direct Dokploy or webhook deployment and confirm the last materialized values remain usable. Edit the stored env directly in Dokploy: add a variable and change the value of one reference. Confirm that Variables shows both changes and still has the other references, and that a deploy uses them. Then remove the Switchyard source comment in Dokploy and confirm that the filled-in values stay as plain values. Avoid copying credential-bearing runtime env into test reports.

## Lifecycle reference

All three kinds share the same verbs. The buttons on Overview change with the current status; Destroy always lives in Settings.

| Verb | Where | What it does |
|---|---|---|
| Deploy | Overview (when Idle), or the card in grid view | First deployment: pull/build and start |
| Redeploy | Overview (any deployed state) | Re-run the deployment — pick up new images, variables, or compose edits |
| Stop | Overview (when Running) | Stop the container; configuration and data volumes stay |
| Start | Overview (when Stopped, Not running or Error) | Start it again without a full redeploy |
| Destroy | Settings → Danger zone | Remove the service and its container(s), after a confirmation — irreversible |

By status: **Idle** shows Deploy; **Running**, **Degraded** and **Starting... · checking its health** show Stop and Redeploy; **Stopped**, **Not running** and **Error** show Start and Redeploy (a stopped app: Start and Deploy). Without containers there is nothing to start: an app whose containers are gone shows only Redeploy, a stack or database only Deploy. While a deployment or another action is in progress, Redeploy and Destroy are greyed out.

## Tips and limits

- **A login, but no encryption.** You sign in with your Dokploy account, and the dashboard speaks plain HTTP. Keep it local (the default) or put an HTTPS proxy in front ([details](getting-started.md#set-up-switchyard-both-platforms)).
- **Two-step sign-in.** Enter your authenticator code or a spare code when prompted. See [account recovery](agent/safety.md) if you lose access.
- **Agent.** Follow the [Agent guide](agent/dashboard-guide.md) to name your assistant, choose a model and decide when it should ask for permission.
- **Canvas layout is per-browser.** Clearing site data resets your saved positions. Dragging an AI node with edit access also updates its default position for browsers without a saved layout.
- **Connection health** reflects service status, configuration warnings or model discovery. Dashed arrows are only hints. Verify connectivity from the service itself.
- **Source access.** The image and clone-URL fields take public sources. **From GitHub** supports private repositories through an installed GitHub App. The quick-deploy fields have no registry-credential or deploy-key inputs.
- **Not there yet** (per the [dashboard roadmap](../dashboard/README.md#status)): database password rotation. (Backups and dashboard auth shipped — see the Backups tab and `/login`.)
