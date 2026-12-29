/**
 * What there is to set up, and what it takes. Read by the page as well, so
 * nothing in here is secret.
 */

export type KitId = "home" | "office";
export type PartId = "films" | "lights" | "papers";

export interface PartInfo {
  kit: KitId;
  /** What it is for: "Films". */
  name: string;
  /** The app that does it: "Jellyfin". It has this name in the yard as well. */
  app: string;
  line: string;
  /** The app's name in its own file, and the port its pages are on. */
  service: string;
  port: number;
  /** With how much there is to fetch, in MB. */
  images: { image: string; mb: number }[];
  /** On the disk once it is there, without what the owner puts in. */
  diskGb: number;
  /** What it uses while nobody does much, and what it may use at most. */
  memoryMb: number;
  mostMb: number;
  /** The first of them is where the app keeps what it knows. */
  volumes: string[];
  /** What the owner does by hand once it is there. */
  first: string;
  /** To begin with, when the owner wants to ask the assistant about it. */
  hello: string;
  /** What else one can say to the assistant then. */
  ask: string[];
  /** Where the owner finds the address and makes a key in one that they have already. Null: it can't be connected. */
  theirs: { address: string; key: string } | null;
}

export const PARTS: Record<PartId, PartInfo> = {
  films: {
    kit: "home", name: "Films", app: "Jellyfin", service: "jellyfin", port: 8096,
    line: "Your own films, on every screen at home.",
    images: [{ image: "jellyfin/jellyfin:12.4", mb: 751 }], diskGb: 2.5, memoryMb: 440, mostMb: 2048,
    volumes: ["switchyard-films-config", "switchyard-films-cache", "switchyard-films-media"],
    first: "It starts empty. You put films in from this page or show it a folder.",
    hello: "Which films do I have?",
    ask: ["Which films do I have that are shorter than two hours?"],
    theirs: { address: "It is the one you typed into your television.", key: "In Jellyfin, open the menu, then Dashboard, then API keys, and make a new one." },
  },
  lights: {
    kit: "home", name: "Lights and heating", app: "Home Assistant", service: "home-assistant", port: 8123,
    line: "Lamps, heating, blinds and sensors of any brand, in one place.",
    images: [{ image: "ghcr.io/home-assistant/home-assistant:2026.12.3", mb: 692 }], diskGb: 3.7, memoryMb: 440, mostMb: 1024,
    volumes: ["switchyard-lights-config"],
    first: "You add your lamps yourself, by brand. New ones don't show up on their own. Lamps that need a small receiver in the computer, a Zigbee or Bluetooth stick, don't work with this one.",
    hello: "Which lamps and sensors do I have, and what is on right now?",
    ask: ["Make it warm and cozy in the living room", "Is a window or the garage still open?"],
    theirs: { address: "Home Assistant shows it under Settings, System, Network.", key: "In Home Assistant, click your name at the bottom left, then Security. At the bottom, under “Long-lived access tokens”, press “Create token”. What it shows you then is the key." },
  },
  papers: {
    kit: "office", name: "Papers", app: "Paperless", service: "paperless", port: 8000,
    line: "Bills, letters and contracts. It reads every scan, so that any word in it can be found.",
    images: [{ image: "ghcr.io/paperless-ngx/paperless-ngx:3.6.3", mb: 960 }, { image: "valkey/valkey:9-alpine", mb: 26 }], diskGb: 4.2, memoryMb: 700, mostMb: 2176,
    volumes: ["switchyard-papers-data", "switchyard-papers-media", "switchyard-papers-consume", "switchyard-papers-export"],
    first: "It starts empty. You drop papers on this page or into the conversation.",
    hello: "Which papers do I have, and is there anything to pay?",
    ask: ["What is there to pay this month?", "When can I get out of the lease?", "Find the invoice with the plywood"],
    theirs: null,
  },
};

export interface KitInfo { name: string; line: string; parts: PartId[] }

export const KITS: Record<KitId, KitInfo> = {
  home: {
    name: "Home", line: "Your films, and everything that glows, warms and measures at home.", parts: ["films", "lights"],
  },
  office: {
    name: "Office", line: "Your papers, read and searched by your own assistant.", parts: ["papers"],
  },
};

export const KIT_IDS = Object.keys(KITS) as KitId[];
export const isKit = (id: unknown): id is KitId => typeof id === "string" && Object.hasOwn(KITS, id);
export const isPart = (id: unknown): id is PartId => typeof id === "string" && Object.hasOwn(PARTS, id);

