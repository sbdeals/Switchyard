#!/bin/bash
# Copies of everything on this computer, and the way back.
#
# One program for both: what opens a database at night to test a copy is what puts it back for real.
# Switchyard runs it in a helper made from Dokploy's image, with the Docker socket, /etc/dokploy, and the
# folder with the copies at /backups. Every copy has this file in it as restore.sh. Started by hand on a
# computer without Switchyard, it starts that helper itself.
#
#   make                 a copy of everything. REASON=night|owner|before, KEEP=how many stay
#                        ONLY="app app": only of these. FROM=<copy>: also what an app of that copy left behind when it was deleted
#   test <copy>          checksums, and every database opened in a server of its own that is thrown away again
#   one <copy> <app>...  puts apps or databases back as they were
#   all <copy>           puts everything back, also on an empty computer. ADDR=this computer's address, BEFORE=the copy of
#                        how it was until now. After a power cut it goes on by itself, once. GO_ON=1: with what is missing
#   notes <copy>         puts back only what Switchyard itself has written down
#   choose               whether copies can go into this folder. Leaves a mark in it, for when its disk isn't plugged in
#   list                 nothing else than what all of them do at the end: say which copies there are
#
# An app is known by the name Dokploy gave its service or its compose project. What happens is said in lines
# of words with tabs between them, which src/lib/backup/told.ts reads.
set -uo pipefail
umask 077
export LC_ALL=C
tab=$'\t'
say(){ local IFS=$tab; echo "$*"; }
note(){ echo "$*" >&2; }

# ---- things that must not be left behind ----------------------------------------------------------------------------

keeper=switchyard-backup-copy     # copies the files, and remembers in a label who has to be woken
server=switchyard-backup-server   # opens a dump
putter=switchyard-backup-put      # puts files back
part=                             # the copy that is being made
laid=                             # where all that is new lies beside the old, since "remember"
spare=0                           # how much of its disk stays free
child=
woken=0
stopped=                          # it was told to stop, or the computer is being switched off

# Runs something long so that being told to stop gets through at once.
run(){ local code; "$@" <&0 & child=$!; wait "$child"; code=$?; child=; return $code; }

# Everything that was frozen or stopped goes on. The list is written down before the first one is touched,
# in a place that survives this program: src/lib/backup/wake.ts reads it as well.
wake(){ # services: only these, and the list stays. "-": nobody yet
  local list one ids=""
  list=$(docker inspect -f '{{index .Config.Labels "switchyard.wakes"}}' $keeper 2>/dev/null) || { docker ps -q >/dev/null 2>/tmp/words; return; }
  for one in $list; do case $one in frozen:*) ids="$ids ${one#*:}" ;; esac; done
  [ -z "$ids" ] || docker unpause $ids >/dev/null 2>&1
  woken=$(date +%s%N)
  # As long as Docker can't say anything about its services it can't start them either, and nobody else has this list.
  case $list in *service:*) docker service ls -q >/dev/null 2>/tmp/words || return 1 ;; esac
  case $list in *beside:*) settle || return 1 ;; esac
  # What was written down first about somebody says how it was: after that, this program had switched it off.
  for one in $(printf '%s\n' $list $(noted /also) | awk -F = '!seen[$1]++'); do
    case $one in
      stopped:*)
        [ $# = 0 ] || continue
        one=${one#*:}; { docker update --restart "${one#*=}" "${one%%=*}"; docker start "${one%%=*}"; } >/dev/null 2>&1 ;;
      service:*)
        one=${one#*:}
        [ $# = 0 ] || case " $* " in *" ${one%=*} "*) ;; *) continue ;; esac
        # Somebody may have started it with other settings meanwhile.
        [ "$(much "${one%=*}")" != 0 ] || scale "$one" ;;
    esac
  done
  [ $# != 0 ] || docker rm -f $keeper >/dev/null 2>&1
}
# How many of a service should run. Instead of a number, one can run once on "every" computer: it is off while it may run on none.
nowhere=node.labels.switchyard==off
much(){ docker service inspect -f '{{if .Spec.Mode.Global}}{{$n := "every"}}{{with .Spec.TaskTemplate.Placement}}{{range .Constraints}}{{if eq . "'$nowhere'"}}{{$n = "0"}}{{end}}{{end}}{{end}}{{$n}}{{else}}{{.Spec.Mode.Replicated.Replicas}}{{end}}' "$1" 2>/dev/null; }
scale(){ # service=how many
  case $1,$(much "${1%=*}") in
    *=every,0) docker service update -d --constraint-rm $nowhere "${1%=*}" ;;
    *=0,every) docker service update -d --constraint-add $nowhere "${1%=*}" ;;
    *) docker service scale -d "$1" ;;
  esac >/dev/null
}
remember(){ # list, then more words for "docker run"
  local list=$1; shift; laid=
  docker rm -f $keeper >/dev/null 2>&1
  docker run -d --name $keeper --label switchyard.managed=true --label "switchyard.wakes=$list" --init --no-healthcheck --network none --log-driver none --volumes-from "$me" "$@" --entrypoint sleep "$img" infinity >/dev/null 2>/tmp/words
}
# What was written down in the keeper later on. 1: nothing. 2: nobody can say.
noted(){ # path
  docker cp "$keeper:$1" - 2>/tmp/noted | tar -xO 2>/dev/null && return 0
  grep -q "Could not find the file" /tmp/noted && return 1; return 2
}
# Where something new was laid beside the old.
besides(){ docker inspect -f '{{index .Config.Labels "switchyard.wakes"}}' $keeper 2>/dev/null | tr ' ' '\n' | sed -n 's/^beside://p'; }

# What was laid beside an app's files changes places with them: everywhere if all of it was complete, nowhere if not.
# It can be cut off at any moment, also by the power, and is finished the next time.
settle(){
  local one what laid go="" stays home
  what=$(noted /complete); case $? in 0) go=1 ;; 1) ;; *) return 1 ;; esac
  if noted /settled >/dev/null; then say changed; return 0; fi
  # A place that nothing could be laid into isn't in this list. There is none as long as something is missing, and then all goes that was laid.
  laid=$(noted /laid) || { [ $? = 1 ] && laid=$(besides); } || return 1
  for one in $laid; do
    # One that isn't there yet has to be made as it was, which only "beside" can do.
    if [ -z "$go" ]; then ! { [[ $one == /* ]] || docker volume inspect "$one" >/dev/null 2>&1; } || into "$one" 'rm -rf $new'; continue; fi
    still_off "$one" || return 1
    # Docker keeps most volumes in a folder of their own, and there it is this folder that changes places. Whoever was
    # started since that look goes on with the old files and never sees a new one, also when it opens or writes others.
    # A database would mix its own into them, and then both are lost.
    home=$(docker volume inspect -f '{{if and (eq .Driver "local") (not .Options)}}{{.Mountpoint}}{{end}}' "$one" 2>/dev/null)
    if [ -n "$home" ]; then
      into "${home%/*}" '
        old=/to/.switchyard-old
        { [ -d /to/_data ] || [ -d $new ]; } && [ -w /to ] || exit 3
        [ ! -d /to/_data/.switchyard-new ] || { rm -rf $new; mv -T /to/_data/.switchyard-new $new; }
        [ ! -d $new ] || { rm -rf $old; [ ! -d /to/_data ] || mv -T /to/_data $old; mv -T $new /to/_data; }
        sync -f /to; rm -rf $old' 2>/tmp/words
      # Where nobody gets at that folder, it is done from the inside.
      case $? in 0) continue ;; 3|125) ;; *) return 1 ;; esac
    fi
    [ "$one" = /etc/dokploy ] && stays='! -name logs ! -name volume-backups' || stays=
    into "$one" '
      old=/to/.switchyard-old gone=/to/.switchyard-gone
      names(){ find "$@" -printf "%f\0" | sort -z; }
      there="/to -mindepth 1 -maxdepth 1 ! -path $new ! -path $old ! -path $gone $STAYS"
      if [ -d $new ] && [ ! -d $gone ]; then
        mkdir -p $old; names $new -mindepth 1 -maxdepth 1 >$old/.switchyard-names
        find $there -exec mv -t $old {} +; mv $old $gone
      fi
      if [ -d $new ]; then
        chown --reference=$new /to; chmod --reference=$new /to
        # Cut off in here, an app may have started since, and written something. Only what was put here stays.
        names $new -mindepth 1 -maxdepth 1 | comm -z -13 - $gone/.switchyard-names >/tmp/put
        names $there | comm -z -23 - /tmp/put | (cd /to && xargs -0 -r rm -rf --)
        find $new -mindepth 1 -maxdepth 1 -exec mv -t /to {} +; rmdir $new
      fi
      sync -f /to; rm -rf $gone' -e "STAYS=$stays" 2>/tmp/words || return 1
  done
  [ -n "$go" ] || return 0
  # Whoever was there before all of it was done has files open that are gone.
  still_off $(besides) || return 1
  [ -z "$what" ] || mark "done" "$what"
  echo >/tmp/settled; docker cp -q /tmp/settled "$keeper:/settled" 2>/tmp/words || return 1
  say changed
}
complete(){ # what it is, if "all" has to know later that it is done
  # First all of it has to be on the disk.
  docker exec $keeper bash -c 'printf %s "$2" >/laid && sync && printf %s "$1" >/complete && sync' bash "${1:-}" "$laid" 2>/tmp/words
}

# Runs a few words of shell with an app's saved data at /to.
into(){ # volume, words, more for "docker run"
  local v=$1 words=$2; shift 2
  docker rm -f $putter >/dev/null 2>&1
  run docker run --rm --name $putter --label switchyard.managed=true --no-healthcheck --network none --log-driver none --volumes-from "$me" -v "$v:/to" "$@" --entrypoint bash "$img" \
    -c 'set -eo pipefail; new=/to/.switchyard-new; '"$words" </dev/null
}
drop_server(){
  docker rm -fv $server >/dev/null 2>&1
  docker volume ls -q -f "name=^$server" | xargs -r docker volume rm >/dev/null 2>&1
}
lasting(){ case ${command:-} in all|notes) true ;; *) false ;; esac; }                 # goes on after a power cut
once(){ ! lasting || docker update --restart no "$me" >/dev/null 2>&1; }                 # but not after this
tidy(){
  local code=$?
  trap '' TERM INT HUP
  # Told to stop, only "all" goes on when the computer is on again, and only if files have changed already.
  [ -z "$stopped" ] || { [ "${command:-}" = all ] && finished files; } || { stopped=; once; }
  [ ! -e /tmp/full ] || say failed room 0 "$(free /backups)" "$spare"
  [ -z "$child" ] || kill "$child" 2>/dev/null
  wake && forget_unchanged
  docker rm -f $putter >/dev/null 2>&1
  drop_server
  [ -z "$part" ] || rm -rf "$part"
  [ -n "$stopped" ] || once
  [ -e /tmp/unfinished ] || cp /backups/.unfinished /tmp/unfinished 2>/dev/null
  [ $code = 0 ] || say_unfinished
}

# ---- "all" can be cut off -------------------------------------------------------------------------------------------
# Once files have changed places, this computer is half as it was and half as it is, until all of the rest is done. So it
# is written down what is, here and beside the copies. After a power cut "all" goes on with it by itself, once.
# After that it needs somebody who says so.

mark(){ # words. Only while it is written down at all
  [ -e /tmp/unfinished ] || return 0
  say "$@" >>/tmp/unfinished; sync /tmp/unfinished
  # The folder with the copies may be one that nobody can write into.
  { cp /tmp/unfinished /backups/.unfinished.new && sync /backups/.unfinished.new && mv /backups/.unfinished.new /backups/.unfinished && sync -f /backups; } 2>/dev/null
  return 0
}
finished(){ grep -qsxF "done$tab$1" /tmp/unfinished; }
unfinished(){ awk -F '\t' -v key="$1" '$1 == key { print $2 }' /tmp/unfinished 2>/dev/null; }
forget(){ rm -f /tmp/unfinished /backups/.unfinished; sync -f /backups; return 0; } 2>/dev/null
# Cut off before the first file changed places, nothing is unfinished.
forget_unchanged(){ [ ! -e /tmp/unfinished ] || finished files || forget; }
say_unfinished(){ # its copy, the one from before, since when, what is done and which parts of the copy still aren't back, and what went wrong at last
  [ ! -e /tmp/unfinished ] || awk -F '\t' '{ one[$1] = $2 } $1 == "go" { why = "" } $1 == "failed" { why = substr($0, 7) } $1 == "done" { all = all (all == "" ? "" : ",") $2 }
    $1 == "later" { waits = waits ",not:" $2 } $1 == "done" && $2 == "later" { waits = "" } $1 == "problem" { lost = lost ",not:" $4 }
    END { print "unfinished\t" one["copy"] "\t" one["before"] "\t" one["since"] "\t" all waits lost why }' /tmp/unfinished
}

# ---- small things ---------------------------------------------------------------------------------------------------

give_up(){ say failed "$@"; ! finished files || mark failed "$@"; exit 1; }
last_words(){ grep . /tmp/words 2>/dev/null | tail -n 1 | tr '\t' ' ' | cut -c1-300; }
free(){ df -B1 --output=avail "$1" | tail -n 1 | tr -d ' '; }
# What stays free on a disk: a twentieth of it, at least 1 GB and at most 5 GB.
reserve(){ local r; r=$(($(df -B1 --output=size "$1" | tail -n 1) / 20)); [ $r -ge 1000000000 ] || r=1000000000; [ $r -le 5000000000 ] || r=5000000000; echo $r; }
about(){ awk -F '\t' -v key="$2" '$1 == key { print $2; exit }' "$1/about.tsv" 2>/dev/null; }
# Whose containers these are: a line for each, with its id, its state, its app, what it is called, and at the end the
# service it is a task of, if it is one. Docker gives a container the labels of its image, too, so an image can call
# itself a part of any app. Only Swarm gives names like shop.1.<25 letters and numbers>: there Swarm's labels count, and
# everywhere else those of Compose. (With ".Id", Docker would write "<no value>" for a label that isn't there.)
who(){ # containers
  [ $# = 0 ] || docker inspect -f '{{.ID}}{{"\t"}}{{.State.Status}}{{"\t"}}{{slice .Name 1}}{{with .Config.Labels}}{{"\t"}}{{index . "com.docker.swarm.service.name"}}{{"\t"}}{{index . "com.docker.stack.namespace"}}{{"\t"}}{{index . "com.docker.compose.project"}}{{end}}' "$@" 2>/dev/null | awk -F '\t' '{
    service = $4; if (index($3, service ".") != 1 || substr($3, length($3) - 25) !~ /^\.[a-z0-9]+$/) service = ""
    if (service == "") app = $6 == "" ? $3 : $6; else app = $5 != "" && index(service, $5 "_") == 1 ? $5 : service
    print $1 "\t" $2 "\t" app "\t" (service == "" ? $3 : service) "\t" service }'
}
tasks(){ local service=$1; shift; who $(docker ps -q "$@" -f "label=com.docker.swarm.service.name=$service") | awk -F '\t' -v service="$service" '$5 == service { print $1 }'; }
composed(){ local app=$1; shift; who $(docker ps -q "$@" -f "label=com.docker.compose.project=$app") | awk -F '\t' -v app="$app" '$3 == app && $5 == "" { print $1 }'; }
running(){ tasks "$1" -f status=running | head -n 1; }
# The newest container of a service or with this name, also when it is off.
container(){ local id; id=$(tasks "$1" -a | head -n 1); [ -n "$id" ] || id=$(docker ps -aq -f "name=^/?$1\$" | head -n 1); echo "$id"; }
within(){ case ",$2," in *",$1,"*) true ;; *) false ;; esac; }
# What the command `up` starts beside Dokploy. Everything else of Switchyard is made when it is needed.
own_containers(){ docker ps -a --format '{{.Names}}' | grep -xE 'dokploy-traefik|switchyard(-traefik|-panel|-starter|-http-logs)?'; }
# When the computer was switched on just now, Docker answers before it knows its services.
ready(){ [ "$(docker info -f '{{.Swarm.LocalNodeState}}' 2>/dev/null)" = inactive ] || before "$(($(date +%s) + 120))" docker service ls -q; }

# For programs that ask Docker itself: what is in a command line can be read by everybody on this computer.
api='const docker = (method, path, body) => new Promise((resolve, reject) => {
  const call = require("node:http").request({ socketPath: "/var/run/docker.sock", method, path, headers: { "content-type": "application/json" } }, (res) => {
    let text = ""; res.on("data", (piece) => (text += piece)).on("end", () => {
      const said = text ? JSON.parse(text) : null;
      if (res.statusCode === 404 && method === "GET") resolve(null);
      else if (res.statusCode >= 400) reject(new Error(said?.message ?? res.statusCode)); else resolve(said);
    });
  });
  call.on("error", reject); call.end(body && JSON.stringify(body));
});
const fail = (error) => { console.error(error.message); process.exit(1); };
const get = async (image) => {
  if (await docker("GET", `/images/${encodeURIComponent(image)}/json`)) return image;
  // The very same one may not be offered anymore.
  for (const name of new Set([image, image.replace(/@sha256:.*/, "")])) {
    try { require("node:child_process").execFileSync("docker", ["pull", "-q", name], { stdio: ["ignore", "ignore", "pipe"] }); return name; } catch (error) { if (!name.includes("@")) throw error; }
  }
};
'

