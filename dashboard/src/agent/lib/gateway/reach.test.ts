/** What the owner reads before a stack starts. Whatever is missing on the card, they never said OK to. */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { decidedBy, ownPort, reachesOf } from "./reach";

const doors = (part: string, rest = "") => reachesOf(`services:\n  web: { image: a, ${part} }\n${rest}`).doors;
const HERE = "of this computer opens for web, also to the network it is in";
const may = (what: string) => [`web uses “${what}”, which may reach outside its own box`];

describe("what a stack reaches for", () => {
  it("says nothing about an ordinary one", () => {
    expect(reachesOf(`
x-common: &common
  restart: unless-stopped
  logging: { driver: json-file, options: { max-size: 10m } }
  security_opt: [ "no-new-privileges:true" ]
  cap_drop: [ ALL ]
  cap_add: [ CHOWN, CAP_SETUID ]
services:
  web:
    <<: *common
    image: ghcr.io/somebody/web:1
    environment: { DATABASE_URL: "postgres://app:\${PASSWORD}@db/app" }
    env_file: [ .env, { path: ./.env, required: false }, "../files/web.env" ]
    sysctls: { net.core.somaxconn: 1024 }
    volumes: [ "data:/data", "./own:/own", "../files/web.conf:/etc/web.conf:ro", "/cache", { type: volume, source: data, target: /more }, { type: tmpfs, target: /tmp } ]
    expose: [ 80 ]
    depends_on: { db: { condition: service_healthy } }
    networks: { default: { aliases: [ site ] } }
    configs: [ { source: site, target: /site.conf } ]
    deploy: { replicas: 1, resources: { limits: { memory: 512M } } }
    labels: { org.opencontainers.image.title: Web }
    x-note: hello
  db: { <<: *common, image: "postgres:17", pid: "service:web", ipc: private, network_mode: "service:web", volumes_from: [ web ], post_start: [ { command: echo } ] }
  own: { build: { context: "https://github.com/somebody/own.git", dockerfile: Dockerfile, args: { A: b } } }
  small: { build: { dockerfile_inline: "FROM scratch" }, privileged: false }
volumes: { data: { driver: local }, more: }
networks: { default: { driver: bridge }, inner: { internal: true } }
configs: { site: { content: "a \${B}" } }
secrets: { word: { file: ../files/word } }`)).toEqual({
      images: ["ghcr.io/somebody/web:1", "postgres:17", "own (built from its code)", "small (built from its code)"], doors: [], opens: false,
    });
  });

  it("names every port, however it is written", () => {
    for (const port of ["9931", "'9931'", "80/udp", "'127.0.0.1::80'", "{ target: 80 }"]) expect(doors(`ports: [ ${port} ]`), port).toEqual([port.includes("127") ? "A port of this computer opens for web" : `A port ${HERE}`]);
    for (const port of ["'8080:80'", "'0.0.0.0:8080:80/tcp'", "'[::]:8080:80'", "{ target: 80, published: 8080 }"]) expect(doors(`ports: [ ${port} ]`), port).toEqual([`Port 8080 ${HERE}`]);
    for (const port of ["'127.0.0.1:8080:80'", "'[::1]:8080:80'", "{ target: 80, published: '8080', host_ip: 127.0.0.1 }"]) expect(doors(`ports: [ ${port} ]`), port).toEqual(["Port 8080 of this computer opens for web"]);
    expect(doors("ports: [ '8000-8010:8000-8010' ]")).toEqual([`Port 8000-8010 ${HERE}`]);
    expect(doors("ports: [ '${ANY}:80' ]")).toEqual([`Port \${ANY} ${HERE}`]);
    expect(doors("ports: [ '${ANY:-3001}:80' ]")).toEqual([`Port \${ANY:-3001} ${HERE}`]);
    expect(doors("ports: [ '${IP:-127.0.0.1}:8080:80' ]")).toEqual([`Port 8080 ${HERE}`]);
  });

  it("says where a port opens on a computer in the internet", () => {
    vi.stubEnv("SWITCHYARD_HOST_IP", "203.0.113.7");
    expect(doors("ports: [ '8080:80' ]")).toEqual(["Port 8080 of this computer opens for web, also to the internet"]);
    vi.unstubAllEnvs();
  });

  it("knows whether somebody gets in without an address", () => {
    const opens = (part: string) => reachesOf(`services: { web: { image: a, ${part} } }`).opens;
    for (const part of ["ports: [ '80' ]", "ports: [ '127.0.0.1:8080:80' ]", "network_mode: host"]) expect(opens(part), part).toBe(true);
    for (const part of ["ports: []", "expose: [ 80 ]", "privileged: true", "network_mode: none"]) expect(opens(part), part).toBe(false);
  });

  it("names the port that Compose opens, however it is written", () => {
    expect(doors("ports: [{ target: 80, published: 05671 }]")).toEqual(doors("ports: [{ target: 80, published: 3001 }]"));
  });

  it("names an image once", () => {
    expect(reachesOf("services: { a: { image: alpine }, b: { image: alpine }, c: { image: nginx } }").images).toEqual(["alpine", "nginx"]);
  });

  it("finds the ports that Switchyard itself has, at any address", () => {
    const own = (ports: string, values = {}) => ownPort(`services: { web: { image: a, ports: ${ports} } }`, [3000, 3001], values);
    for (const ports of ["['3001:80']", "['[::1]:3001:80']", "[{ target: 80, published: 3001, host_ip: '::1' }]", "['2990-3001:2990-3001']", "['${P:-3001}:80/tcp']", "['${P-3001}:80']"]) expect(own(ports), ports).toBeTruthy();
    expect([own("['3000:80']"), own("['$P:80']", { P: "3001" }), own("['${P:-1}:80']", { P: "3001" })]).toEqual([3000, 3001, 3001]);
    // Everything else that Compose makes a port of.
    const values = { P: "3001", ONE: "1", EMPTY: "", SAME: "$P", ALL: "3001:80" };
    for (const port of ["${P:?set it}", "${P?set it}", "${ONE:+3001}", "${EMPTY+3001}", "${EMPTY:-${P}}", "${NO-${NO:-$P}}", "${SAME}", "${NO:-30}${NO:-01}", "${constructor:-3001}"]) expect(own(`[ '${port}:80' ]`, values), port).toBe(3001);
    for (const entry of ["${ALL}", "${NO:-3001:80}", "[::1]:${P}:80/${NO:-tcp}"]) expect(own(`[ '${entry}' ]`, values), entry).toBe(3001);
    for (const port of ["05671", "3_001", "0xBB9", "0o5671", "+3001"]) expect(own(`[{ target: 80, published: ${port} }]`), port).toBe(3001);
    for (const port of ["${EMPTY-3001}", "${EMPTY:+3001}", "${NO:?set it}", "${P:+80}", "${NO}"]) expect(own(`[ '${port}:80' ]`, values), port).toBeNull();
    // What only Compose can read could be one of ours.
    for (const port of ["${P:?set {it}}", "${A}", `${"${NO:-".repeat(300)}3001${"}".repeat(300)}`]) expect(own(`[ '${port}:80' ]`, { P: "3001", A: "$B", B: "$A$A" }), port).toBeTruthy();
    for (const ports of ["['3001']", "['8080:3001']", "['30010:80']", "['${P:-3001}:80']"]) expect(own(ports, { P: "8080" }), ports).toBeNull();
  });

  it("names the folders, and knows which of them hold the keys to everything", () => {
    expect(doors("volumes: [ '/home:/h', '/srv:/s:ro', '~/x:/x', 'C:\\Users:/u', '../other/code:/c', '../files/../../other:/o', './a/../../b:/b' ]")).toEqual([
      "web can read and change the folder /home", "web can read the folder /srv", "web can read and change the folder ~/x", "web can read and change the folder C:\\Users",
      "web can read and change the folder ../other/code", "web can read and change the folder ../files/../../other", "web can read and change the folder ./a/../../b",
    ]);
    const all = "web gets full control over Docker, and with it over this computer";
    for (const from of ["/", "//", "/run", "/var/run/", "/var/run/docker.sock", "/run/docker.sock", "/var/lib/docker", "/var/../run"]) expect(doors(`volumes: [ '${from}:/x:ro' ]`), from).toEqual([all]);
    expect(doors("volumes: [ { type: bind, source: /, target: /x } ]")).toEqual([all]);
    expect(doors("use_api_socket: true")).toEqual([all]);
    expect(doors("volumes: [ { type: bind, source: /srv, target: /x, read_only: true } ]")).toEqual(["web can read the folder /srv"]);
    expect(doors("volumes: [ '${WHERE:-./here}/data:/x:ro' ]")).toEqual(["web can read the folder ${WHERE:-./here}/data"]);
    for (const volume of ["${WHERE}", "${WHERE}:/x", "a${WHERE}:/x", "{ type: '${T}', source: '/', target: /x }", "{ type: npipe, source: x, target: y }"]) expect(doors(`volumes: [ ${volume.startsWith("{") ? volume : `'${volume}'`} ]`), volume).toHaveLength(1);
  });

  it("separates bind paths from their target after drive letters and nested variable defaults", () => {
    expect(doors("volumes: [ 'D:\\work\\logs:/logs:ro', '${DATA:-${ROOT:-./db}}:/db' ]")).toEqual([
      "web can read the folder D:\\work\\logs",
      "web can read and change the folder ${DATA:-${ROOT:-./db}}",
    ]);
    expect(doors("volumes: [ '/srv/$${literal:/data:ro' ]")).toEqual(["web can read the folder /srv/$${literal"]);
    const long = "${DIR:-tmp}".repeat(1_000);
    expect(doors("volumes: [ '" + long + ":/files:ro' ]")).toEqual(["web can read the folder " + long.slice(0, 90)]);
  });

  it("names a folder that a part could turn into a way to any other: Docker follows a link that somebody put there", () => {
    const turns = (path: string, who = "web") => `${who} can make ${path} lead to any other place on this computer`;
    const other = (part: string, rest = "") => reachesOf(`services:\n  web: { image: a, volumes: [ './own:/own' ] }\n  db: { image: b, ${part} }\n${rest}`).doors;
    for (const from of ["./own/x", "own/../own/x/", "./own//x"]) expect(other(`volumes: [ { type: bind, source: '${from}', target: /x, read_only: true } ]`), from).toEqual([turns("own/x")]);
    expect(other("env_file: [ ./own/.env ]")).toEqual([turns("own/.env")]);
    expect(other("configs: [ c ]", "configs: { c: { file: ./own/c } }")).toEqual([turns("own/c")]);
    expect(other("secrets: [ c ]", "secrets: { c: { file: ./own/c } }")).toEqual([turns("own/c")]);
    expect(reachesOf("services: { web: { image: a, volumes: [ './own:/own' ] }, db: { build: { context: ./own/code } }, more: { build: { context: '.', dockerfile: own/Dockerfile } } }").doors)
      .toEqual([turns("own/code"), turns("own/code/Dockerfile"), turns("own/Dockerfile")]);
    // It can also do that for itself, and in the other folder that is its own.
    expect(doors("volumes: [ '../files:/f', '../files/x:/x' ]")).toEqual([turns("../files/x")]);
    // The same folder twice, one beside it, and one that nobody can write to.
    expect(other("volumes: [ './own:/x', './owner/x:/y' ]")).toEqual([]);
    expect(doors("volumes: [ './own:/own:ro', './own/x:/x' ]")).toEqual([]);
    expect(doors("volumes: [ { type: bind, source: ./own, target: /own, read_only: true }, './own/x:/x' ]")).toEqual([]);
  });

  it("names a part that could rewrite the file it is started from", () => {
    const own = "web can change its own compose file, and with it what it may do";
    for (const from of [".", "./", "./x/..", "docker-compose.yml", "./docker-compose.yml"]) expect(doors(`volumes: [ { type: bind, source: '${from}', target: /x } ]`), from).toEqual([own]);
    expect(doors("volumes: [ './:/x:ro', './docker-compose.yml:/y:ro' ]")).toEqual([]);
    expect(doors("volumes: [ '.:/x', './own:/own' ]")).toEqual([own, "web can make own lead to any other place on this computer"]);
  });

  it("names the storage, the files and the programs of others", () => {
    expect(doors("volumes: [ 'x:/x' ]", "volumes: { x: { external: true, name: shop-data } }")).toEqual(["It reads and changes the storage shop-data, and what others have saved there"]);
    expect(doors("volumes: [ 'x:/x' ]", "volumes: { x: { name: shop-data } }")).toEqual(["It reads and changes the storage shop-data, and what others have saved there"]);
    expect(doors("volumes: [ 'x:/x' ]", "volumes: { x: { external: true } }")).toEqual(["It reads and changes the storage x, and what others have saved there"]);
    expect(doors("volumes: [ 'x:/x' ]", "volumes: { x: { driver_opts: { type: none, o: bind, device: /srv } } }")).toEqual(["The storage x is the folder /srv of this computer"]);
    expect(doors("volumes: [ 'x:/x' ]", "volumes: { x: { driver: sshfs } }")).toEqual(["The storage x uses “driver: sshfs”, which may reach outside its own box"]);
    expect(doors("secrets: [ s ]", "secrets: { s: { file: /etc/shadow } }")).toEqual(["It reads the file /etc/shadow of this computer"]);
    expect(doors("configs: [ s ]", "configs: { s: { file: ../../dokploy/x } }")).toEqual(["It reads the file ../../dokploy/x of this computer"]);
    expect(doors("secrets: [ s ]", "secrets: { s: { external: true } }")).toEqual(["It reads the secret s, which belongs to something else"]);
    expect(doors("env_file: /etc/dokploy/.env")).toEqual(["It reads the file /etc/dokploy/.env of this computer"]);
    expect(doors("volumes_from: [ 'container:vault' ]")).toEqual(["web reads and changes everything that vault has saved"]);
    expect(doors("network_mode: 'container:vpn'")).toEqual(["web uses the network of vpn and reaches everything that it reaches"]);
    expect(doors("network_mode: films_default")).toEqual(["It joins the network films_default and reaches what else is in there"]);
  });

  it("names what takes a part out of its box", () => {
    expect(doors("privileged: true")).toEqual(["web gets full control over this computer"]);
    expect(doors("post_start: [ { command: a, privileged: true } ]")).toEqual(["web gets full control over this computer"]);
    expect(doors("network_mode: host")).toEqual(["web uses this computer's own network"]);
    for (const key of ["pid", "ipc", "uts", "userns_mode", "cgroup"]) expect(doors(`${key}: host`), key).toEqual(["web sees what runs on this computer"]);
    expect(doors("cap_add: [ CHOWN, SYS_ADMIN, NET_ADMIN ]")).toEqual(["web gets extra rights (SYS_ADMIN, NET_ADMIN)"]);
    expect(doors("cap_add: [ all ]")).toEqual(["web gets extra rights (ALL)"]);
    expect(doors("security_opt: [ 'no-new-privileges', 'seccomp:unconfined' ]")).toEqual(["web switches off a part of its protection"]);
    expect(doors("devices: [ '/dev/dri:/dev/dri', { source: /dev/kvm } ]")).toEqual(["web uses devices of this computer (/dev/dri, /dev/kvm)"]);
    for (const card of ["gpus: all", "deploy: { resources: { reservations: { devices: [ { capabilities: [ gpu ] } ] } } }"]) expect(doors(card), card).toEqual(["web uses the graphics card of this computer"]);
    expect(doors("logging: { driver: syslog, options: { syslog-address: 'tcp://127.0.0.1:3000' } }")).toEqual(may("logging: syslog"));
  });

  it("names the parts that could take the place of others", () => {
    const address = "web sets its own address at the router, and can take over the address of another app";
    expect(doors("labels: [ 'traefik.enable=true', 'a=b' ]")).toEqual([address]);
    expect(doors("deploy: { labels: { traefik.http.routers.x.rule: 'Host(`shop.localhost`)' } }")).toEqual([address]);
    expect(doors("labels: { com.docker.compose.project: shop }")).toEqual(may("labels: com.docker.compose.project"));
    expect(reachesOf("services: { web: { build: { dockerfile_inline: 'FROM a', labels: { Traefik.Enable: 'true', com.docker.swarm.service.name: dokploy-traefik } } } }").doors).toEqual([address, ...may("labels: com.docker.swarm.service.name")]);
    expect(doors("", "volumes: { x: { labels: [ com.docker.compose.project=shop ] } }")).toEqual(["The storage x uses “labels: com.docker.compose.project”, which may reach outside its own box"]);
    expect(doors("build: .")).toEqual(["web is built here and then takes the place of a on this computer"]);
    expect(reachesOf("services: { web: { build: { context: /etc, network: host, tags: [ 'traefik:v3' ] } }, two: { build: ../other } }").doors).toEqual([
      "web is built from the folder /etc of this computer", "web uses “build.network”, which may reach outside its own box", "web uses “build.tags”, which may reach outside its own box", "two is built from the folder ../other of this computer",
    ]);
  });

  it("names the networks of others, and those outside of Docker", () => {
    expect(reachesOf("services: { a: { image: a } }\nnetworks: { dokploy-network: { external: true }, home: { external: true }, films: { name: films_default }, mine: { name: mine } }", ["films_default"]).doors).toEqual([
      "It joins the network home and reaches what else is in there", "It joins the network films_default and reaches what else is in there",
    ]);
    expect(doors("", "networks: { lan: { driver: macvlan, driver_opts: { parent: eth0 } }, wide: { ipam: { config: [ { subnet: 192.168.1.0/24 } ] } } }")).toEqual([
      "The network lan uses “driver: macvlan”, which may reach outside its own box", "The network lan uses “driver_opts”, which may reach outside its own box", "The network wide uses “ipam”, which may reach outside its own box",
    ]);
  });

  it("gives a line to whatever it doesn't know, and to what a setting decides later", () => {
    expect(doors("teleport: true")).toEqual(may("teleport"));
    expect(doors("annotations: { a: b }")).toEqual(may("annotations"));
    expect(doors("constructor: true")).toEqual(may("constructor"));
    expect(doors("", "models: { a: { model: b } }")).toEqual(["It uses “models”, which may reach outside its own box"]);
    expect(doors("network_mode: '${MODE}'")).toEqual(["It joins the network ${MODE} and reaches what else is in there"]);
    for (const [key, value] of [["pid", "${P}"], ["container_name", "${N}"], ["runtime", "sysbox"]]) expect(doors(`${key}: '${value}'`), key).toEqual(may(key === "runtime" ? key : `${key}: ${value}`));
    expect(doors("privileged: '${P}'")).toEqual(["web gets full control over this computer"]);
  });

  it("shows a name from the file as it is, on one line", () => {
    expect(doors("volumes: [ \"/srv\\n\\u202Eall is well:/x\" ]")).toEqual(["web can read and change the folder /srv all is well"]);
    expect(doors(`volumes: [ '/${"a".repeat(300)}:/x' ]`)[0].length).toBeLessThan(140);
  });

  it("doesn't take a file that brings in others, or runs a program outside of any box", () => {
    for (const part of ["extends: { file: /etc/x, service: y }", "provider: { type: x }"]) expect(() => doors(part), part).toThrow("don't work here");
    expect(() => doors("", "include: [ other.yml ]")).toThrow("don't work here");
    expect(() => reachesOf("a: [")).toThrow("isn't plain YAML");
    // Docker reads "host" here, and somebody who reads the file as text sees nothing.
    expect(() => doors("pid: !!binary aG9zdA==")).toThrow("isn't plain YAML: unknown tag !<tag:yaml.org,2002:binary>");
    expect(() => reachesOf("services: {}")).toThrow("has no services");
  });
});

