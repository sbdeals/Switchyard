"""Hears and speaks for Switchyard, on the processor of this computer and without a way out.

GET  /health  {"hear": true, "speak": true, "problem": null}. False: not yet. With a problem: not at all.
POST /hear    one line of JSON with the names of the apps, then sound
              -> {"text": "Is Jellyfin running?", "quiet": 0.4}: the words, and the seconds since the last one
POST /say     {"text": "It is running.", "voice": "Hadley"} -> sound, while it is being made

Sound is always 16-bit numbers in one channel: 16000 a second to hear, 24000 to say.
What was said is never written down, only how long it was and how long it took.
"""
import base64, json, os, platform, re, select, signal, socket, threading, time, unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import sherpa_onnx
# ptts is imported in load(): on a processor without AVX2 that import ends the whole program.

MODELS = "/models"
HEAR_RATE, SAY_RATE = 16_000, 24_000
MOST_SOUND = 300 * HEAR_RATE * 2                 # five minutes
MOST_NAMES = 64 * 1024
MOST_TEXT = 2_000                                # characters: far more than a sentence
WINDOW = 512                                     # what the detector of talking looks at in one go: 32 ms


class Engine:
    recogniser = detector = speaker = None
    english: set[str] = set()
    voices: set[str] = set()
    problem: str | None = None


engine = Engine()
ears, mouth = threading.Lock(), threading.Lock()  # one of each at a time; the others wait for their turn


def log(**what) -> None:
    print(json.dumps(what), flush=True)


def missing_in_processor() -> list[str]:
    """What speaking needs and this processor doesn't have. Hearing works on every 64-bit processor."""
    if platform.machine() != "x86_64":
        return []
    with open("/proc/cpuinfo", encoding="utf-8") as file:
        flags = next((line.split(":", 1)[1].split() for line in file if line.startswith("flags")), [])
    return [one for one in ("avx2", "fma", "f16c", "bmi2") if one not in flags]


def load() -> None:
    began = time.monotonic()
    took = lambda: round((time.monotonic() - began) * 1000)
    try:
        # Hearing comes first: somebody is talking already.
        files = f"{MODELS}/moonshine-v2-base-en"
        engine.english = ordinary_words(f"{files}/tokens.txt")
        engine.detector = sherpa_onnx.VoiceActivityDetector(sherpa_onnx.VadModelConfig(sherpa_onnx.SileroVadModelConfig(
            f"{MODELS}/silero-vad/silero_vad.onnx", min_silence_duration=0.2, min_speech_duration=0.1, window_size=WINDOW)), buffer_size_in_seconds=60)
        engine.recogniser = sherpa_onnx.OfflineRecognizer.from_moonshine_v2(
            encoder=f"{files}/encoder_model.ort", decoder=f"{files}/decoder_model_merged.ort", tokens=f"{files}/tokens.txt", num_threads=1)
        log(event="hears", ms=took())
        if lacks := missing_in_processor():
            engine.problem = f"no {', '.join(lacks)}"
            return log(event="cannot_speak", why=engine.problem)
        import ptts
        ptts.set_num_threads(1)
        speaker = ptts.TTS(f"{MODELS}/phonon-31m-en", device="cpu", quant="q8", lang="en", voice_catalog=f"{MODELS}/voices")
        with open(f"{MODELS}/voices/voices.jsonl", encoding="utf-8") as file:
            engine.voices = {json.loads(line)["name"] for line in file}
        speaker.synth("Ready.", voice=min(engine.voices))         # the first words take longer than all others
        engine.speaker = speaker
        log(event="speaks", ms=took())
    except Exception as error:                   # for example a damaged file
        engine.problem = f"{type(error).__name__}: {error}"
        log(event="failed_to_start", error=engine.problem)


# ---- hearing ------------------------------------------------------------------------------------------------------

def spoken_part(sound: np.ndarray) -> tuple[int, int]:
    """From the first word to the last. Both 0: nobody spoke."""
    detector, start, end = engine.detector, len(sound), 0
    detector.reset()
    for at in range(0, len(sound) + WINDOW, WINDOW):
        if at < len(sound):
            detector.accept_waveform(sound[at: at + WINDOW])
        else:
            detector.flush()
        while not detector.empty():
            talk = detector.front
            start, end = min(start, talk.start), min(len(sound), talk.start + len(talk.samples))
            detector.pop()
    return (start, end) if end else (0, 0)


def pieces(sound: np.ndarray, least: int = 12, most: int = 25):
    """The recogniser repeats itself endlessly after 30 seconds. So long sound is cut at its quietest moment."""
    while len(sound) > most * HEAR_RATE:
        width = HEAR_RATE // 5
        zone = sound[least * HEAR_RATE: most * HEAR_RATE]
        cut = least * HEAR_RATE + int(np.convolve(zone * zone, np.ones(width), "valid").argmin()) + width // 2
        yield sound[:cut]
        sound = sound[cut:]
    yield sound


# "Yes. Yes. Yes.": it writes a very short sentence more than once now and then.
TWICE = re.compile(r"(?:^|(?<=[.?!] ))(\S[^.?!]{0,30}[.?!])(?: \1)+(?=\s|$)", re.I)