# ---- databases ------------------------------------------------------------------------------------------------------
# All commands run inside the database's own container, with the settings it has there: no password leaves it.

value='v(){ eval "x=\${$1:-}; f=\${$1_FILE:-}"; [ -z "$f" ] || x=$(cat "$f"); printf %s "$x"; }; '
pg=$value'export PGUSER=$(v POSTGRES_USER); export PGUSER=${PGUSER:-postgres} PGPASSWORD=$(v POSTGRES_PASSWORD) PGOPTIONS="-c statement_timeout=0"; '
my=$value'p=$(v MARIADB_ROOT_PASSWORD); export MYSQL_PWD=${p:-$(v MYSQL_ROOT_PASSWORD)}; sql=$(command -v mariadb || command -v mysql); dump=$(command -v mariadb-dump || command -v mysqldump); '
# Its programs ask for the password if they aren't told, and take the first line that comes in for the answer.
mo=$value'u=$(v MONGO_INITDB_ROOT_USERNAME); sh=$(command -v mongosh || command -v mongo)
  as(){ if [ -z "$u" ]; then "$@"; else { v MONGO_INITDB_ROOT_PASSWORD; echo; cat; } | "$@" -u "$u" --authenticationDatabase admin; fi; }; '
# Databases that belong to the server itself.
own="'mysql','sys','information_schema','performance_schema'"

engine(){ # container -> which kind of database it is, or nothing
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | awk '
    /^PG_MAJOR=/ { print "postgres"; exit } /^MARIADB_VERSION=/ { print "mariadb"; exit } /^MYSQL_MAJOR=/ { print "mysql"; exit }
    /^MONGO_MAJOR=/ { print "mongo"; exit } /^REDIS_VERSION=/ { print "redis"; exit }'
}

# Writes a dump next to the name given: every database of the server, and who may use them.
dump(){ # engine container path-inside-the-copy
  local db names i=0
  case $1 in
    postgres)
      run dumped "$3.roles.sql" docker exec "$2" sh -c "$pg"'exec pg_dumpall --roles-only' || return 1
      names=$(docker exec "$2" sh -c "$pg"'exec psql -d template1 -Atc "select datname from pg_database where datallowconn and not datistemplate order by oid"' 2>/tmp/words) || return 1
      while IFS= read -r db <&3; do
        i=$((i + 1))
        run dumped "$3.$i.pgdump" docker exec "$2" sh -c "$pg"'exec pg_dump -Fc -d "$1"' sh "$db" || return 1
      done 3<<<"$names" ;;
    mysql|mariadb)
      # Users are written so that one who is there already stays as they are.
      run dumped "$3.users.sql" docker exec "$2" sh -c "$my"'
        hex=; [ "$1" = mariadb ] || hex="set print_identified_with_as_hex = 1;"
        "$sql" -uroot -N -e "select concat(quote(user), \"@\", quote(host)) from mysql.user where user not in (\"root\", \"\", \"mariadb.sys\", \"healthcheck\") and user not like \"mysql.%\"" | while IFS= read -r who; do
          "$sql" -uroot -N -r -e "$hex show create user $who; show grants for $who" || exit 1
        done | sed "s/^CREATE USER /CREATE USER IF NOT EXISTS /; s/\$/;/"' sh "$1" || return 1
      run dumped "$3.sql.gz" docker exec "$2" sh -c "$my"'
        set -- $([ "$1" = mariadb ] || echo --set-gtid-purged=OFF)
        names=$("$sql" -uroot -N -e "select schema_name from information_schema.schemata where schema_name not in ('"$own"')") || exit 1
        [ -n "$names" ] || exit 0
        IFS="
"; exec "$dump" -uroot "$@" --single-transaction --quick --hex-blob --routines --events --databases $names' sh "$1" || return 1 ;;
    mongo) run dumped "$3.mongo.gz" docker exec "$2" sh -c "$mo"'as mongodump --quiet --archive --gzip' || return 1 ;;
  esac
}
dumped(){ # path-inside-the-copy command...
  local to=$1; shift
  case $to in
    *.sql.gz) "$@" 2>/tmp/words | gzip -1 | keep "$to" ;;
    *) "$@" 2>/tmp/words | keep "$to" ;;
  esac
}

# What a server of the same kind needs: its settings, the place of its files, and secrets only its container can read.
# An image can bring more places along, and an owner can keep something else in one: no dump has that.
describe(){ # container, engine, how it was in a copy: that has the secrets if nobody can look into the container
  docker inspect "$1" | node -e '
    const [{ Id, Config, Mounts }] = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const { Image, Entrypoint, Cmd, Env, User, WorkingDir } = Config;
    const secrets = {}, before = process.argv[2] ? JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8")).secrets : {};
    for (const [, path] of Env.map((line) => /^\w+_FILE=(\/run\/secrets\/.+)$/.exec(line)).filter(Boolean)) {
      try { secrets[path] = require("node:child_process").execFileSync("docker", ["exec", Id, "cat", path], { stdio: ["ignore", "pipe", "ignore"] }).toString("base64"); } catch { if (before[path]) secrets[path] = before[path]; }
    }
    const set = (name) => Env.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);
    const folders = { postgres: [set("PGDATA") || "/var/lib/postgresql/data", set("POSTGRES_INITDB_WALDIR")], mongo: ["/data/db"] }[process.argv[1]] ?? ["/var/lib/mysql"];
    const isIn = (path, folder) => `${path}/`.startsWith(`${folder}/`);
    // The innermost counts: Postgres 18 has its files in a storage that lies inside of another one, which its image brings along.
    const homes = folders.filter(Boolean).flatMap((path) => Mounts.filter((m) => isIn(path, m.Destination)).sort((a, b) => b.Destination.length - a.Destination.length).slice(0, 1));
    console.log(JSON.stringify({
      engine: process.argv[1], Image, Entrypoint, Cmd, Env, User, WorkingDir, secrets,
      // A volume, or a folder of this computer. Some letters mean something else in the lists of this program.
      volumes: [...new Set(homes)].map((m) => ({ name: m.Type === "volume" ? m.Name : m.Source, at: m.Destination })).filter(({ name }) => /^[^\s:*?[\]\\]+$/.test(name)),
      files: Mounts.filter((m) => m.Type === "bind" && !m.Source.endsWith("docker.sock") && !secrets[m.Destination] && !homes.some((home) => isIn(m.Destination, home.Destination))).map((m) => `${m.Source}:${m.Destination}:ro`),
    }));' "$2" ${3:+"$3"}
}

# An empty server of the kind that is described, without a network: nobody else can write into it.
start_server(){ # description, which try this is
  drop_server
  node -e "$api"'
    const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
    const [, file, name] = process.argv;
    process.umask(0o022);
    const { engine, Image, Entrypoint, Cmd, Env, User, WorkingDir, secrets, volumes, files } = JSON.parse(readFileSync(file, "utf8"));
    const words = [...(Entrypoint ?? []).slice(1), ...(Cmd ?? [])];
    // A replica set waits for its other members; a big cache is of no use for one evening.
    const start = engine === "mongo" ? ["mongod", "--wiredTigerCacheSizeGB", "0.25"] : words;
    if (/^(mysql|maria)dbd?$|^mysqld$/.test(start[0])) start.push("--performance-schema=OFF", "--innodb-buffer-pool-size=64M");
    // While everything is put back, what Dokploy keeps for its apps lies beside that of today until all of it changes places.
    const kept = "/etc/dokploy", laid = `${kept}/.switchyard-new`;
    const mounts = files.map((line) => /^(.+):([^:]+):ro$/.exec(line)).map(([, from, Target]) => ({ Type: "bind", Source: from.startsWith(`${kept}/`) && existsSync(laid) ? laid + from.slice(kept.length) : from, Target, ReadOnly: true }));
    (async () => {
      const image = await get(Image);
      const create = () => docker("POST", `/containers/create?name=${name}`, {
        Image: image, Env, User, WorkingDir, Cmd: start, ...(Entrypoint?.length ? { Entrypoint: Entrypoint.slice(0, 1) } : {}),
        Labels: { "switchyard.managed": "true" }, Healthcheck: { Test: ["NONE"] },
        HostConfig: {
          NetworkMode: "none", OomScoreAdj: 1000, ShmSize: 256 << 20,
          Binds: volumes.map(({ at }, i) => `${name}-${i}:${at}`), Mounts: mounts,
        },
      }).catch((error) => {
        // A folder of the owner is on no other computer, and it may do without.
        const at = mounts.findIndex(({ Source }) => error.message.endsWith(`path does not exist: ${Source}`));
        if (at < 0) throw error;
        mounts.splice(at, 1); return create();
      });
      await create();
      for (const [path, content] of Object.entries(secrets)) {
        mkdirSync("/tmp/secret/run/secrets", { recursive: true });
        writeFileSync(`/tmp/secret${path}`, Buffer.from(content, "base64"), { mode: 0o444 });
      }
      if (Object.keys(secrets).length) require("node:child_process").execFileSync("docker", ["cp", "-q", "/tmp/secret/run", `${name}:/`], { stdio: ["ignore", "ignore", "inherit"] });
      await docker("POST", `/containers/${name}/start`);
    })().catch(fail);' "$1" $server 2>/tmp/words
  local code=$?; rm -rf /tmp/secret
  [ $code = 0 ] || return 1
  # While it prepares its files, another program is the first one in there.
  local i
  for i in $(seq 600); do
    if [ $((i % 4)) = 0 ] && [ "$(docker inspect -f '{{.State.Running}}' $server 2>/dev/null)" != true ]; then
      docker logs --tail 3 $server >/tmp/words 2>&1
      # A busy computer or a slow disk can be too much for the first start, which has a time limit in some images. On files
      # that are only half made, no other start ever sets the password. So the next one begins with none.
      [ "${2:-1}" -lt 3 ] || return 1
      start_server "$1" $((${2:-1} + 1)); return
    fi
    docker exec $server sh -c 'grep -qE "^(postgres|mysqld|mariadbd|mongod)" /proc/1/comm' 2>/dev/null && ask "$(json "$1" engine)" ping >/dev/null 2>&1 && return 0
    run sleep 0.5
  done
  echo "It didn't start within five minutes." >/tmp/words; return 1
}
json(){ node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]' "$1" "$2"; }

