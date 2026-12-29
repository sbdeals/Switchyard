"""Does the voice work? Run it inside of the container, which needs no network for that:

  docker run -d --name voice-check --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 1g <image>
  docker exec -i voice-check python - < check.py
"""
import http.client, json, random, struct, sys, time

sys.path.insert(0, "/app")
import numpy as np
import server


def ask(method, path, body=None, headers={}):
    link = http.client.HTTPConnection("127.0.0.1", 8880, timeout=60)
    link.request(method, path, body, headers)
    answer = link.getresponse()
    return answer.status, answer.read()

def say(text, voice="Hadley"):
    return ask("POST", "/say", json.dumps({"text": text, "voice": voice}))

def hear(sound, names=()):
    status, body = ask("POST", "/hear", json.dumps(names).encode() + b"\n" + sound)
    return status, json.loads(body)

def recorded(sound):
    """What it said, as a microphone records it: 16000 numbers a second instead of 24000."""
    x = np.frombuffer(sound, "<i2").astype(np.float32)
    n = len(x) * 2 // 3
    return np.interp(np.arange(n) * 1.5, np.arange(len(x)), x).astype("<i2").tobytes()

def check(what, right, seen=""):
    print("ok   " if right else "WRONG", what, seen, flush=True)
    if not right:
        raise SystemExit(1)

quiet = lambda seconds: bytes(int(seconds * 32000))

began = time.monotonic()
health = {"hear": False, "speak": False, "problem": "no response"}
while time.monotonic() - began < 90:
    try:
        health = json.loads(ask("GET", "/health")[1])
        if health["hear"] and (health["speak"] or health["problem"]):
            break
    except OSError:
        pass
    time.sleep(0.2)
check("it is ready", health["hear"], health)

server.engine.english = server.ordinary_words("/models/moonshine-v2-base-en/tokens.txt")
for heard, meant, names in (
    ("Is jelly fin running?", "Is Jellyfin running?", ["Jellyfin"]),
    ("Open vault word in, please.", "Open Vaultwarden, please.", ["Vaultwarden", "Immich"]),
    ("Why is N8 nents so slow?", "Why is n8n so slow?", ["n8n"]),
    ("Is an eight-nev running?", "Is n8n running?", ["n8n"]),
    ("Restart Nate Nance", "Restart n8n", ["n8n"]),
    ("Is switch art up to date?", "Is Switchyard up to date?", ["Switchyard"]),
    ("Is homocysteine running?", "Is Home Assistant running?", ["Home Assistant"]),
    ("Switch your lights off, and switch all of them on again.", "Switch your lights off, and switch all of them on again.", ["Switchyard"]),
    ("Delete eight names from the list.", "Delete eight names from the list.", ["n8n"]),
    ("Move eight notes, I am back in eight nights.", "Move eight notes, I am back in eight nights.", ["n8n"]),
    ("How full is my disc?", "How full is my disk?", []),
    ("Send me a photo of the invoice.", "Send me a photo of the invoice.", ["Photos", "Invoices"]),
):
    check("names", server.with_names(heard, names) == meant, server.with_names(heard, names))

status, answer = hear(quiet(3))
check("quiet is no text", status == 200 and answer == {"text": "", "quiet": 3.0}, answer)
noise = random.Random(1)
status, answer = hear(b"".join(struct.pack("<h", noise.randint(-900, 900)) for _ in range(48000)))
check("noise is no text", answer["text"] == "", answer)

if health["speak"]:
    for voice in ("Hadley", "Trevor", "Imogen"):
        status, sound = say("Is Jellyfin running, and how full is the disk?", voice)
        check(f"{voice} speaks", status == 200 and 1.5 < len(sound) / 48000 < 6, f"{len(sound) / 48000:.1f} s")
        text = hear(recorded(sound), ["Jellyfin", "Immich"])[1]["text"]
        check("and is understood", text.startswith("Is Jellyfin running") and "full" in text, text)
    for command in ("How full is my disk?", "Make a backup now.", "Yes, please."):
        for seconds in (1, 3):
            answer = hear(quiet(seconds) + recorded(say(command, "Trevor")[1]) + quiet(seconds))[1]
            check(f"with {seconds} s of quiet around it", answer["text"][:3] == command[:3] and seconds - 0.1 < answer["quiet"] < seconds + 0.6, answer)
    whole = recorded(say("I would like to have a place where my family can keep recipes and shopping lists.", "Edwin")[1])
    for share in (0.3, 0.4, 0.5, 0.6, 0.7):
        text = hear(whole[: int(len(whole) * share) // 2 * 2])[1]["text"]
        words = text.lower().split()
        check("half a sentence is written once", text.startswith("I would") and len(set(words)) >= len(words) - 1, text)
    link = http.client.HTTPConnection("127.0.0.1", 8880, timeout=60)
    link.request("POST", "/say", json.dumps({"text": "One and two and three and four and five and six and seven and eight. " * 20, "voice": "Hadley"}))
    link.getresponse().read(4800)
    link.close()
    before = time.monotonic()
    say("Yes.")
    check("interrupted, it stops", time.monotonic() - before < 10, f"{time.monotonic() - before:.1f} s")
    check("no voice of that name", say("Hello.", "Nobody")[0] == 400)
    check("nothing to say", say("...")[0] == 400)
else:
    missing = server.missing_in_processor()
    check("no speech on this processor", bool(missing) and health["problem"] == f"no {', '.join(missing)}"
          and say("Hello.")[0] == 503, health["problem"])
check("no names", ask("POST", "/hear", b"no json\n" + quiet(1))[0] == 400)
check("nothing recorded", hear(b"")[1] == {"text": "", "quiet": 0.0})
check("no such address", ask("GET", "/etc/passwd")[0] == 404 and ask("POST", "/v1/models", b"x")[0] == 404)
check("too long", ask("POST", "/hear", None, {"Content-Length": "10000000"})[0] == 413)
print("all good")