def recognise(sound: np.ndarray) -> tuple[str, float]:
    """The words, and how many seconds it has been quiet since the last one."""
    start, end = spoken_part(sound)
    quiet = (len(sound) - end) / HEAR_RATE
    # With a lot of quiet or noise around a short command the recogniser answers nothing. Of 60 it got 22 as they
    # came, and 58 with only 0.3 seconds around them. And without some silence at the end it repeats half a sentence
    # over and over when somebody is still talking: 16 of 56 times, and never with it.
    around, texts = HEAR_RATE * 3 // 10, []
    for piece in pieces(sound[max(0, start - around): end + around]) if end else ():
        if len(piece) >= HEAR_RATE // 5:
            stream = engine.recogniser.create_stream()
            stream.accept_waveform(HEAR_RATE, np.pad(piece, (0, around)))
            engine.recogniser.decode_stream(stream)
            texts.append(stream.result.text.strip())
    return TWICE.sub(r"\1", " ".join(filter(None, texts))), quiet


# ---- the names of the apps ----------------------------------------------------------------------------------------
# "Is jelly fin running?" -> "Is Jellyfin running?". No recogniser knows these names, so they come with the sound, and
# only those of the apps that are there: with a catalogue of 850, one ordinary sentence in twenty came out wrong.

WORD = re.compile(r"[^\W_][\w'’/-]*")
SOUNDS = [(re.compile(find), put) for find, put in (
    (r"ph", "f"), (r"ck|c(?![eiyh])|q", "k"), (r"c(?=[eiy])|z", "s"), (r"x", "ks"), (r"y", "i"), (r"(.)\1+", r"\1"))]
UNUSUAL = {                                      # said in a way that no rule finds
    "n8n": re.compile(r"\bn-?8[\w-]*(?: n\w{0,4})?\b|\b(?:(?:an|and|in|en|n|nen)[ -])?(?:8|eight|nate)[ -]?n(?:[ns]|[aeo]n[dts]?|en[ct]e?s?|ance|ets?|ad|ev)?\b", re.I),
    "Home Assistant": re.compile(r"\bhomocyst\w+", re.I),
    "Switchyard": re.compile(r"\bswitch[- ]h?ar[dt]\b", re.I),
    "Postgres": re.compile(r"\bpost[- ]?gr[ea][sz]e?\w{0,2}(?: ?q ?l)?\b", re.I),
}


def ordinary_words(tokens: str) -> set[str]:
    """The words that the recogniser knows as a whole: common English."""
    words = set()
    with open(tokens, encoding="ascii") as file:
        for line in file:
            try:
                token = base64.b64decode(line.split()[0]).decode()
            except (ValueError, IndexError):     # only a part of a letter
                continue
            if token[:1] == "\u2581" and token[1:].isalpha():
                words.add(token[1:].lower())
    return words


def sound_of(text: str) -> str:
    """How it sounds, roughly: the same letters for the same sound, no spaces."""
    text = re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFD", text.lower()))
    for find, put in SOUNDS:
        text = find.sub(put, text)
    return text


def alike(a: str, b: str) -> float:
    """1: the same. 0: nothing in common. One vowel for another is half a mistake: "vault word in" is Vaultwarden."""
    row = list(range(len(b) + 1))
    for i, c in enumerate(a, 1):
        new = [i]
        for j, d in enumerate(b, 1):
            new.append(min(new[-1] + 1, row[j] + 1, row[j - 1] + (0 if c == d else 0.5 if c in "aeiou" and d in "aeiou" else 1)))
        row = new
    return 1 - row[-1] / max(len(a), len(b))


def with_names(text: str, names: list[str]) -> str:
    text = re.sub(r"\b([Dd])isc(s?)\b", r"\1isk\2", text)  # "How full is my disc?"
    for name, heard in UNUSUAL.items():
        if any(name.lower() in one.lower() for one in names):
            text = heard.sub(name, text)
    # A name of ordinary words ("Photos") is heard rightly. Repairing it would only break "a photo".
    known = [(name, sound_of(name)) for name in names if any(word.lower() not in engine.english for word in WORD.findall(name))]
    words, hits = list(WORD.finditer(text)), []
    for i in range(len(words)):
        for n in range(1, min(4, len(words) - i) + 1):
            start, end = words[i].start(), words[i + n - 1].end()
            piece = text[start:end]
            if re.search(r"[.!?;:]", piece):     # no name goes on in the next sentence
                break
            if n == 1 and piece.lower() in engine.english:
                continue                         # an ordinary word means itself
            here = sound_of(piece)
            for name, there in known:
                if len(there) < 4 or here[:1] != there[0] or abs(len(here) - len(there)) > 0.2 * max(len(here), len(there)):
                    continue
                if n == 1 and (here + "s" == there or there + "s" == here):
                    continue                     # one invoice, many Invoices
                score = alike(here, there)
                if score >= (0.8 if n == 1 else 0.9):
                    hits.append((-score, start - end, start, end, name))
    chosen = []
    for _, _, start, end, name in sorted(hits):  # the best ones first, and each word only once
        if all(end <= other or start >= last for other, last, _ in chosen):
            chosen.append((start, end, name))
    for start, end, name in sorted(chosen, reverse=True):
        text = text[:start] + name + text[end:]
    return text