# "ping": does it answer? "count": how many databases and tables it has.
ask(){ # engine question
  case $1-$2 in
    postgres-ping) docker exec $server sh -c "$pg"'exec pg_isready -q -h 127.0.0.1 -d template1' ;;
    postgres-count)
      docker exec $server sh -c "$pg"'set -e
        psql -d template1 -Atc "select datname from pg_database where datallowconn and not datistemplate" >/tmp/names
        while IFS= read -r db; do PGDATABASE=$db psql -Atc "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('"'r','p'"') and n.nspname not in ('"'pg_catalog','information_schema'"')" </dev/null; done </tmp/names' | awk '{ n += $1 } END { print NR, n }' ;;
    mysql-ping|mariadb-ping) docker exec $server sh -c "$my"'exec "$sql" -uroot -h 127.0.0.1 -e "select 1" || exec "$sql" -uroot -e "select 1"' ;;
    mysql-count|mariadb-count) docker exec $server sh -c "$my"'exec "$sql" -uroot -N -e "select count(distinct s.schema_name), count(t.table_name) from information_schema.schemata s left join information_schema.tables t on t.table_schema = s.schema_name where s.schema_name not in ('"$own"')"' | tr '\t' ' ' ;;
    mongo-ping) docker exec $server sh -c "$mo"'as "$sh" --quiet --eval "db.runCommand({ ping: 1 }).ok"' ;;
    mongo-count) docker exec $server sh -c "$mo"'as "$sh" --quiet --eval "const names = db.adminCommand({ listDatabases: 1 }).databases.map((d) => d.name).filter((n) => ![\"admin\", \"config\", \"local\"].includes(n)); print(names.length + \" \" + names.reduce((n, name) => n + db.getSiblingDB(name).getCollectionNames().length, 0))"' ;;
  esac
}

# Fills the empty server from the files of a dump.
fill(){ # engine files-of-the-dump
  local file db
  case $1 in
    postgres)
      # Somebody who is there already keeps their password.
      awk -v q="'" '/^CREATE ROLE /{ who = substr($0, 13); sub(/;$/, "", who); gsub(q, q q, who); print "DO $role$ BEGIN IF to_regrole(" q who q ") IS NULL THEN" }
        { print } /^ALTER ROLE .* WITH /{ print "END IF; END $role$;" }' "$2.roles.sql" | quietly docker exec -i $server sh -c "$pg"'exec psql -q -v ON_ERROR_STOP=1 -d template1' || return 1
      for file in "$2".*.pgdump; do
        db=$(docker exec -i $server pg_restore -l <"$file" 2>/tmp/words | sed -n 's/^; *dbname: //p')
        [ -n "$db" ] || return 1
        echo 'DROP DATABASE IF EXISTS :"db";' | quietly docker exec -i $server sh -c "$pg"'exec psql -q -v ON_ERROR_STOP=1 -v db="$1" -d template1' sh "$db" || return 1
        quietly docker exec -i $server sh -c "$pg"'exec pg_restore -C --exit-on-error -d template1' <"$file" || return 1
      done ;;
    mysql|mariadb)
      gunzip -c "$2.sql.gz" | quietly docker exec -i $server sh -c "$my"'exec "$sql" -uroot' || return 1
      quietly docker exec -i $server sh -c "$my"'exec "$sql" -uroot' <"$2.users.sql" || return 1 ;;
    mongo)
      # The users come last: once they are back, the server doesn't know the one any more who is doing this.
      for db in --nsExclude --nsInclude; do
        quietly docker exec -i $server sh -c "$mo"'as mongorestore --archive --gzip --drop "$1"' sh "$db=admin.*" <"$2.mongo.gz" && continue
        grep "Failed: " /tmp/words >/tmp/failed && mv /tmp/failed /tmp/words   # after that it only counts
        return 1
      done ;;
  esac
}
quietly(){ "$@" >/dev/null 2>/tmp/words; }

# ---- making a copy --------------------------------------------------------------------------------------------------