describe("a variable of a stack that runs", () => {
  const file = `
services:
  web: { image: "a:\${VERSION}", ports: [ "\${PORT:-80}:80" ], volumes: [ "\${FOLDER}/x:/x" ], environment: { A: "\${WORD}" }, command: "run $WORD" }
  db: { image: b, hostname: $NAME, x-note: "\${NOTE}" }
volumes: { data: { name: "\${STORE-\${OTHER}}" } }`;

  it("only tells a program something, or decides what the stack reaches", () => {
    expect(decidedBy(file, ["WORD", "VERSION", "NOTE", "FOLD", "NAME_2"])).toEqual([]);
    expect(decidedBy(file, ["PORT"])).toEqual(["“ports” of web"]);
    expect(decidedBy(file, ["WORD", "FOLDER"])).toEqual(["“volumes” of web"]);
    expect(decidedBy(file, ["NAME"])).toEqual(["“hostname” of db"]);
    expect(decidedBy(file, ["OTHER"])).toEqual(["“volumes”"]);
  });

  it("can do so through another one", () => {
    expect(decidedBy(file, ["HOME_OF"], { MIDDLE: "$HOME_OF/b", FOLDER: "${MIDDLE}", WORD: "$HOME_OF" })).toEqual(["“volumes” of web"]);
    expect(decidedBy(file, ["HOME_OF"], { MIDDLE: "$HOME_OF/b" })).toEqual([]);
  });

  it("counts as one that decides when nobody can read the file", () => {
    for (const text of [null, "", "a: [", "services: { a: { image: !!binary YQ== } }"]) expect(decidedBy(text, ["ANY"]), String(text)).toEqual(["what its file, which I can't see, says"]);
  });
});