/** What can be put in, by the end of its name. Films can have subtitles beside them. */
export const TAKES = {
  films: /\.(mp4|m4v|mkv|avi|mov|webm|wmv|mpe?g|m?2?ts|flv|ogv|3gp|srt|ass|ssa|vtt)$/i,
  papers: /\.(pdf|jpe?g|png|tiff?|webp|gif|bmp|heic|txt|eml)$/i,
};

/** A film comes from the browser in pieces of this size, so that a broken connection costs seconds and not the film. */
export const PIECE = 16 * 1024 * 1024;

/** A folder of this computer whose films are shown. */
export interface FilmFolder { name: string; path: string }

const FILES: Record<PartId, string> = {
  films: `# Films with Jellyfin. Set up by Switchyard, under Kits.
services:
  jellyfin:
    image: jellyfin/jellyfin:12.4
    restart: unless-stopped
    environment:
      JELLYFIN_PublishedServerUrl: \${HOME_ADDRESS}
    volumes:
      - config:/config
      - cache:/cache
      - films:/media/Films
    mem_limit: 2g
    # After a copy of its data was made, visitors are only let in again when it has passed its check.
    healthcheck:
      interval: 10s
      retries: 9
volumes:
  config:
    name: switchyard-films-config
  cache:
    name: switchyard-films-cache
  films:
    name: switchyard-films-media
`,
  lights: `# Lights, heating and sensors with Home Assistant. Set up by Switchyard, under Kits.
services:
  home-assistant:
    image: ghcr.io/home-assistant/home-assistant:2026.12.3
    restart: unless-stopped
    stop_grace_period: 60s
    environment:
      TZ: \${TZ}
    volumes:
      - config:/config
    mem_limit: 1g
    healthcheck:
      test: ["CMD", "curl", "-fsS", "-o", "/dev/null", "http://127.0.0.1:8123/manifest.json"]
      interval: 10s
      timeout: 5s
      retries: 9
      start_period: 90s
      start_interval: 2s
volumes:
  config:
    name: switchyard-lights-config
`,
  papers: `# Papers with Paperless-ngx. Set up by Switchyard, under Kits.
services:
  paperless:
    image: ghcr.io/paperless-ngx/paperless-ngx:3.6.3
    restart: unless-stopped
    depends_on:
      - papers-queue
    environment:
      PAPERLESS_BIND_ADDR: 0.0.0.0
      PAPERLESS_URL: \${ADDRESS}
      # It may get another address one day. The router lets nothing through that isn't one of this app.
      PAPERLESS_ALLOWED_HOSTS: "*"
      PAPERLESS_PROXY_SSL_HEADER: '["HTTP_X_FORWARDED_PROTO", "https"]'
      PAPERLESS_REDIS: redis://papers-queue:6379
      PAPERLESS_SECRET_KEY: \${SECRET_KEY}
      PAPERLESS_ADMIN_USER: owner
      PAPERLESS_ADMIN_PASSWORD: \${OWNER_PASSWORD}
      PAPERLESS_TIME_ZONE: \${TZ}
      PAPERLESS_DATE_ORDER: \${DATE_ORDER}
      PAPERLESS_OCR_LANGUAGE: \${LANGUAGE}
      PAPERLESS_ADVANCED_FUZZY_SEARCH_THRESHOLD: "0.4"
      PAPERLESS_WEBSERVER_WORKERS: "1"
      PAPERLESS_TASK_WORKERS: "1"
      PAPERLESS_THREADS_PER_WORKER: "2"
    volumes:
      - data:/usr/src/paperless/data
      - media:/usr/src/paperless/media
      - consume:/usr/src/paperless/consume
      - export:/usr/src/paperless/export
    mem_limit: 2g
    # Visitors are only let in when this has passed, also after a copy of its data was made.
    # The check that is built in looks only twice a minute.
    healthcheck:
      test: ["CMD", "curl", "-fsSL", "-o", "/dev/null", "--max-time", "8", "http://localhost:8000"]
      start_period: 300s
      start_interval: 2s
      interval: 10s
      timeout: 10s
      retries: 15
  papers-queue:
    image: valkey/valkey:9-alpine
    restart: unless-stopped
    command: ["valkey-server", "--save", "", "--appendonly", "no"]
    mem_limit: 128m
volumes:
  data:
    name: switchyard-papers-data
  media:
    name: switchyard-papers-media
  consume:
    name: switchyard-papers-consume
  export:
    name: switchyard-papers-export
`,
};

/**
 * The app's file as it is at first: nothing of it can be reached from outside.
 * The volumes have names of their own, so that a new app finds what an earlier
 * one left behind.
 */
export const fileOf = (part: PartId): string => FILES[part];