# Writes what comes in as a file of the copy, and its checksum as it was before the disk had it.
keep(){ local sum; sum=$(tee "$part/$1" | sha256sum | cut -c1-64) && echo "$sum  $1" >>"$part/SHA256SUMS"; }
row(){ say "$@" >>"$part/parts.tsv"; }
cover(){ # name of a dump: the files of that database don't have to be copied, only how their volume was made
  local v
  for v in $(volumes_of "$part/databases/$1.json"); do
    covered="$covered$v "
    [[ $v != /* ]] || continue
    docker volume inspect "$v" | keep "volumes/$v.json"
    awk -F '\t' -v v="$v" '$1 == v { print $2 }' /tmp/volumes >>/tmp/covered
  done
}
# A dump has all of it, or an image brought it along and nobody has ever put anything there.
needless(){ [[ $covered == *" $1 "* ]] || { nameless "$1" && into "$1" '[ -z "$(find /to ! -type d -print -quit)" ]' 2>/dev/null; }; }
missing(){ say problem "$1" "$2" "$3" "$4"; row missing "$2" "$3" 0 "$4"; }
size(){ local file n=0; for file in "$@"; do [ ! -f "$file" ] || n=$((n + $(stat -c %s "$file"))); done; echo $n; }

# Who uses what: "volume|folder", its name, the app.
uses(){
  local all; all=$(docker ps -aq)
  [ -z "$all" ] || { who $all; docker inspect -f '{{$id := .Id}}{{range .Mounts}}{{$id}}{{if eq .Type "volume"}}{{"\t"}}volume{{"\t"}}{{.Name}}{{else}}{{"\t"}}folder{{"\t"}}{{.Source}}{{end}}{{"\n"}}{{end}}' $all 2>/dev/null; } \
    | awk -F '\t' 'NF > 3 { app[$1] = $3; next } NF == 3 { print $2 "\t" $3 "\t" app[$1] }'
  docker service ls -q 2>/dev/null | xargs -r docker service inspect -f '{{$app := .Spec.Name}}{{with index .Spec.Labels "com.docker.stack.namespace"}}{{$app = .}}{{end}}{{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{if eq (print .Type) "volume"}}volume{{else}}folder{{end}}{{"\t"}}{{.Source}}{{"\t"}}{{$app}}{{"\n"}}{{end}}' 2>/dev/null
}
users(){ awk -F '\t' -v kind="$1" -v name="$2" '$1 == kind && $2 == name && !seen[$3]++ { printf "%s%s", (n++ ? "," : ""), $3 }' /tmp/uses; }
wanted(){ # apps -> whether this copy is about one of them
  local app; [ -n "${ONLY:-}" ] || return 0
  for app in $ONLY; do within "$app" "$1" && return 0; done; return 1
}

# Copies in two rounds: everything while the app goes on, then, while it is frozen, only what changed since.
# So it stands still for a moment, however much it has. $1: the file, $2: which round, then more words for "tar".
copy_files='
  set -o pipefail; umask 077
  if [ "$2" = 1 ]; then sync -f /v; from=$(($(date +%s) - 2)); fi
  sum=$(tar -C /v --exclude=./.switchyard-* "${@:3}" --numeric-owner --acls --xattrs -S -g /tmp/seen -cf - . 2>/tmp/words | { tee "$1" || echo full >/tmp/full; } | sha256sum; exit ${PIPESTATUS[0]}); code=$?
  if [ "$2" = 1 ]; then
    # Changes in the same moment as the start would look older than it.
    sed -zi "1s/[0-9]*\$/$from/" /tmp/seen; sync -f /v /backups
  fi
  # Something changed meanwhile: the second round has it. In the folder of Dokploy, Dokploy itself and the router go on writing.
  [ $code != 1 ] || [ "$2$3" = 2 ] || code=0
  [ ! -e /tmp/full ] || code=9
  tail -n 1 /tmp/words >&2; echo "${sum%% *}"; exit $code'

stem(){ [ "$1" = /etc/dokploy ] && echo etc-dokploy || echo "volumes/$1"; }
copy_volume(){ # volume, or the folder of Dokploy. Sets "frozen" to how many milliseconds its apps stood still
  local v=$1 file mount=$1:/v:ro,nocopy who=awake last=off without="" before after ids id name t0 sum1 sum2 how
  file=$(stem "$v")
  # Apps have files in there, too, and some of them a database. If one of them starts again and again, or has so much that it
  # can't stand still for all of it, the settings of all apps can't be left out because of that, nor can everybody be switched off.
  if [ "$v" = /etc/dokploy ]; then
    mount=$v:/v:ro who=guests last="anyway live" without="--ignore-failed-read --exclude=./logs --exclude=./volume-backups --exclude=./volume-backup-lock* --exclude=./*/*/code/.git"
  fi
  for how in frozen frozen $last; do
    t0=$(date +%s%N); sum2=; before=; ids=
    if [ $how = off ]; then
      # It is started again and again, for example because it crashes each time. So it is switched off for this long.
      switch_off "" "$v" -v "$mount" || { wake; return 1; }
    else
      [ $how = live ] || before=$($who "$v"); ids=$(awk '{ print $1 }' <<<"$before")
      remember "$(for id in $ids; do printf 'frozen:%s ' "$id"; done)" -v "$mount" || return 1
    fi
    run docker exec $keeper bash -c "$copy_files" bash "$part/$file.1.tar" 1 $without >/tmp/sum 2>/tmp/words || { wake; return 1; }
    sum1=$(cat /tmp/sum); [ $how = off ] || t0=$(date +%s%N)
    if [ -z "$ids" ] || docker pause $ids >/dev/null 2>/tmp/words || [ $how = anyway ]; then
      run $([ $how = live ] || echo timeout 300) docker exec $keeper bash -c "$copy_files" bash "$part/$file.2.tar" 2 $without >/tmp/sum 2>/tmp/words && sum2=$(cat /tmp/sum)
    fi
    [ $how != off ] || after=$(awake "$v")
    wake; frozen=0; [ -z "$ids" ] && [ $how != off ] || frozen=$(((woken - t0) / 1000000))
    [ $how = off ] || after=$($who "$v")
    # Somebody who came or went meanwhile could have written something.
    if [ -n "$sum2" ] && { [ "$after" = "$before" ] || [ $how = anyway ] || [ $how = live ]; }; then
      printf '%s  %s\n' "$sum1" "$file.1.tar" "$sum2" "$file.2.tar" >>"$part/SHA256SUMS"
      [[ $v == /* ]] || docker volume inspect "$v" | keep "$file.json"
      # Without a name of its own, only the place in its container says what it was.
      if [[ $v =~ ^[0-9a-f]{64}$ ]]; then
        IFS=$tab read -r id _ _ name _ < <(who $(docker ps -aq -f "volume=$v"))
        docker inspect -f '{{range .Mounts}}{{.Destination}}{{"\t"}}{{.Name}}{{"\n"}}{{end}}' "$id" | awk -F '\t' -v v="$v" -v name="$name" '$2 == v { print name "\t" $1; exit }' | keep "$file.at"
      fi
      return 0
    fi
    run sleep 2
  done
  [ -s /tmp/words ] || echo "Something else was writing into it all the time." >/tmp/words
  return 1
}
# Who could be writing into a volume right now, and since when.
awake(){ docker ps -q -f "volume=$1" -f status=running | since; }
since(){ xargs -r docker inspect -f '{{.Id}} {{.State.StartedAt}} {{.Name}}' 2>/dev/null | grep -v " /$keeper\$" | sort; }
# The same for whoever has a folder of an app in the one of Dokploy.
guests(){ docker ps -q -f status=running | xargs -r docker inspect -f '{{$id := .Id}}{{range .Mounts}}{{.Source}}{{"\t"}}{{$id}}{{"\n"}}{{end}}' 2>/dev/null | has "$1/compose" "$1/applications" | since; }

# Switchyard itself is never frozen: nobody would be there to wake it. Its notes are one SQLite file, which SQLite can copy while it is used.
copy_notes(){ # volume
  local v=$1 file=volumes/$1
  remember "" -v "$v:/v" || return 1
  run docker exec $keeper bash -c '
    set -eo pipefail; umask 077; mkdir /tmp/notes; cd /tmp/notes
    if [ -f /v/switchyard.db ]; then
      node -e "const { DatabaseSync, backup } = require(\"node:sqlite\"); const db = new DatabaseSync(\"/v/switchyard.db\"); backup(db, \"switchyard.db\").then(() => db.close())" 2>/tmp/words || { cat /tmp/words >&2; exit 1; }
      chown --reference=/v/switchyard.db switchyard.db; chmod --reference=/v/switchyard.db switchyard.db
    fi
    tar -C /v --numeric-owner --exclude="./switchyard.db*" -cf - . | tee "$1.1.tar" | sha256sum
    ls | tar -C /tmp/notes --numeric-owner -cf - -T - | tee "$1.2.tar" | sha256sum' bash "$part/$file" >/tmp/sum 2>/tmp/words || { wake; return 1; }
  wake
  { read -r sum1 _; read -r sum2 _; } </tmp/sum
  printf '%s  %s\n' "$sum1" "$file.1.tar" "$sum2" "$file.2.tar" >>"$part/SHA256SUMS"
  docker volume inspect "$v" | keep "$file.json"
}

# Ends the program before the disk is full, and says how far it is. The files of a database count as soon as its dump is there.
guard(){
  while sleep 2; do
    say at "$({ du -sb "$part" 2>/dev/null; cat /tmp/covered; } | awk '{ n += $1 } END { printf "%d", n }')"
    [ "$(free /backups)" -gt $((spare / 2)) ] || { touch /tmp/full; kill -TERM $$; return; }
  done
}

# The newest first. One with a date that is still to come was made while the clock was wrong, so nobody knows how old it is.
copies(){
  local dir; for dir in /backups/20*Z; do [ ! -f "$dir/about.tsv" ] || echo "${dir##*/}"; done | sort -r \
    | awk -v now="$(date -u +%Y-%m-%dT%H-%M-%SZ)" '$0 > now { later = later $0 "\n"; next } { print } END { printf "%s", later }'
}
# Nothing is missing in it, and all of it could be opened.
good(){ grep -qs '^ok' "/backups/$1/tested.tsv" && ! grep -q '^missing' "/backups/$1/parts.tsv"; }

# Throws copies away until only as many are left as should be. The newest good ones stay. Others only fill up what is
# missing to that, and the newest of all stays in any case: what it does have is newer than in all the good ones.
# Copies of a few apps, and those made before something was put back, never push out copies of everything.
# Those that "all" isn't finished with stay as well.
prune(){ # how many, which kind is about to be made ("" if none is), copies that stay whatever else is said
  local most=$1 coming=$2 copy kind; shift 2
  for copy in $(copies); do
    kind=everything; [ -z "$(about "/backups/$copy" only)" ] || kind=few
    [ "$(about "/backups/$copy" reason)" != before ] || kind=before
    echo "$copy $kind $(good "$copy" && echo good)"
  done | awk -v most="$most" -v coming="$coming" -v stay=" $* $(unfinished copy) $(unfinished before) " '
    function least(a, b) { return a < b ? a : b }
    { copy[NR] = $1; kind[NR] = $2; good[NR] = $3; if (!($2 in newest)) newest[$2] = NR }
    END {
      for (i = 1; i <= NR; i++) {
        k = kind[i]; room[k] = (k == "before" ? 3 : most) - (k == coming)
        if (good[i] && ++fine[k] > (room[k] > 1 ? room[k] : 1)) gone[i] = 1
      }
      for (i = 1; i <= NR; i++) {
        k = kind[i]
        if (!good[i] && ++others[k] > room[k] - least(fine[k], room[k]) && (newest[k] != i || k == coming)) gone[i] = 1
        if (gone[i] && !index(stay, " " copy[i] " ")) print copy[i]
      }
    }' | while read -r copy; do
    # Cut off in the middle, half a copy would look like a whole one.
    mv "/backups/$copy" "/backups/.$copy.part" && rm -rf "/backups/.$copy.part"
  done
}

# What people call the apps, into a file: the app, its kind, its id, its name, its project. 1: not everything was answered,
# which isn't the same as an empty list.
names(){ # file
  local db known kind all=0
  : >"$1"; db=$(running dokploy-postgres)
  known=" $(docker exec "$db" psql -U dokploy -d dokploy -AtR ' ' -c "select relname from pg_class where relkind = 'r'" 2>/tmp/words) " || return
  for kind in application compose postgres mysql mariadb mongo redis libsql; do
    [[ $known == *" $kind "* ]] || continue   # an older Dokploy doesn't have all of them
    docker exec "$db" psql -U dokploy -d dokploy -AtF "$tab" -c "select s.\"appName\", '$kind', s.\"${kind}Id\", regexp_replace(s.name, '\s+', ' ', 'g'), regexp_replace(p.name, '\s+', ' ', 'g') from \"$kind\" s join environment e using (\"environmentId\") join project p using (\"projectId\") order by p.name, s.name" >>"$1" 2>/tmp/words || all=1
  done
  return $all
}

ours(){ # apps, volume -> whether Dokploy or Switchyard has to do with it. Docker may be used for other things as well.
  case ",$1,$2" in *,dokploy*|*,switchyard*) return 0 ;; esac
  [ -n "$known" ] && [ -s "$part/apps.tsv" ] || return 0   # nobody knows
  awk -F '\t' -v apps=",$1," -v volume="$2" 'index(apps, "," $1 ",") || index(volume, $1) == 1 { found = 1 } END { exit !found }' "$part/apps.tsv"
}

make(){
  local KEEP=${KEEP:-7} stamp c v app kind name db dokploy known="" covered=" " total=0 have lost=0 frozen=0 bytes others
  stamp=$(date -u +%Y-%m-%dT%H-%M-%SZ); part=/backups/.$stamp.part; spare=$(reserve /backups)
  mkdir -p "$part"/{databases,volumes,secrets,rebuild} || give_up folder
  say started "$stamp" "${REASON:-owner}"
  { say reason "${REASON:-owner}"; say only "${ONLY:-}"; say started "$(date +%s)"; say image "$img"; } >"$part/about.tsv"
  docker ps >/dev/null 2>/tmp/words || give_up docker "$(last_words)"
  uses >/tmp/uses
  db=$(running dokploy-postgres); dokploy=$(running dokploy)
  if [ -n "$db" ] && before "$(($(date +%s) + 20))" names "$part/apps.tsv"; then known=1; fi
  # Whatever Dokploy was just building when it was switched off, it calls idle afterwards, like an app that somebody has
  # switched off. So the list also says "on" of each app that Docker runs.
  { who $(docker ps -q) | cut -f3; docker service ls --format '{{.Name}} {{.Replicas}}' | awk '$2 !~ /\/0$/ { print $1 }'; } >/tmp/on
  awk -F '\t' 'FILENAME == "/tmp/on" { on[$1]; next } { for (one in on) if (one == $1 || index(one, $1 "_") == 1) { $0 = $0 "\ton"; break } print }' /tmp/on "$part/apps.tsv" >/tmp/apps && cp /tmp/apps "$part/apps.tsv"
  # Data of a deleted app: nobody uses it, but it is still there, and newer than what it is about to be replaced with.
  if [ -n "${FROM:-}" ] && [ -f "/backups/$FROM/parts.tsv" ]; then
    for app in ${ONLY:-}; do
      for v in $(rows "$FROM" volume "$app") $(for name in $(rows "$FROM" database "$app"); do volumes_of "/backups/$FROM/databases/$name.json"; done); do say volume "$v" "$app"; done
    done >>/tmp/uses
    awk -F '\t' -v only=" ${ONLY:-} " 'NR == FNR { known[$1] = 1; next } index(only, " " $1 " ") && !($1 in known)' "$part/apps.tsv" "/backups/$FROM/apps.tsv" >/tmp/gone 2>/dev/null; cat /tmp/gone >>"$part/apps.tsv"
  fi

  # What there is, and whether it fits.
  run curl -sS --max-time 1800 --unix-socket /var/run/docker.sock 'http://docker/system/df?type=volume' 2>/tmp/words | node -e '
    const all = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    for (const v of all.Volumes ?? all.VolumeUsage?.Items ?? []) console.log(`${v.Name}\t${Math.max(0, v.UsageData?.Size ?? 0)}`);' >/tmp/sizes 2>>/tmp/words || give_up docker "$(last_words)"
  local mine; mine=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/backups"}}{{.Name}}{{end}}{{end}}' "$me")
  : >/tmp/volumes; : >/tmp/covered
  while IFS=$tab read -r v bytes; do
    app=$(users volume "$v")
    [ "$v" != "$mine" ] && wanted "$app" || continue
    # Without a name and without an app: left over from a container that is gone.
    [ -n "$app" ] || [[ ! $v =~ ^[0-9a-f]{64}$ ]] || continue
    case $v in
      # What Switchyard fetches or makes again by itself. Models alone can be bigger than everything else together.
      switchyard-models-store|switchyard-*-cache) continue ;;
      # So can films. With them the copy soon wouldn't fit any more, and then nothing would be copied.
      switchyard-films-media) row outside Jellyfin "the films you put in" 0 ""; continue ;;
    esac
    say "$v" "$bytes" "$app" >>/tmp/volumes; total=$((total + bytes))
  done </tmp/sizes
  [ -n "${ONLY:-}" ] || total=$((total + $(du -sb --exclude=logs --exclude=volume-backups /etc/dokploy | cut -f1)))
  have=$(free /backups)
  # What other programs keep in Docker comes along while it is small. All copies of it together may take a quarter
  # of what is free, or soon there would be no room for the apps. The biggest stay out first.
  if [ -z "${ONLY:-}" ]; then
    while IFS=$tab read -r v bytes app; do ours "$app" "$v" || say "$bytes" "$v" "$app"; done </tmp/volumes | sort -rn >/tmp/strangers
    others=$(awk -F '\t' '{ n += $1 } END { printf "%d", n }' /tmp/strangers)
    while [ $((others * KEEP * 4)) -gt $((have - spare)) ] && IFS=$tab read -r bytes v app; do
      others=$((others - bytes)); total=$((total - bytes)); row outside "$app" "$v" 0 big
      awk -F '\t' -v v="$v" '$1 != v' /tmp/volumes >/tmp/rest; mv /tmp/rest /tmp/volumes
    done </tmp/strangers
  fi
  # A copy that has to go afterwards anyway may make room for this one. Not while something is being put back: it could be the one that it comes from.
  if [ $have -lt $((total + spare)) ] && [ "${REASON:-owner}" != before ]; then prune "$KEEP" "$([ -n "${ONLY:-}" ] && echo few || echo everything)"; have=$(free /backups); fi
  say room "$total" "$have" "$spare"
  [ $have -ge $((total + spare)) ] || give_up room "$total" "$have" "$spare"
  guard & guard=$!

  # Dokploy: its database, its files, its secrets, and how its own services were made.
  if [ -z "${ONLY:-}" ]; then
    say doing dokploy dokploy ""
    if [ -n "$known" ] && describe "$db" postgres >"$part/databases/dokploy-postgres.json" && dump postgres "$db" databases/dokploy-postgres; then
      row dokploy dokploy-postgres dokploy-postgres "$(size "$part"/databases/dokploy-postgres.*)" postgres
      cover dokploy-postgres
    else
      missing dokploy dokploy dokploy "$(last_words)"; lost=$((lost + 1))
      rm -f "$part"/databases/dokploy-postgres.*; sed -i '/  databases\/dokploy-postgres\./d' "$part/SHA256SUMS" 2>/dev/null
    fi
    if copy_volume /etc/dokploy; then row files dokploy /etc/dokploy "$(size "$part"/etc-dokploy.*)" ""
    else
      rm -f "$part"/etc-dokploy.*; [ ! -e /tmp/full ] || { sleep 3; exit 1; }
      missing files dokploy /etc/dokploy "$(last_words)"; lost=$((lost + 1))
    fi
    # Only Dokploy can read its secrets. As long as it doesn't run, an earlier copy may have them: one with this number never changes.
    docker service inspect -f '{{range .Spec.TaskTemplate.ContainerSpec.Secrets}}{{.SecretID}} {{.SecretName}} {{.File.Name}}{{"\n"}}{{end}}' dokploy 2>/dev/null | while read -r id name v; do
      [ -z "$name" ] || { docker exec "$dokploy" sh -c 'cd /run/secrets && cat "$1"' sh "$v" 2>/dev/null </dev/null || for c in $(copies); do
        [ -s "/backups/$c/secrets/$name" ] && grep -qsF "\"SecretID\": \"$id\"" "/backups/$c/rebuild/services.json" && cat "/backups/$c/secrets/$name" && break
      done; } | keep "secrets/$name"
    done
    [ ! -s /opt/key ] || keep secrets/switchyard-key </opt/key
    docker service inspect $(docker service ls --format '{{.Name}}' | grep -xE 'dokploy|dokploy-postgres|dokploy-redis|switchyard-metrics') 2>/dev/null | keep rebuild/services.json
    # On this computer, everything can be put back without them.
    if [ "${REASON:-owner}" != before ] && { [ -n "$(find "$part/secrets" -type f -empty)" ] || ! grep -qF '"Name": "dokploy"' "$part/rebuild/services.json"; }; then
      missing files "" dokploy-secrets "Dokploy wasn't running."; lost=$((lost + 1))
    fi
    docker inspect $(own_containers) 2>/dev/null | keep rebuild/containers.json
    docker run --rm --network none --log-driver none --mount type=bind,source=/etc/switchyard/config.json,target=/config.json,readonly --entrypoint cat "$img" /config.json 2>/dev/null | keep rebuild/config.json
    [ -s "$part/rebuild/config.json" ] || { rm "$part/rebuild/config.json"; sed -i '/rebuild\/config.json$/d' "$part/SHA256SUMS"; }
  fi

  # Every database that is running, as a dump. If one can't be dumped, its files are copied below like any others.
  while IFS=$tab read -r c _ app name _ <&3; do
    [ "$c" != "$db" ] && [ "$name" != $server ] && wanted "$app" || continue
    kind=$(engine "$c"); [ -n "$kind" ] || continue
    if [ "$kind" = redis ]; then
      docker exec "$c" sh -c "$value"'p=$(v REDIS_PASSWORD); [ -z "$p" ] || export REDISCLI_AUTH=$p; exec redis-cli save' </dev/null >/dev/null 2>&1; continue
    fi
    say doing database "$app" "$name"
    if describe "$c" "$kind" >"$part/databases/$name.json" 2>/tmp/words && dump "$kind" "$c" "databases/$name"; then
      cover "$name"
      row database "$app" "$name" "$(size "$part/databases/$name".*)" "$kind"
    else
      note "$name: no dump, so its files are copied: $(last_words)"
      rm -f "$part/databases/$name".*; sed -i "\|  databases/$name\.|d" "$part/SHA256SUMS"
    fi
  done 3< <(who $(docker ps -q -f status=running))

  while IFS=$tab read -r v bytes app; do
    ! needless "$v" || continue
    say doing volume "$app" "$v"
    if [ "$v" = switchyard-data ]; then
      copy_notes "$v" && row notes switchyard "$v" "$(size "$part/volumes/$v".*)" "" || { missing notes switchyard "$v" "$(last_words)"; lost=$((lost + 1)); }
    elif copy_volume "$v"; then row volume "$app" "$v" "$(size "$part/volumes/$v".*)" "$frozen"
    else
      rm -f "$part/volumes/$v".*; [ ! -e /tmp/full ] || { sleep 3; exit 1; }
      missing volume "$app" "$v" "$(last_words)"; lost=$((lost + 1))
    fi
  done </tmp/volumes

  # Folders of this computer that an app only looks into stay where they are, and the owner should know.
  awk -F '\t' '$1 == "folder" && $2 !~ /^\/(etc|run|var\/run|proc|sys|dev|tmp|usr|lib|var\/lib\/(docker|dokploy|switchyard))(\/|$)/ && !seen[$2 $3]++ { print $2 "\t" $3 }' /tmp/uses | while IFS=$tab read -r v app; do
    ! wanted "$app" || [[ $covered == *" $v "* ]] || row outside "$app" "$v" 0 ""
  done

  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
  [ -s "$part/parts.tsv" ] || give_up nothing
  cp "$self" "$part/restore.sh"; cp "${self%/*}/README.txt" "$part/" 2>/dev/null
  (cd "$part" && sha256sum parts.tsv $(ls databases/*.json 2>/dev/null) >>SHA256SUMS)
  { say finished "$(date +%s)"; say bytes "$(du -sb "$part" | cut -f1)"; say missing $lost; } >>"$part/about.tsv"
  sync -f "$part"
  mv "$part" "/backups/$stamp" || give_up folder; part=
  say made "$stamp" "$(about "/backups/$stamp" bytes)" $lost
  test_copy "$stamp"
  # The one that something is put back from may be the oldest. So this waits until that is done.
  [ "${REASON:-owner}" = before ] || prune "$KEEP" "" "$stamp"
}

# ---- looking at a copy ----------------------------------------------------------------------------------------------

rows(){ awk -F '\t' -v kind="$2" -v app="${3:-}" '$1 == kind && (app == "" || index("," $2 ",", "," app ",")) { print $3 }' "/backups/$1/parts.tsv"; }
sums(){ # copy, pattern -> whether the files are still what was copied. Reads them from the disk, not from what Docker remembers of them.
  local dir=/backups/$1 file
  sync -f "$dir"
  grep -E "$2" "$dir/SHA256SUMS" >/tmp/sums
  while read -r _ file; do dd if="$dir/$file" iflag=nocache count=0 status=none 2>/dev/null; done </tmp/sums
  (cd "$dir" && run sha256sum -c --quiet --strict /tmp/sums) >/tmp/words 2>&1
}

# Opens the SQLite files that apps keep among their files. Prints how many there were.
open_files(){ # path of the copied volume, without the ending, and in which of its folders
  local list=/tmp/lite.list dir=/tmp/lite file need
  rm -rf $dir; mkdir $dir
  for file in "$1".[12].tar; do tar --quoting-style=literal -tf "$file" 2>/dev/null; done | grep -E "^${2:-}" | grep -iE '\.(db|db3|sqlite|sqlite3)(-wal|-journal)?$' | sort -u >$list
  [ -s $list ] || { echo 0; return 0; }
  need=$(for file in "$1".[12].tar; do tar --quoting-style=literal -tvf "$file" --verbatim-files-from -T $list 2>/dev/null; done | awk '{ n += $3 } END { printf "%d", n }')
  [ "$(free /)" -gt $((need + $(reserve /))) ] || { echo room; return 0; }
  for file in "$1".[12].tar; do run tar -C $dir --no-same-owner -g /dev/null -xf "$file" --verbatim-files-from -T $list 2>/dev/null; done
  run node -e '
    const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs");
    let opened = 0;
    for (const name of fs.readdirSync(process.argv[1], { recursive: true })) {
      const file = `${process.argv[1]}/${name}`;
      if (/-(wal|journal)$/.test(name) || !fs.lstatSync(file).isFile()) continue;
      const start = Buffer.alloc(16); const fd = fs.openSync(file, "r"); fs.readSync(fd, start, 0, 16, 0); fs.closeSync(fd);
      if (start.toString("latin1") !== "SQLite format 3\0") continue;
      let said;
      try { const db = new DatabaseSync(file); said = db.prepare("PRAGMA integrity_check(1)").get().integrity_check; db.close(); } catch (error) { said = error.message; }
      if (said === "ok") opened++;
      // Some apps bring their own sorting rules, which nobody else can check.
      else if (!/no such (collation|function|module|tokenizer)/.test(said)) { console.error(`${name}: ${said}`); process.exit(1); }
    }
    console.log(opened);' $dir 2>/tmp/words
  local code=$?; rm -rf $dir; return $code
}

# Whether this copy can really be put back. The result is written next to it.
test_copy(){ # copy
  local dir=/backups/$1 name engine bytes result=ok servers=0 tables=0 files=0 n why= among
  rm -f "$dir/tested.tsv"
  finish(){ say "$1" "$(date +%s)" "$servers" "$tables" "$files" "$2" "$3" >"$dir/tested.tsv"; sync -f "$dir/tested.tsv"; say tested "$1" "$servers" "$tables" "$files" "$2" "$3"; }
  say testing files "" ""
  if ! sums "$1" .; then finish failed "" "$(last_words)"; return 0; fi
  for name in $(rows "$1" dokploy) $(rows "$1" database); do
    engine=$(json "$dir/databases/$name.json" engine); bytes=$(size "$dir/databases/$name".*)
    say testing database "$(awk -F '\t' -v n="$name" '$3 == n { print $2; exit }' "$dir/parts.tsv")" "$name"
    # A dump is compressed: opened, it is many times as big.
    if [ "$(free /)" -lt $((bytes * 8 + 300000000 + $(reserve /))) ]; then result=skipped; why=room; continue; fi
    if start_server "$dir/databases/$name.json" && fill "$engine" "$dir/databases/$name" && n=$(ask "$engine" count 2>/tmp/words); then
      servers=$((servers + 1)); tables=$((tables + ${n#* }))
    else finish failed "$name" "$(last_words)"; drop_server; return 0; fi
    drop_server
  done
  for name in $(rows "$1" files) $(rows "$1" volume) $(rows "$1" notes); do
    say testing volume "$(awk -F '\t' -v n="$name" '$3 == n { print $2; exit }' "$dir/parts.tsv")" "$name"
    # In the folder of Dokploy, each app has one for its files. Beside that lies the code that it is built from.
    [ "$name" = /etc/dokploy ] && among='\./[^/]+/[^/]+/files/' || among=
    n=$(open_files "$dir/$(stem "$name")" "$among") || {
      [ -z "$among" ] || name=$(head -n 1 /tmp/words | cut -d/ -f2)
      finish failed "$name" "$(last_words)"; return 0
    }
    if [ "$n" = room ]; then result=skipped; why=room; else files=$((files + n)); fi
  done
  finish $result "" "$why"
}

list(){
  local dir copy
  for copy in $(copies); do
    dir=/backups/$copy
    say copy "$copy" "$(about "$dir" reason)" "$(about "$dir" started)" "$(about "$dir" finished)" "$(about "$dir" bytes)" "$(about "$dir" only)"
    awk -F '\t' '{ print "part\t" $0 }' "$dir/parts.tsv"
    [ ! -f "$dir/apps.tsv" ] || awk '{ print "app\t" $0 }' "$dir/apps.tsv"
    [ ! -f "$dir/tested.tsv" ] || awk '{ print "test\t" $0 }' "$dir/tested.tsv"
  done
  say_unfinished
  local here there where=unknown; here=$(disk /backups); there=$(disk /etc/dokploy)
  # A copy on the disk that has everything else is gone together with it.
  if [ "$here" = network ]; then where=other; elif [ -n "$here" ] && [ -n "$there" ]; then [ "$here" = "$there" ] && where=same || where=other; fi
  say folder "$(free /backups)" "$(df -B1 --output=size /backups | tail -n 1 | tr -d ' ')" $where
}
disk(){ # folder -> the disk it is on, "network", or nothing if nobody can say
  local from dev under
  from=$(df --output=source "$1" | tail -n 1)
  case $from in //*|*:/*) echo network; return ;; /dev/*) dev=${from##*/} ;; *) return ;; esac
  [ "$from" != /dev/mapper/"$dev" ] || dev=$(for under in /sys/class/block/*/dm/name; do [ "$(cat "$under" 2>/dev/null)" != "$dev" ] || { under=${under%/dm/name}; echo "${under##*/}"; }; done)
  while under=$(ls "/sys/class/block/$dev/slaves" 2>/dev/null | head -n 1) && [ -n "$under" ]; do dev=$under; done
  dev=$(readlink -f "/sys/class/block/$dev") && [ -n "$dev" ] || return
  # A partition lies inside its disk.
  [ ! -e "$dev/partition" ] || dev=${dev%/*}
  echo "${dev##*/}"
}

