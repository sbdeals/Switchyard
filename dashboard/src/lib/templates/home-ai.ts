import { generated, ollamaUrl, timezone } from "./services";
import type { CuratedTemplate } from "./types";

export const homeAndAiTemplates: CuratedTemplate[] = [
  {
    id: "local-ai-workspace",
    name: "Local AI Chat & Private Search Workspace",
    category: "ai-agents",
    useCase: "Private chat with local models",
    description: "Chat with Ollama models in Open WebUI. Optional web searches go through your own SearXNG instance, which forwards queries to external search engines.",
    tags: ["LLM", "ChatGPT", "local models", "RAG", "metasearch", "CPU", "GPU"],
    primaryService: { serviceName: "open-webui", port: 8080 },
    services: [
      { name: "open-webui", displayName: "Open WebUI", role: "Chat and model management", image: "ghcr.io/open-webui/open-webui:v0.5.20", port: 8080 },
      { name: "ollama", displayName: "Ollama", role: "Local inference", image: "ollama/ollama:0.6.2", port: 11434 },
      { name: "searxng", displayName: "SearXNG", role: "Web search", image: "searxng/searxng:2025.3.25-4dfc47584", port: 8080 },
    ],
    composeFile: `services:
  open-webui:
    image: ghcr.io/open-webui/open-webui:v0.5.20
    restart: unless-stopped
    expose: ["8080"]
    depends_on:
      ollama:
        condition: service_healthy
      searxng:
        condition: service_healthy
    environment:
      WEBUI_AUTH: "true"
      WEBUI_SECRET_KEY: \${WEBUI_SECRET_KEY}
      ENABLE_DIRECT_CONNECTIONS: "false"
      ENABLE_OPENAI_API: "false"
      OLLAMA_BASE_URL: http://ollama:11434
      ENABLE_RAG_WEB_SEARCH: "true"
      RAG_WEB_SEARCH_ENGINE: searxng
      SEARXNG_QUERY_URL: http://searxng:8080/search
    volumes:
      - chat-data:/app/backend/data
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:8080/health"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 120s
  ollama:
    image: ollama/ollama:0.6.2
    restart: unless-stopped
    expose: ["11434"]
    # CPU by default. With the NVIDIA Container Toolkit and Compose 2.30+,
    # uncomment the next line and redeploy to enable GPU acceleration.
    # gpus: all
    volumes:
      - ollama-models:/root/.ollama
    healthcheck:
      test: ["CMD", "ollama", "list"]
      interval: 15s
      timeout: 5s
      retries: 10
  searxng:
    image: searxng/searxng:2025.3.25-4dfc47584
    restart: unless-stopped
    expose: ["8080"]
    environment:
      SEARXNG_SECRET: \${SEARXNG_SECRET}
    # The upstream image defaults to HTML only. Enable the JSON API for chat.
    entrypoint: ["/sbin/tini", "--", "/bin/sh", "-ec"]
    command:
      - |
        test -n "$$SEARXNG_SECRET"
        umask 077
        cat > /etc/searxng/settings.yml <<EOF
        use_default_settings: true
        server:
          secret_key: "$$SEARXNG_SECRET"
        search:
          formats: [html, json]
        EOF
        chown searxng:searxng /etc/searxng/settings.yml
        umask 022
        exec /usr/local/searxng/dockerfiles/docker-entrypoint.sh
    volumes:
      - search-config:/etc/searxng
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/"]
      interval: 15s
      timeout: 5s
      retries: 10
volumes:
  chat-data:
  ollama-models:
  search-config:
`,
    envSpec: [
      generated("WEBUI_SECRET_KEY", "Chat signing key", "Signs Open WebUI sessions."),
      generated("SEARXNG_SECRET", "Search signing key", "Protects the SearXNG instance."),
    ],
    setupChecklist: [
      "Review image security updates. Route a private HTTPS domain only to open-webui (8080) in Domains.",
      "Create the first administrator account and disable open signups. Keep Direct Connections disabled.",
      "In the admin panel, pull an Ollama model that fits your RAM, such as llama3.2:1b.",
      "Start a chat, then enable Web Search for a non-sensitive query to verify SearXNG.",
    ],
  },
  {
    id: "home-jarvis-starter",
    name: "Home Jarvis Starter",
    category: "home-personal",
    useCase: "Smart home & local Jarvis",
    description: "Connect Wi-Fi plugs to Home Assistant over MQTT. Build schedules in Node-RED, from a 9 a.m. coffee routine to voice commands through a local Ollama server.",
    tags: ["smart home", "Wi-Fi", "MQTT", "IoT", "schedules", "coffee", "Ollama", "automation"],
    primaryService: { serviceName: "home-assistant", port: 8123 },
    services: [
      { name: "home-assistant", displayName: "Home Assistant", role: "Home controls and device integrations", image: "ghcr.io/home-assistant/home-assistant:2025.3.4", port: 8123 },
      { name: "mosquitto", displayName: "Mosquitto", role: "Authenticated MQTT broker", image: "eclipse-mosquitto:2.0.21", port: 1883 },
      { name: "node-red", displayName: "Node-RED", role: "Schedules and automation flows", image: "nodered/node-red:4.0.9", port: 1880 },
    ],
    composeFile: `services:
  home-assistant:
    image: ghcr.io/home-assistant/home-assistant:2025.3.4
    restart: unless-stopped
    expose: ["8123"]
    environment:
      TZ: \${TZ}
    volumes:
      - home-config:/config
    healthcheck:
      test: ["CMD", "python3", "-c", "import urllib.request as http; http.urlopen('http://127.0.0.1:8123/', timeout=4)"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 90s
  mosquitto:
    image: eclipse-mosquitto:2.0.21
    restart: unless-stopped
    user: mosquitto
    # Physical MQTT devices need a LAN-only TCP mapping to 1883.
    # Restrict it to a trusted IoT network. Use TLS across other networks.
    expose: ["1883"]
    tmpfs: ["/tmp"]
    environment:
      MQTT_PASSWORD: \${MQTT_PASSWORD}
      XDG_CONFIG_HOME: /tmp
    command:
      - /bin/sh
      - -ec
      - |
        test -n "$$MQTT_PASSWORD"
        umask 077
        printf 'automation:%s\\n' "$$MQTT_PASSWORD" > /tmp/users
        mosquitto_passwd -U /tmp/users
        # Keep the health probe credential out of process arguments.
        printf '%s\\n' "-P $$MQTT_PASSWORD" > /tmp/mosquitto_pub
        cat > /tmp/broker.conf <<'EOF'
        listener 1883
        allow_anonymous false
        password_file /tmp/users
        persistence true
        persistence_location /mosquitto/data/
        log_dest stdout
        EOF
        exec mosquitto -c /tmp/broker.conf
    volumes:
      - mqtt-data:/mosquitto/data
    healthcheck:
      test: ["CMD", "mosquitto_pub", "-h", "127.0.0.1", "-u", "automation", "-q", "1", "-t", "switchyard/health", "-n"]
      interval: 30s
      timeout: 5s
      retries: 5
  node-red:
    image: nodered/node-red:4.0.9
    restart: unless-stopped
    expose: ["1880"]
    depends_on:
      mosquitto:
        condition: service_healthy
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      TZ: \${TZ}
      NODE_RED_ADMIN_PASSWORD: \${NODE_RED_ADMIN_PASSWORD}
      NODE_RED_CREDENTIAL_SECRET: \${NODE_RED_CREDENTIAL_SECRET}
      OLLAMA_BASE_URL: \${OLLAMA_BASE_URL}
    volumes:
      - flows:/data
    configs:
      - source: node-settings
        target: /data/settings.js
    healthcheck:
      test: ["CMD", "node", "/healthcheck.js"]
      interval: 30s
      timeout: 5s
      retries: 5
configs:
  node-settings:
    content: |
      const { timingSafeEqual } = require("node:crypto");
      const expected = Buffer.from(process.env.NODE_RED_ADMIN_PASSWORD);
      if (!expected.length || !process.env.NODE_RED_CREDENTIAL_SECRET) throw new Error("Missing Node-RED credentials");
      const admin = { username: "automation", permissions: "*" };
      module.exports = {
        credentialSecret: process.env.NODE_RED_CREDENTIAL_SECRET,
        httpNodeRoot: false,
        adminAuth: {
          type: "credentials",
          users: async name => name === admin.username ? admin : null,
          authenticate: async (name, input) => {
            const supplied = Buffer.from(input || "");
            return name === admin.username && supplied.length === expected.length &&
              timingSafeEqual(supplied, expected) ? admin : null;
          }
        }
      };
volumes:
  home-config:
  mqtt-data:
  flows:
`,
    envSpec: [
      timezone,
      generated("MQTT_PASSWORD", "MQTT login", "Broker password for the automation user.", "alnum32"),
      generated("NODE_RED_ADMIN_PASSWORD", "Node-RED login", "Editor password for the automation user.", "alnum32"),
      generated("NODE_RED_CREDENTIAL_SECRET", "Flow encryption key", "Encrypts Node-RED credentials. Back it up with the flows."),
      ollamaUrl,
    ],
    setupChecklist: [
      "Enable http.use_x_forwarded_for in /config/configuration.yaml. Set http.trusted_proxies to the Traefik IP only. Restart.",
      "Use private HTTPS domains for home-assistant (8123) and node-red (1880). Create the owner account.",
      "Use automation with NODE_RED_ADMIN_PASSWORD in Node-RED and MQTT_PASSWORD for mosquitto:1883 in both apps.",
      "Map MQTT only to a trusted LAN for plugs. Set TZ and OLLAMA_BASE_URL in Variables, then test a schedule.",
    ],
  },
  {
    id: "home-media-hub",
    name: "Home Media & Personal Dashboard",
    category: "home-personal",
    useCase: "Home streaming and a personal dashboard",
    description: "Stream your local or NAS library with Plex and organize shortcuts to your home services in Homepage.",
    tags: ["movies", "music", "TV", "NAS", "media server", "streaming", "bookmarks"],
    primaryService: { serviceName: "plex", port: 32400 },
    services: [
      { name: "plex", displayName: "Plex", role: "Media library and streaming", image: "plexinc/pms-docker:1.41.5.9522-a96edc606", port: 32400 },
      { name: "homepage", displayName: "Homepage", role: "Personal dashboard", image: "ghcr.io/gethomepage/homepage:v1.0.4", port: 3000 },
    ],
    composeFile: `services:
  plex:
    image: plexinc/pms-docker:1.41.5.9522-a96edc606
    restart: unless-stopped
    expose: ["32400"]
    environment:
      TZ: \${TZ}
      PLEX_CLAIM: \${PLEX_CLAIM_TOKEN}
    volumes:
      - plex-config:/config
      - transcode:/transcode
      # For an existing local or NAS library mounted on the Docker host,
      # replace the next line with e.g. - /mnt/nas/media:/media:ro
      - media:/media:ro
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:32400/identity"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 60s
  homepage:
    image: ghcr.io/gethomepage/homepage:v1.0.4
    restart: unless-stopped
    expose: ["3000"]
    environment:
      HOMEPAGE_ALLOWED_HOSTS: \${HOMEPAGE_ALLOWED_HOSTS}
    volumes:
      - homepage-config:/app/config
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3000/api/healthcheck"]
      interval: 30s
      timeout: 5s
      retries: 5
volumes:
  plex-config:
  transcode:
  media:
  homepage-config:
`,
    envSpec: [
      timezone,
      { key: "PLEX_CLAIM_TOKEN", label: "Plex claim token", description: "Short-lived token from plex.tv/claim for linking your server to your Plex account.", secret: true },
      { key: "HOMEPAGE_ALLOWED_HOSTS", label: "Dashboard hosts", description: "Comma-separated allowed hostnames including any nonstandard port.", defaultValue: "localhost:3000", required: true },
    ],
    setupChecklist: [
      "Review image security updates. Fill the media volume or replace it in Compose with a read-only local or NAS path.",
      "Set HOMEPAGE_ALLOWED_HOSTS to your dashboard hostname. Set PLEX_CLAIM_TOKEN from plex.tv/claim and redeploy immediately.",
      "Clear the token after claiming. Assign private HTTPS domains to plex (32400) and homepage (3000). Protect Homepage with a VPN.",
      "Open /web in Plex, add /media, then add your Plex URL to /app/config/services.yaml in Homepage.",
    ],
  },
];