# ---- speaking -----------------------------------------------------------------------------------------------------

def without_quiet(chunks):
    """Starts with the first sound and ends 0.25 s after the last one. By itself it is quiet for up to 0.9 s at the end."""
    held, started = np.zeros(0, np.float32), False
    for chunk in chunks:
        sound = np.concatenate([held, chunk])
        loud = np.flatnonzero(np.abs(sound) > 0.005)
        if not len(loud):
            held = sound if started else sound[-SAY_RATE // 25:]
            continue
        yield sound[0 if started else max(0, loud[0] - SAY_RATE // 25): loud[-1] + 1]
        started, held = True, sound[loud[-1] + 1:]                # a pause in the sentence goes out with what follows it
    if started:
        yield held[: SAY_RATE // 4]


# ---- the door -----------------------------------------------------------------------------------------------------

class Door(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version, sys_version = "switchyard-voice", ""
    disable_nagle_algorithm = True               # the first sound goes out at once
    timeout = 30                                 # somebody who stops reading can't hold the voice for long

    def log_message(self, *_):                   # log() says what may be said
        pass

    def answer(self, status: int, **body) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def refuse(self, status: int, error: str) -> None:
        self.close_connection = True             # the rest of the question may still be on its way
        self.answer(status, error=error)

    def do_GET(self) -> None:
        if self.path != "/health":
            return self.refuse(404, "there is nothing here")
        self.answer(200, hear=engine.recogniser is not None, speak=engine.speaker is not None, problem=engine.problem)

    def do_POST(self) -> None:
        does, ready, most = {
            "/hear": (self.hear, engine.recogniser, MOST_NAMES + MOST_SOUND),
            "/say": (self.say, engine.speaker, 8 * MOST_TEXT),
        }.get(self.path, (None, None, 0))
        size = self.headers["Content-Length"] or ""
        if not does:
            return self.refuse(404, "there is nothing here")
        if not size.isdecimal():
            return self.refuse(411, "say how long it is")
        if int(size) > most:
            return self.refuse(413, "that is too long")
        if not ready:
            return self.refuse(503, engine.problem or "not yet")
        try:
            body = self.rfile.read(int(size))
            if len(body) == int(size):
                does(body)
        except (ConnectionError, TimeoutError):  # interrupted: nothing to report
            self.close_connection = True
        except Exception as error:               # only its kind: the message could contain what was said
            log(event="failed", at=self.path, error=type(error).__name__)
            self.close_connection = True

    def hear(self, body: bytes) -> None:
        began = time.monotonic()
        line, _, sound = body.partition(b"\n")
        try:
            names = [name for name in json.loads(line) if 2 < len(name) <= 60]
        except (ValueError, TypeError):
            return self.refuse(400, "first the names in one line, then the sound")
        with ears:
            if self.gone():
                return
            text, quiet = recognise(np.frombuffer(sound[: len(sound) & ~1], "<i2").astype(np.float32) / 32768)
        self.answer(200, text=with_names(text, names), quiet=round(quiet, 2))
        log(event="heard", seconds=round(len(sound) / 2 / HEAR_RATE, 1), ms=round((time.monotonic() - began) * 1000))

    def say(self, body: bytes) -> None:
        began, first, count = time.monotonic(), None, 0
        try:
            wanted = json.loads(body)
            text, voice = wanted["text"].strip(), wanted["voice"]
        except (ValueError, TypeError, KeyError, AttributeError):
            return self.refuse(400, "say what, and with which voice")
        if voice not in engine.voices:
            return self.refuse(400, "there is no such voice")
        if len(text) > MOST_TEXT or not re.search(r"\w", text):
            return self.refuse(400, "that can't be said")
        with mouth:
            if self.gone():
                return
            try:
                with engine.speaker.stream(text, voice=voice) as chunks:
                    self.send_response(200)
                    self.send_header("Content-Type", f"audio/pcm;rate={SAY_RATE}")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    for chunk in without_quiet(chunks):
                        if self.gone():
                            return
                        data = (np.clip(chunk, -1, 1) * 32767).astype("<i2").tobytes()
                        self.wfile.write(b"%x\r\n%b\r\n" % (len(data), data))
                        first, count = first or round((time.monotonic() - began) * 1000), count + len(chunk)
                self.wfile.write(b"0\r\n\r\n")
            finally:
                log(event="spoke", seconds=round(count / SAY_RATE, 1), first_ms=first, ms=round((time.monotonic() - began) * 1000))

    def gone(self) -> bool:
        """The person interrupted, or left the page."""
        try:
            return bool(select.select([self.connection], [], [], 0)[0]) and self.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    ThreadingHTTPServer.daemon_threads = True
    door = ThreadingHTTPServer(("0.0.0.0", 8880), Door)
    threading.Thread(target=load, daemon=True).start()
    door.serve_forever(3600)                     # seconds between two looks at whether it should end: it never should