choose(){ touch /backups/.switchyard 2>/tmp/words || give_up folder "$(last_words)"; }

# ---- the way back ----------------------------------------------------------------------------------------------------
# Everything new is laid beside what is there first. Only when all of it is complete does it change places, in settle.

volumes_of(){ node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).volumes.map((v) => v.name).join(" ")' "$1"; }

# Data without a name of its own belongs to one container. Today the app may have another one at the same place, or
# storage with a name. Swarm makes a new container at each start, so what is put into one there is gone with it.
place(){ # copy volume -> the volume to fill, or nothing if the app has none there that stays
  local app at c v
  [ -f "/backups/$1/volumes/$2.at" ] || { echo "$2"; return; }
  IFS=$tab read -r app at <"/backups/$1/volumes/$2.at"
  c=$(container "$app"); [ -n "$c" ] || return 0
  v=$(docker inspect -f '{{range .Mounts}}{{.Destination}}{{"\t"}}{{.Name}}{{"\n"}}{{end}}' "$c" | at=$at awk -F '\t' '$1 == ENVIRON["at"] { print $2; exit }')
  passing "$app" "$v" || echo "$v"
}
nameless(){ [[ " $* " =~ \ [0-9a-f]{64}\  ]]; }
passing(){ local app=$1; shift; nameless "$@" && [ -n "$(tasks "$app" -a)" ]; }

room_for(){ # copy volumes databases
  local name need=0
  [ "${command:-}" != all ] || need=$(size "/backups/$1"/etc-dokploy.*)
  for name in $2; do need=$((need + $(size "/backups/$1/volumes/$name".*))); done
  # A dump is compressed: opened, it is many times as big.
  for name in $3; do need=$((need + $(size "/backups/$1/databases/$name".*) * 16 + 300000000)); done
  [ "$(free /)" -ge $((need + $(reserve /))) ] || give_up room "$need" "$(free /)" "$(reserve /)"
}

