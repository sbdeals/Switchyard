"""Downloads the files that a list names, and checks each one: python fetch_models.py models.lock.jsonl /models"""
import hashlib, http.client, json, pathlib, sys, time, urllib.request


def download(url: str) -> bytes:
    for attempt in range(8):
        try:
            with urllib.request.urlopen(url, timeout=60) as answer:
                return answer.read()
        except (OSError, http.client.HTTPException) as error:
            status = getattr(error, "code", None)
            if attempt == 7 or status in (401, 403, 404, 410):
                raise
            # The runners of GitHub share their addresses, so "too many requests" (429) is about all of them together.
            wait = int(error.headers.get("Retry-After") or 0) if status == 429 else 0
            print(f"{url}: {error}. Trying again", flush=True)
            time.sleep(min(300, max(wait, 2 ** attempt)))


with open(sys.argv[1], encoding="utf-8") as listed:
    for file in map(json.loads, listed):
        data = download(file["url"])
        if hashlib.sha256(data).hexdigest() != file["sha256"]:
            raise SystemExit(f"{file['url']} is not what it was when it was chosen")
        path = pathlib.Path(sys.argv[2], file["path"])
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        print(f"{file['path']}: {len(data)} bytes", flush=True)