beside(){ # copy, volume, where it goes, words that fill $new, more for "docker run"
  local file=/backups/$1/volumes/$2.json to=$3 words=$4; shift 4
  # A volume that is gone comes back as it was made: it can lie on another disk or computer.
  docker volume inspect "$to" >/dev/null 2>&1 || [ ! -f "$file" ] || node -e "$api"'
    const [{ Name, Driver, Options, Labels }] = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    docker("POST", "/volumes/create", { Name, Driver, DriverOpts: Options ?? {}, Labels: Labels ?? {} }).catch(fail);' "$file" 2>/tmp/words || return 125
  # All of Dokploy's folder may lie beside it already. Then this is a part of that.
  if [[ "$laid " == *" /etc/dokploy "* && $to == /etc/dokploy/* ]]; then into "/etc/dokploy/.switchyard-new${to#/etc/dokploy}" 'new=/to; find /to -mindepth 1 -delete; '"$words" "$@" 2>/tmp/words; return; fi
  into "$to" 'rm -rf $new; mkdir $new; '"$words" "$@" 2>/tmp/words && laid="$laid $to"
}
put_volume(){ # copy, volume, where it goes
  beside "$1" "$2" "$3" 'for file in "$FILES".1.tar "$FILES".2.tar; do [ ! -f "$file" ] || tar -C $new --numeric-owner --acls --xattrs -g /dev/null -xpf "$file"; done' -e "FILES=/backups/$1/$(stem "$2")"
}
put_database(){ # copy, name of the dump, description of the server it goes into
  local n=0 name
  start_server "$3" && fill "$(json "$3" engine)" "/backups/$1/databases/$2" || { drop_server; return 125; }
  docker stop -t 120 $server >/dev/null
  for name in $(volumes_of "$3"); do
    beside "$1" "$name" "$name" 'cp -a /from/. $new/' -v "$server-$n:/from:ro" || return
    n=$((n + 1))
  done
  drop_server
}

# Out of lines with a volume or a folder and who has it: who has one of these, or something that is in one of these folders.
# Apps have files in Dokploy's, and Dokploy doesn't start a stack again whose settings are the same as before.
has(){ awk -F '\t' -v these="$*" 'BEGIN { split(these, all, " ") } { for (i in all) if ($1 == all[i] || (all[i] ~ /^\// && index($1, all[i] "/") == 1)) { print $2; next } }' | sort -u; }
# Who uses these volumes and isn't off, in the words of the list that "wake" reads.
who_uses(){ # volumes
  local name n
  [ $# != 0 ] || return 0
  who $(docker ps -aq | xargs -r docker inspect -f '{{$id := .Id}}{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}{{"\t"}}{{$id}}{{"\n"}}{{end}}' 2>/dev/null | has "$@") >/tmp/who
  # The router, and what counts its visitors, go on: that is the way to Switchyard's page. They start again in "routers".
  # Everybody else is off, also who is off right now: one that crashes is started again in a moment. The rule by which
  # Docker does that is written down as well, since for this long nobody may be started by it, also not after a power cut.
  awk -F '\t' '$5 == "" && $2 ~ /^(running|paused|restarting)$/ && $4 !~ /^(dokploy-traefik|switchyard(-before|-new|-backup|-backup-copy|-backup-put|-traefik|-http-logs)?)$/ { print $1 }' /tmp/who \
    | xargs -r docker inspect -f 'stopped:{{.ID}}={{.HostConfig.RestartPolicy.Name}}{{with .HostConfig.RestartPolicy.MaximumRetryCount}}:{{.}}{{end}}' 2>/dev/null
  { awk -F '\t' '$5 != "" { print $5 }' /tmp/who
    docker service ls -q | xargs -r docker service inspect -f '{{$name := .Spec.Name}}{{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{.Source}}{{"\t"}}{{$name}}{{"\n"}}{{end}}' | has "$@"
  } 2>/dev/null | sort -u | while read -r name; do
    n=$(much "$name") && [ "$n" != 0 ] && echo "service:$name=$n"
  done
}
# Switches these off and waits until nobody has the volumes open anymore, or until somebody else wants them.
off(){ # list, volumes
  local one services="" ids="" i
  for one in $1; do
    case $one in
      service:*) one=${one#*:}; services="$services ${one%=*}"; scale "${one%=*}=0" ;;
      stopped:*)
        one=${one#*:}; one=${one%%=*}; ids="$ids $one"; docker update --restart no "$one" >/dev/null 2>&1 ;;
    esac
  done
  shift
  [ -z "$ids" ] || docker stop -t 30 $ids >/dev/null
  for i in $(seq 240); do
    # One that is just being started isn't there yet, and would be in a moment.
    one=$(for one in $services; do docker service ps --format '{{.CurrentState}}' "$one" 2>/dev/null | grep -E '^(New|Pending|Assigned|Accepted|Preparing|Ready|Starting|Running)'; done)
    # Whoever types "docker restart" gets one more: Swarm has a new one by then, and never stops the one from before.
    [ -n "$one" ] || for one in $services; do tasks "$one" -f status=running; done | xargs -r docker stop -t 30 >/dev/null
    one=$one$(for one; do awake "$one" | grep -vE ' /switchyard(-before|-backup)?$'; done)
    [ -n "$one" ] || return 0
    [ $((i % 8)) != 2 ] || [ -z "$(who_uses "$@")" ] || return 0
    run sleep 0.5
  done
  echo "It couldn't be switched off." >/tmp/words; return 1
}
# Switches everything off that uses one of these volumes, after writing down how it is switched on again.
switch_off(){ # what else "wake" has to know, volumes, more words for "docker run"
  local list volumes=$2; list="$1 $(who_uses $2 | tr '\n' ' ')"; shift 2
  remember "$list" "$@" && off "$list" $volumes
}
# Not everybody asks Switchyard first: Dokploy puts an app online because its code has changed, or somebody types "up".
# Whoever has come since "switch_off" is written down as well, and is off again after this.
still_off(){ # volumes
  local found i
  for i in 1 2 3 4 5; do
    found=$(who_uses "$@"); [ -n "$found" ] || return 0
    { noted /also; echo "$found"; } >/tmp/also
    docker cp -q /tmp/also "$keeper:/also" 2>/tmp/words && off "$found" "$@" || return 1
  done
  echo "Something starts it again and again." >/tmp/words; return 1
}

# Switches the apps off and lays what the copy has beside what they have.
# /tmp/now/<name>.json says which server a database goes into.
put_beside(){ # copy, volumes, databases, other places that will change
  local copy=$1 v name to="$4" databases=""
  : >/tmp/now/places
  for v in $2; do
    name=$(place "$copy" "$v")
    if [ -n "$name" ]; then say "$v" "$name" >>/tmp/now/places; to="$to $name"; else not_back place "$v"; fi
  done
  for name in $3; do
    v=$(volumes_of "/tmp/now/$name.json")
    if [ -z "$v" ] || passing "$name" "$v"; then not_back place "$name"; else databases="$databases $name"; to="$to $v"; fi
  done
  switch_off "$(for name in $to; do printf 'beside:%s ' "$name"; done)" "$to" || give_up off "$(last_words)"
  # What Dokploy keeps for its apps comes first: some databases need a file of theirs to start.
  [ -z "$4" ] || { ls "/backups/$copy/etc-dokploy.1.tar" >/dev/null 2>/tmp/words && put_volume "$copy" "$4" "$4"; } || give_up part "$4" "$(last_words)"
  for name in $databases; do say doing database "" "$name"; put_database "$copy" "$name" "/tmp/now/$name.json" || put_off "$name" $?; done
  while IFS=$tab read -r v name <&3; do say doing volume "" "$v"; put_volume "$copy" "$v" "$name" || put_off "$v" $?; done 3</tmp/now/places
}
# One that can't be put back right now: on another computer its image may have to be built first, or a disk somewhere else
# isn't there. Nothing lies beside its files. It has another turn when all apps are there, and the rest comes back without it.
put_off(){ # part of the copy, how that ended
  [ "${command:-}" = all ] && [ "$1" != dokploy-postgres ] && [ "$2" = 125 ] || give_up part "$1" "$(last_words)"
  if finished files; then not_back part "$1" "$(last_words)"; else note "$1: $(last_words)"; later="$later $1"; fi
}
# Whoever goes on after a power cut says this again.
not_back(){ # "place": there is none for it anymore. "part": it didn't work. Then which part of the copy, and why
  ! grep -qsF "$tab$2$tab" /tmp/now/lost || return 0
  say problem "$1" "" "$2" "${3:-}" | tee -a /tmp/now/lost
  mark problem "$1" "" "$2" "${3:-}"
}
# What a database's server is like: as it is today, so that the apps still reach it with the password they know, or as it was.
server_now(){ # copy name
  local c was=/backups/$1/databases/$2.json; c=$(container "$2")
  if [ -n "$c" ]; then describe "$c" "$(json "$was" engine)" "$was"; else cat "$was"; fi >"/tmp/now/$2.json"
}

# Tables of Dokploy that say how an app is built and run. What it did in the past isn't needed.
define(){ # copy app kind id: an app that was deleted since gets its settings back from Dokploy's database as it was then
  local db table environment file
  db=$(running dokploy-postgres)
  [ "$(docker exec "$db" psql -U dokploy -d dokploy -Atc "select count(*) from \"$3\" where \"$3Id\" = '$4'")" = 0 ] || return 0
  say doing settings "$2" ""; defined="$defined$2 "
  start_server "/backups/$1/databases/dokploy-postgres.json" && fill postgres "/backups/$1/databases/dokploy-postgres" || return 1
  then_(){ docker exec $server psql -U dokploy -d dokploy -v ON_ERROR_STOP=1 -At "$@" </dev/null; }
  rows_of(){ # table condition
    local columns links
    columns=$({ then_ -c "$fields'$1'"; docker exec "$db" psql -U dokploy -d dokploy -Atc "$fields'$1'"; } | sort | uniq -d | paste -sd,)
    # Something it points to may be gone, such as the access to a registry. It can be chosen again.
    links=$(docker exec "$db" psql -U dokploy -d dokploy -Atc "select format('update pg_temp.back set %1\$I = null where not exists (select from %2\$s there where there.%3\$I = %1\$I);', a.attname, c.confrelid::regclass, b.attname)
      from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] join pg_attribute b on b.attrelid = c.confrelid and b.attnum = c.confkey[1]
      where c.contype = 'f' and c.conrelid = '\"$1\"'::regclass and not a.attnotnull")
    { echo "begin; create temp table back (like \"$1\" including defaults) on commit drop; copy pg_temp.back ($columns) from stdin;"
      then_ -c "copy (select $columns from \"$1\" where $2) to stdout"; echo '\.'
      echo "$links insert into \"$1\" ($columns) select $columns from pg_temp.back on conflict do nothing; commit;"
    } | docker exec -i "$db" psql -U dokploy -d dokploy -q -v ON_ERROR_STOP=1 >/dev/null 2>/tmp/words
  }
  local fields="select quote_ident(column_name) from information_schema.columns where table_schema = 'public' and is_generated = 'NEVER' and table_name = "
  environment=$(then_ -c "select \"environmentId\" from \"$3\" where \"$3Id\" = '$4'")
  rows_of project "\"projectId\" = (select \"projectId\" from environment where \"environmentId\" = '$environment')" \
    && rows_of environment "\"environmentId\" = '$environment'" && rows_of "$3" "\"$3Id\" = '$4'" || return 1
  for table in $(then_ -c "select conrelid::regclass from pg_constraint where contype = 'f' and confrelid = '\"$3\"'::regclass and conrelid::regclass::text not in ('deployment', 'preview_deployments', 'rollback')" | tr -d '"'); do
    rows_of "$table" "\"$3Id\" = '$4'" || note "$table: $(last_words)"
  done
  drop_server
  # Its files, and the way to it from outside.
  for table in "applications/$2" "compose/$2" "traefik/dynamic/$2.yml"; do
    [ -e "/etc/dokploy/$table" ] || for file in "/backups/$1"/etc-dokploy.[12].tar; do tar -C /etc/dokploy --numeric-owner --acls --xattrs -g /dev/null -xpf "$file" "./$table" 2>/dev/null; done
  done
  return 0
}

one(){ # copy apps...
  local copy=$1 dir=/backups/$1 app name kind id volumes="" databases="" defined=" "; shift
  say from "$copy" "$@"
  [ -f "$dir/parts.tsv" ] || give_up nocopy
  for app; do volumes="$volumes $(rows "$copy" volume "$app")"; databases="$databases $(rows "$copy" database "$app")"; done
  volumes=$(printf '%s\n' $volumes | sort -u); databases=$(printf '%s\n' $databases | sort -u)
  say testing files "" ""
  sums "$copy" "  ($(for name in $volumes; do printf 'volumes/%s\\.|' "$name"; done)$(for name in $databases; do printf 'databases/%s\\.|' "$name"; done)etc-dokploy|databases/dokploy-postgres)" || give_up broken "$(last_words)"
  room_for "$copy" "$volumes" "$databases"
  if [ -f "$dir/apps.tsv" ] && [ -n "$(rows "$copy" dokploy)" ]; then
    for app; do
      while IFS=$tab read -r _ kind id _ <&3; do define "$copy" "$app" "$kind" "$id" || give_up settings "$app" "$(last_words)"; done 3< <(awk -F '\t' -v app="$app" '$1 == app' "$dir/apps.tsv")
    done
  fi
  say doing off "$*" ""
  for name in $databases; do server_now "$copy" "$name"; done
  put_beside "$copy" "$volumes" "$databases" ""
  still_off $(besides) || give_up off "$(last_words)"
  say doing on "$*" ""
  complete && wake || give_up half "$(last_words)"
  # What was deleted has its settings and its data again, but nothing that runs. Something that is off may be left of it.
  for app; do
    case $defined in *" $app "*) kind= ;; *) kind=-a ;; esac
    docker service inspect "$app" >/dev/null 2>&1 || [ -n "$(composed "$app" $kind; docker service ls -q -f "label=com.docker.stack.namespace=$app")" ] || say gone "$app"
  done
  say back "$@"
  [ -z "${KEEP:-}" ] || prune "$KEEP" "" "$copy"
}

# Everything, also where nothing is. What is there already stays and gets the content of the copy; what is missing is made as it was.
# If it was cut off after the files had changed places, it goes on with what isn't done yet: what is done, people use already.
all(){ # copy
  local copy=$1 dir=/backups/$1 name kind id app title volumes databases later="" secret="" was="" at="" old how
  say from "$copy"
  [ -n "$(rows "$copy" dokploy 2>/dev/null)" ] && [ -f "$dir/rebuild/services.json" ] || give_up nocopy
  volumes=$(rows "$copy" volume); databases="dokploy-postgres $(rows "$copy" database)"
  if finished files; then
    mark go "$(date +%s)"
    grep "^problem$tab$(finished later || echo place)" /tmp/unfinished | tee /tmp/now/lost
    later=$(unfinished later)
  else
    say testing files "" ""
    sums "$copy" . || give_up broken "$(last_words)"
    room_for "$copy" "$volumes" "$databases"
  fi

  say doing ground "" ""
  [ "$(docker info -f '{{.Swarm.LocalNodeState}}')" != inactive ] || docker swarm init --advertise-addr "${ADDR:-127.0.0.1}" >/dev/null 2>/tmp/words || give_up docker "$(last_words)"
  docker network inspect dokploy-network >/dev/null 2>&1 || docker network create --driver overlay --attachable dokploy-network >/dev/null 2>/tmp/words || give_up docker "$(last_words)"
  for name in "$dir"/secrets/*; do
    case ${name##*/} in switchyard-key|\*) continue ;; esac
    docker secret inspect "${name##*/}" >/dev/null 2>&1 || docker secret create "${name##*/}" "$name" >/dev/null 2>/tmp/words || give_up docker "$(last_words)"
  done
  # Passwords that Dokploy keeps can only be read with the secret they were written with.
  read -r was at < <(docker service inspect -f '{{range .Spec.TaskTemplate.ContainerSpec.Secrets}}{{.SecretName}} {{.File.Name}}{{"\n"}}{{end}}' dokploy 2>/dev/null | grep auth)
  old=$(ls "$dir"/secrets/*auth* 2>/dev/null | head -n 1)
  if [ -n "$was" ] && [ -n "$old" ] && [ "$was" != "dokploy_auth_secret_$copy" ] && ! docker exec "$(running dokploy)" sh -c 'cd /run/secrets && cat "$1"' sh "$at" 2>/dev/null | cmp -s - "$old"; then
    secret=dokploy_auth_secret_$copy
    docker secret inspect "$secret" >/dev/null 2>&1 || docker secret create "$secret" "$old" >/dev/null 2>/tmp/words || give_up docker "$(last_words)"
  fi

  # Data without a name of its own can only be put back when its app is there again.
  for name in $databases; do
    [ "$name" = dokploy-postgres ] && server_now "$copy" "$name" || cp "$dir/databases/$name.json" /tmp/now/
    ! nameless "$(volumes_of "/tmp/now/$name.json")" || later="$later $name"
  done
  for name in $volumes; do [ ! -f "$dir/volumes/$name.at" ] || later="$later $name"; done
  but(){ local name these; these=" $(echo $2) "; for name in $1; do case $these in *" $name "*) ;; *) echo "$name" ;; esac; done; }
  if ! finished files; then
    say doing off "" ""
    : >/tmp/now/apps; [ -z "$(running dokploy-postgres)" ] || before "$(($(date +%s) + 20))" names /tmp/now/apps
    put_beside "$copy" "$(but "$volumes" "$later")" "$(but "$databases" "$later")" /etc/dokploy
    still_off $(besides) || give_up off "$(last_words)"
    # From here on it is the copy that counts.
    { say copy "$copy"; say before "${BEFORE:-}"; sed "s/^/app$tab/" /tmp/now/apps; cat /tmp/now/lost 2>/dev/null; for name in $later; do say later "$name"; done; } >/tmp/unfinished
    mark since "$(date +%s)"
    complete files && wake - || give_up half "$(last_words)"
  fi

  say doing dokploy "" ""
  [ -z "$secret" ] || docker service update -d --secret-rm "$was" --secret-add "source=$secret,target=$at" dokploy >/dev/null 2>/tmp/words || say problem secret "" dokploy "$(last_words)"
  wake dokploy-postgres dokploy-redis dokploy switchyard-metrics && make_again "$dir" services || give_up half "$(last_words)"
  # They run from now on, also if somebody had switched them off before all of this.
  for name in dokploy-postgres dokploy-redis dokploy switchyard-metrics; do
    [ "$(docker service inspect -f '{{.Spec.Mode.Replicated.Replicas}}' "$name" 2>/dev/null)" != 0 ] || docker service scale -d "$name=1" >/dev/null
  done
  before "$(($(date +%s) + 300))" healthy || give_up dokploy
  old=$(sed -n 's/.*SWITCHYARD_HOST_IP=\([0-9.]*\).*/\1/p' "$dir/rebuild/containers.json" | head -n 1)
  # Addresses that were made from this computer's number. Behind a router only the private one is known, which is no replacement.
  if [ -n "$old" ] && [ -n "${ADDR:-}" ] && [ "$old" != "$ADDR" ] && { private "$old" || ! private "$ADDR"; }; then
    in_dokploy "update domain set host = replace(replace(host, '$old', '$ADDR'), '${old//./-}', '${ADDR//./-}') where host ~ '\.(sslip\.io|traefik\.me)\$'" >/dev/null
    sed -i -E "/\.(sslip\.io|traefik\.me)/{s/${old//./\\.}/$ADDR/g;s/${old//./-}/${ADDR//./-}/g}" /etc/dokploy/traefik/dynamic/*.yml
  else ADDR=$old; fi
  # Without this list, all apps would look newer than the copy.
  before "$(($(date +%s) + 300))" names /tmp/now/then || give_up dokploy
  while IFS=$tab read -r app kind _ title _ <&3; do
    ! grep -qxF "$app" <(cut -f1 /tmp/now/then) || continue
    say newer "$app" "$title"
    { docker service rm "$app"; [ "$kind" != compose ] || { docker stack rm "$app"; composed "$app" -a | xargs -r docker rm -f; }; } >/dev/null 2>&1
  done 3< <(sed -n "s/^app$tab//p" /tmp/unfinished)

  key=$(cat "$dir/secrets/switchyard-key" 2>/dev/null) && ask_dokploy project.all >/dev/null 2>/tmp/words || { key=; say problem key "" "" ""; }
  if [ -n "$key" ]; then
    for id in $(ask_dokploy network.networksToSync 2>/dev/null | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).missing.map((n) => n.networkId).join(" ")' 2>/dev/null); do
      ask_dokploy network.recreate "{\"networkId\":\"$id\"}" >/dev/null 2>/tmp/words || say problem network "" "$id" "$(last_words)"
    done
  fi
  make_again "$dir" routers || say problem router "" "" "$(last_words)"
  # Every app is built and started from what the copy says, databases first.
  [ -z "$key" ] || while IFS=$tab read -r app kind id title _ <&3; do
    ! finished "app:$app" || continue
    if [ "$(state)" = idle ] && ! grep -qs "^$app$tab.*${tab}on\$" "$dir/apps.tsv"; then say idle "$app" "$title"; mark "done" "app:$app"; continue; fi
    say doing app "$app" "$title"
    case $kind in
      application|compose)
        old=$(in_dokploy "select coalesce(string_agg(quote_literal(\"deploymentId\"), ','), quote_literal('')) from deployment where \"${kind}Id\" = '$id'") \
          && ask_dokploy "$kind.redeploy" "{\"${kind}Id\":\"$id\",\"title\":\"Put back from the copy of ${copy%%T*}\",\"description\":\"\"}" >/dev/null 2>/tmp/words || { say problem app "$app" "$title" "$(last_words)"; continue; }
        # Dokploy goes on with it also when nobody waits anymore.
        before "$(($(date +%s) + 3600))" built || { say problem app "$app" "$title" "It is still being built after an hour."; continue; }
        [ "$how" = "done" ] || { say problem app "$app" "$title" ""; continue; } ;;
      *)
        ask_dokploy "$kind.deploy" "{\"${kind}Id\":\"$id\"}" >/dev/null 2>/tmp/words && before "$(($(date +%s) + 120))" answers || { say problem app "$app" "$title" "$(last_words)"; continue; } ;;
    esac
    mark "done" "app:$app"
  done 3< <(grep -vP '\t(application|compose)\t' /tmp/now/then; grep -P '\tcompose\t' /tmp/now/then; grep -P '\tapplication\t' /tmp/now/then)
  wake || give_up half "$(last_words)"
  if [ -n "$later" ] && ! finished later; then
    volumes=$(but "$volumes" "$(but "$volumes" "$later")"); databases=$(but "$databases" "$(but "$databases" "$later")")
    for name in $databases; do server_now "$copy" "$name"; done
    put_beside "$copy" "$volumes" "$databases" ""
    still_off $(besides) || give_up off "$(last_words)"
    complete later && wake || give_up half "$(last_words)"
  fi

  # Switchyard at the very end: it may be what somebody is watching this with.
  say doing switchyard "" ""
  if [ -n "$(rows "$copy" notes)" ] && ! finished notes; then
    remember beside:switchyard-data && put_volume "$copy" switchyard-data switchyard-data && still_off switchyard-data && complete notes && wake || say problem switchyard "" "" "$(last_words)"
  fi
  finished switchyard || { make_again "$dir" switchyard && mark "done" switchyard; } || say problem switchyard "" "" "$(last_words)"
  [ ! -f "$dir/rebuild/config.json" ] || into /etc/switchyard 'cp "$FILE" /to/config.json; chmod 600 /to/config.json' -e "FILE=$dir/rebuild/config.json"
  once; forget
  say back
  [ -z "${KEEP:-}" ] || prune "$KEEP" "" "$copy"
  say open "$(docker port switchyard 3001/tcp 2>/dev/null | head -n 1 | sed 's/^.*:/http:\/\/localhost:/')"
}
# Only Switchyard's own notes, for when they are damaged. No app has anything to do with that. What there is of them now
# stays beside them, under a name that neither the copies nor their test look at. So does everything else in their folder.
notes(){ # copy
  local copy=$1 v=switchyard-data date
  say from "$copy" switchyard
  [ -n "$(rows "$copy" notes 2>/dev/null)" ] || give_up nocopy
  [ -s /tmp/date ] || date -u +%Y-%m-%dT%H-%M-%SZ >/tmp/date
  date=$(cat /tmp/date)
  # Cut off by the power, this starts once more, and then it may be done already.
  if ! into $v '[ -e "/to/switchyard.db.damaged-$DATE" ]' -e "DATE=$date" 2>/dev/null; then
    say testing files "" ""
    # They may have been damaged for days before anybody noticed.
    sums "$copy" "  volumes/$v\\." && open_files "/backups/$copy/volumes/$v" >/dev/null || give_up broken "$(last_words)"
    room_for "$copy" "$v" ""
    say doing volume "" "$v"
    remember "beside:$v" && beside "$copy" "$v" "$v" '
      find /to -mindepth 1 -maxdepth 1 ! -name ".switchyard-*" ! -name switchyard.db ! -name "switchyard.db-*" -exec cp -al -t $new {} +
      tar -C $new --numeric-owner --skip-old-files -xpf "$FILES.1.tar"; tar -C $new --numeric-owner -xpf "$FILES.2.tar"
      chown --reference=/to $new; chmod --reference=/to $new
      for file in /to/switchyard.db /to/switchyard.db-*; do [ ! -e "$file" ] || cp -al "$file" "$new/switchyard.db.damaged-$DATE${file#/to/switchyard.db}"; done' \
      -e "FILES=/backups/$copy/volumes/$v" -e "DATE=$date" || give_up part "$v" "$(last_words)"
    complete && wake || give_up half "$(last_words)"
  fi
  say doing switchyard "" ""
  docker restart -t 10 switchyard >/dev/null 2>/tmp/words || say problem switchyard "" "" "$(last_words)"
  say back switchyard
}
before(){ # time, words that have to become true by then
  local end=$1; shift
  until "$@" >/dev/null 2>/tmp/words; do [ "$(date +%s)" -lt "$end" ] || return 1; run sleep 1; done
}
healthy(){ docker exec "$(running dokploy)" curl -sf -m 5 http://127.0.0.1:3000/api/trpc/settings.health; }
in_dokploy(){ # A database that is busy for a moment hasn't said that there is nothing.
  local end=$(($(date +%s) + 60))
  until docker exec "$(running dokploy-postgres)" psql -U dokploy -d dokploy -Atc "$1" </dev/null 2>/tmp/words; do [ "$(date +%s)" -lt $end ] || return 1; run sleep 1; done
}
# About the app in "app", "kind" and "id": what Dokploy says of it, and whether its database answers.
state(){ in_dokploy "select \"$([ "$kind" = compose ] && echo composeStatus || echo applicationStatus)\" from \"$kind\" where \"${kind}Id\" = '$id'"; }
answers(){ local server; server=$(running "$app"); [ -n "$server" ] && ask "$kind" ping; }
# "how" it ended, if it has: the deployment that isn't one of the "old" ones. Dokploy may need a while to begin with it.
built(){ how=$(in_dokploy "select status from deployment where \"${kind}Id\" = '$id' and \"deploymentId\" not in ($old) and status::text in ('done', 'error', 'cancelled') limit 1") && [ -n "$how" ]; }
private(){ [[ $1 =~ ^(10|127|192\.168|169\.254|172\.(1[6-9]|2[0-9]|3[01])|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))\. ]]; }
ask_dokploy(){ # path, JSON
  { printf 'header = "x-api-key: %s"\nheader = "content-type: application/json"\nurl = "http://127.0.0.1:3000/api/%s"\n' "$key" "$1"; [ -z "${2:-}" ] || printf 'data = "%s"\n' "${2//\"/\\\"}"; } \
    | docker exec -i "$(running dokploy)" curl -sS -m 900 --fail-with-body -K -
}

# Makes services and containers again from what Docker said about them when the copy was made.
make_again(){ # copy's folder, "services" | "routers" | "switchyard"
  run node -e "$api"'
    const { readFileSync } = require("node:fs");
    const [, dir, what] = process.argv;
    const read = (name) => JSON.parse(readFileSync(`${dir}/rebuild/${name}.json`, "utf8") || "[]");
    const containers = read("containers");
    // On another computer the old address leads nowhere.
    const old = containers.flatMap((c) => c.Config.Env ?? []).map((line) => /^SWITCHYARD_HOST_IP=(.+)$/.exec(line)?.[1]).find(Boolean);
    const here = (env) => (env ?? []).map((line) => (old && process.env.ADDR ? line.replaceAll(old, process.env.ADDR) : line).replace(/^(ADVERTISE_ADDR=).+$/, (all, key) => (process.env.ADDR ? key + process.env.ADDR : all)));
    const container = async (made) => {
      const { Config, HostConfig, NetworkSettings } = made; const name = made.Name.slice(1);
      const now = await docker("GET", `/containers/${name}/json`);
      const networks = [];
      for (const [network, { Aliases }] of Object.entries(NetworkSettings.Networks)) {
        if (!["bridge", "none"].includes(network) && !now?.NetworkSettings.Networks[network] && await docker("GET", `/networks/${network}`)) networks.push([network, { Aliases: (Aliases ?? []).filter((alias) => !made.Id.startsWith(alias)) }]);
      }
      const connect = async (Container, all) => { for (const [network, EndpointConfig] of all) await docker("POST", `/networks/${network}/connect`, { Container, EndpointConfig }); };
      // One that is there only has to start again. The router then reads the addresses.
      if (now && name !== "switchyard") { await connect(name, networks); return docker("POST", `/containers/${name}/restart?t=5`); }
      // Switchyard is made as it was, because its notes can only be read with the secret it had then.
      const Image = await get(Config.Image).catch((error) => { if (now) return now.Config.Image; throw error; });
      if (now) networks.unshift(...Object.keys(now.NetworkSettings.Networks).filter((network) => network in NetworkSettings.Networks && network !== "bridge").map((network) => [network, {}]));
      const { Hostname, ...config } = Config; const [first, ...more] = networks;
      const make = async (as) => {
        await docker("POST", `/containers/create?name=${as}`, { ...config, Image, Env: here(config.Env), HostConfig, ...(first ? { NetworkingConfig: { EndpointsConfig: { [first[0]]: first[1] } } } : {}) });
        await connect(as, more);
      };
      if (!now) { await make(name); return docker("POST", `/containers/${name}/start`); }
      // The old one goes on until the new one is complete. From then on Docker starts it after a power cut also if it was
      // off, so that at every moment there is a Switchyard afterwards. "one_switchyard" then makes one of two.
      try {
        await make(`${name}-new`);
        await docker("POST", `/containers/${now.Id}/update`, { RestartPolicy: { Name: "always" } });
        await docker("POST", `/containers/${now.Id}/stop?t=10`);
        await docker("POST", `/containers/${now.Id}/rename?name=${name}-before`);
        await docker("POST", `/containers/${name}-new/rename?name=${name}`);
        await docker("POST", `/containers/${name}/start`);
      } catch (error) {
        const named = await docker("GET", `/containers/${name}/json`);
        if (named?.Id !== now.Id) {
          if (named) await docker("POST", `/containers/${named.Id}/rename?name=${name}-new`);
          await docker("POST", `/containers/${now.Id}/rename?name=${name}`);
        }
        await docker("POST", `/containers/${now.Id}/update`, { RestartPolicy: now.HostConfig.RestartPolicy }).catch(() => {});
        // Its notes have changed places already, and it still has the old ones open.
        await docker("POST", `/containers/${now.Id}/restart?t=10`).catch(() => {});
        await docker("DELETE", `/containers/${name}-new?force=true`).catch(() => {}); // it may not have been made
        throw error;
      }
      await docker("DELETE", `/containers/${now.Id}?force=true`);
    };
    (async () => {
      if (what === "services") {
        const secrets = await docker("GET", "/secrets");
        for (const { Spec } of read("services").sort((a, b) => b.Spec.Name.length - a.Spec.Name.length)) {
          if (await docker("GET", `/services/${Spec.Name}`)) continue;
          const task = Spec.TaskTemplate, inside = task.ContainerSpec;
          inside.Env = here(inside.Env);
          for (const secret of inside.Secrets ?? []) secret.SecretID = secrets.find((s) => s.Spec.Name === secret.SecretName)?.ID;
          for (const network of task.Networks ?? []) network.Target = "dokploy-network";
          inside.Image = await get(inside.Image);
          await docker("POST", "/services/create", Spec);
        }
        return;
      }
      const wrong = []; // One that can not be made is no reason to go without the others.
      for (const made of containers.filter((c) => (c.Name === "/switchyard") === (what === "switchyard"))) {
        await container(made).catch((error) => wrong.push(`${made.Name.slice(1)}: ${error.message}`));
      }
      if (wrong.length) throw new Error(wrong.join("; "));
    })().catch(fail);' "$1" "$2" 2>/tmp/words
}
# Cut off while a new Switchyard took the place of the old one, both are there. The one that runs keeps the name, and
# starts by itself as usual.
one_switchyard(){
  [ -n "$(docker ps -aq -f 'name=^/?switchyard-(new|before)$')" ] || return 0
  if docker inspect switchyard-before; then
    if [ "$(docker inspect -f '{{.State.Running}}' switchyard)" = true ]; then docker rm -f switchyard-before
    else docker rm -f switchyard; docker rename switchyard-before switchyard; fi
  fi
  docker update --restart unless-stopped switchyard; docker start switchyard
  docker rm -f switchyard-new
} >/dev/null 2>&1

# What the program says, for the person at the terminal, at the moment it says it. The awk of Debian and Ubuntu would
# wait until there is a lot to read.
in_words(){ # copy's folder
  local line what a b c d wrong="" unit=$'\037'
  while IFS= read -r line; do
    IFS=$unit read -r what a b c d <<<"${line//$tab/$unit}"
    [ "$what" != problem ] || wrong=1
    case "$what $a" in
      testing*) echo "Checking that the copy is intact" ;;
      "doing ground") echo "Getting Docker ready" ;;
      "doing off") echo "Switching the apps off" ;;
      "doing database"|"doing volume") echo "Putting back what $(whose "$1" "$c") has saved" ;;
      "doing dokploy") echo "Starting Dokploy" ;;
      "doing app") echo "Starting $c" ;;
      "doing switchyard") echo "Starting Switchyard" ;;
      newer*) echo "Newer than the copy, so it is gone: $b" ;;
      idle*) echo "Was switched off then, so it stays off: $b" ;;
      "problem key") echo "The apps have to be started by hand: open Dokploy and choose Deploy for each of them." ;;
      "problem app") echo "$c did not start: $d" ;;
      "problem place"|"problem part") echo "Not back yet: what $(whose "$1" "$c") has saved${d:+ ($d)}. Open Switchyard, go to Settings, then Backups, and put it back from this copy once more. If this copy is not in the list, click Change and type in ${1%/*}" ;;
      problem*) echo "This did not work: $a $c $d" ;;
      "failed room") echo "There is not enough room on the disk. Opened, the copy needs up to $(gb "$b"). $(gb "$c") are free, and $(gb "$d") of them have to stay free." ;;
      "failed broken") echo "This copy is damaged, so nothing was changed. Take another one. ($b)" ;;
      "failed off") echo "Not everything could be switched off. $b" ;;
      "failed half") echo "The files are back, but not everything could be switched on again. $b" ;;
      "failed dokploy") echo "What was saved is back, but Dokploy, the program that runs your apps, does not start with it." ;;
      "failed cut") echo "The power went off while everything was being put back. Not everything is back yet." ;;
      "failed part") echo "This could not be put back: what $(whose "$1" "$b") has saved. $c" ;;
      failed*) echo "It stopped: $a $b $c" ;;
      open*)
        if [ -n "$wrong" ]; then printf '\nNot everything is back as it was. It says above what is not. '; else printf '\nEverything is back. '; fi
        if [ -n "$a" ]; then echo "Open Switchyard at $a"; else echo "To get Switchyard, too, type: npx switchyard-cli up"; fi ;;
    esac
  done
}
gb(){ awk -v bytes="$1" 'BEGIN { printf "%.1f GB", bytes / 1000000000 }'; }
whose(){ # copy's folder, part of the copy
  awk -F '\t' -v part="$2" 'BEGIN { title["dokploy"] = title["dokploy-postgres"] = "Dokploy"; title["switchyard-assistant"] = "your assistant" }
    FILENAME ~ /apps.tsv$/ { title[$1] = $4; next } $3 == part { split($2, who, ","); print title[who[1]] ? title[who[1]] : who[1] ~ /^switchyard-/ ? "Switchyard" : who[1]; exit }' "$1/apps.tsv" "$1/parts.tsv"
}

# Started by hand, on the computer itself, which can also be a Mac: only plain words here.
by_hand(){
  local dir copy answer address again begun="" go=""
  dir=$(cd "$(dirname "$0")" && pwd); copy=${dir##*/}
  again="bash \"$dir/restore.sh\""; [ "$(uname)" = Darwin ] || again="sudo $again"
  [ -f "$dir/about.tsv" ] || { echo "Start the restore.sh that is in the folder of a copy."; exit 1; }
  [ -f "$dir/rebuild/services.json" ] && grep -q "^dokploy$tab" "$dir/parts.tsv" || { echo "Not everything is in this copy, so it cannot bring back a whole computer. Take another one."; exit 1; }
  command -v docker >/dev/null || { echo "Docker is not on this computer yet. README.txt says how to get it."; exit 1; }
  docker info >/dev/null 2>&1 || { printf 'Docker does not answer. Start it, then type this:\n  %s\n' "$again"; exit 1; }
  [ "$(docker inspect -f '{{.State.Running}}' switchyard-backup 2>/dev/null)" != true ] || { echo "Switchyard is making or putting back a copy right now. Try again when it is done."; exit 1; }
  printf '\nThis puts everything back as it was on %s (UTC):\n\n' "$(echo "${copy%Z}" | sed 's/T/, /; s/-\([0-9]*\)-\([0-9]*\)$/:\1/')"
  [ ! -f "$dir/apps.tsv" ] || awk -F '\t' '{ printf "  - %s (%s)\n", $4, $5 }' "$dir/apps.tsv"
  [ -z "$(docker ps -aq -f name=dokploy)" ] || printf '\nThere is a Switchyard on this computer already. What is newer than the copy will be gone.\n'
  if grep -qsxF "copy$tab$copy" "$(dirname "$dir")/.unfinished"; then
    begun=1; printf '\nThis was begun already, and not all of it is done. Type "go on" to do only what is missing, or "yes" to begin again: '
  else printf '\nType yes to start: '; fi
  read -r answer
  case $begun$answer in yes|1yes) ;; "1go on") go=1 ;; *) echo "Nothing was changed."; exit 1 ;; esac
  printf '\nIf the power goes off now, it goes on by itself as soon as the computer is on again.\n\n'
  # The first address that isn't one of Docker's own.
  address=$({ ip -4 -o addr show scope global 2>/dev/null | awk '$2 !~ /^(docker|veth|br-)/ { sub("/.*", "", $4); print $4 }'; hostname -I 2>/dev/null | tr ' ' '\n' | grep -v '^172\.17\.'; } | head -n 1)
  docker rm -f switchyard-backup >/dev/null 2>&1
  # In the background: if this window is closed, it goes on.
  docker run -d --name switchyard-backup --label switchyard.managed=true --init --no-healthcheck --network none -e "ADDR=$address" -e "GO_ON=$go" \
    -v /var/run/docker.sock:/var/run/docker.sock -v /etc/dokploy:/etc/dokploy -v "$(dirname "$dir")":/backups --entrypoint bash "$(about "$dir" image)" "/backups/$copy/restore.sh" all "$copy" >/dev/null || exit 1
  docker logs -f switchyard-backup 2>&1 | in_words "$dir"
  answer=$(docker inspect -f '{{.State.ExitCode}}' switchyard-backup); docker rm switchyard-backup >/dev/null
  [ "$answer" = 0 ] || { printf '\nIt did not get to the end. The copy is as it was. To start again, type this:\n  %s\n' "$again"; exit 1; }
}

# ---- the start ------------------------------------------------------------------------------------------------------

[ $# != 0 ] || { by_hand; exit; }
self=$(readlink -f "$0")
command=$1; shift
me=$(hostname) img=
trap tidy EXIT; trap 'stopped=1; exit 143' TERM INT HUP
mkdir -p /tmp/now; rm -f /tmp/now/*
# Docker starts "all" again if it was cut off, and it goes on where it was. Once: a computer that goes off again and
# again is no place for this. GO_ON=1: somebody wants it to go on.
start=1
if [ "$command" = all ]; then start=$(($(cat /tmp/starts 2>/dev/null) + 1)); echo $start >/tmp/starts; sync /tmp/starts; fi
ready || give_up docker "$(last_words)"
img=$(docker inspect -f '{{.Config.Image}}' "$me" 2>/tmp/words) || give_up docker "$(last_words)"
# A folder on another disk: without the mark that was left there, the disk isn't plugged in, and this is only the empty place for it.
[ -z "${MARKED:-}" ] || [ -e /backups/.switchyard ] || give_up gone
! lasting || docker update --restart on-failure:3 "$me" >/dev/null 2>&1
[ $start != 1 ] || cp /backups/.unfinished /tmp/unfinished 2>/dev/null

# What a run that was cut off left behind. In the owner's own folder there may be files of others.
drop_server; rm -rf /backups/.20*Z.part; one_switchyard
half(){ say failed half "$(last_words)"; [ "$command" = list ] || exit 1; }
if [ $start = 2 ] || [ "$start${GO_ON:-}" = 11 ]; then
  # The apps are switched on one after the other, as they were then. If nothing has changed places yet, they go on first.
  { wake - && forget_unchanged; } || half
  finished files || wake || half
else { wake && forget_unchanged; } || half; fi
if [ "$command" = all ]; then
  [ $start -lt 3 ] || give_up cut
  if [ -n "${GO_ON:-}" ]; then [ "$(unfinished copy)" = "$1" ] || give_up nocopy; elif [ $start = 1 ]; then rm -f /tmp/unfinished; fi
fi

case $command in
  make) make ;;
  test) [ -f "/backups/$1/parts.tsv" ] || give_up nocopy; test_copy "$1" ;;
  one) one "$@" ;;
  all) all "$1" ;;
  notes) notes "$1" ;;
  choose) choose ;;
  list) ;;
  *) note "What should be done? See the top of this file."; exit 2 ;;
esac
list
