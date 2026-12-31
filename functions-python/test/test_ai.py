"""Reading a PDF against a stand-in for bloomwinnow; nothing leaves this machine.

    python -m pytest functions-python/test
"""
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
SEAL = "a" * 64
os.environ.update(BLOOMWINNOW_KEY="bw_test", OPENROUTER_SEAL=SEAL, OWNER_UID="owner",
                  GOOGLE_CLOUD_PROJECT="demo-bitsin",
                  FIREBASE_CONFIG='{"storageBucket": "demo-bitsin.appspot.com"}')
os.environ.setdefault("FIRESTORE_EMULATOR_HOST", "127.0.0.1:1")

import ai  # noqa: E402
import main  # noqa: E402

PDF = (HERE.parent.parent / "test_arxiv.pdf").read_bytes()


@pytest.fixture
def there(monkeypatch):
    """The stand-in: `answer(ask)` gives a text, or (status, body)."""
    state = SimpleNamespace(seen=[], lent=[], deleted=[], answer=lambda ask: "Answered.")

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            ask = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            state.seen.append((self.path, self.headers["Authorization"], ask))
            self.reply(state.answer(ask))

        def do_GET(self):
            state.seen.append((self.path, self.headers["Authorization"], None))
            self.reply(state.answer(None))

        def reply(self, got):
            status, body = got if isinstance(got, tuple) else (200, {"status": "done", "answer": got})
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_):
            pass

    class Blob:
        def __init__(self, name):
            self.name = name

        def upload_from_string(self, data, content_type):
            state.lent.append((self.name, data[:3], content_type))

        def delete(self):
            state.deleted.append(self.name)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    api = f"http://127.0.0.1:{server.server_port}"
    monkeypatch.setenv("BLOOMWINNOW_API", api)
    monkeypatch.setenv("OPENROUTER_API", api)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setattr(ai.time, "sleep", lambda s: None)
    monkeypatch.setattr(ai.storage, "bucket", lambda: SimpleNamespace(name="b", blob=Blob))
    yield state
    server.shutdown()


def made_pass(use="pass"):
    code = ("const a=require('./wikiware/accounts')._test;"
            f"process.stdout.write(a.seal({{provider:'openrouter',key:'sk-made-up'}},'{use}'))")
    return subprocess.run(["node", "-e", code], cwd=HERE.parent.parent / "functions-visitor", check=True,
                          capture_output=True, text=True, env={**os.environ, "OPENROUTER_SEAL": SEAL}).stdout


def test_a_pass_of_the_wikiware_function_opens_here(monkeypatch):
    sealed = made_pass()
    assert ai.open_pass(sealed, SEAL) == "sk-made-up"
    assert ai.open_pass(sealed, "b" * 64) is None
    assert ai.open_pass(made_pass("cookie"), SEAL) is None
    who = ai.who_asks("someone", {"pass": sealed})
    assert (who.on, who.key) == ("openrouter", "sk-made-up")
    assert "sk-made-up" not in repr(who)
    later = ai.time.time() + 400
    monkeypatch.setattr(ai.time, "time", lambda: later)
    assert ai.open_pass(sealed, SEAL) is None


def test_only_the_owner_is_answered_by_bloomwinnow(there):
    assert ai.ask(ai.who_asks("owner"), "Hello", level=1) == "Answered."
    path, auth, ask = there.seen[0]
    assert (path, auth, ask["need"]) == ("/ask", "Bearer bw_test", {"out": "text", "level": 1})
    assert "spend" not in ask


@pytest.fixture
def saved(monkeypatch):
    """What keys/{uid} holds."""
    keys = {}
    doc = lambda uid: SimpleNamespace(get=lambda: SimpleNamespace(to_dict=lambda: keys.get(uid)))
    monkeypatch.setattr(ai.firestore, "client", lambda: SimpleNamespace(
        collection=lambda name: SimpleNamespace(document=doc)))
    return keys


def test_anybody_else_is_answered_with_their_own_key(there, saved):
    seal = "console.log(require('./lib/ownKey.js').sealOwnKey('someone','bw_theirs',process.argv[1]))"
    saved["someone"] = saved["another"] = {"bloomwinnow": subprocess.run(
        ["node", "-e", seal, SEAL], cwd=HERE.parent.parent / "functions", capture_output=True, text=True, check=True).stdout.strip()}
    assert ai.ask(ai.who_asks("someone"), "Hello") == "Answered."
    assert there.seen[0][1] == "Bearer bw_theirs"
    assert ai.who_asks("another").on == "none"  # sealed for one person, useless for the next


def test_without_ai_a_pdf_is_still_read(there, saved):
    who = ai.who_asks("someone")
    assert who.on == "none"
    with pytest.raises(ai.NoAnswer, match="AI account of yours"):
        ai.ask(who, "Hello")
    assert main._named(PDF, "Some paper.pdf")
    assert main._drudge_headline(who, "A title") == ""
    assert there.seen == []


def test_pictures_are_lent_and_taken_back(there):
    ai.ask(ai.who_asks("owner"), "Look", main._page_pictures(PDF, 0, 2))
    links = there.seen[0][2]["images"]
    assert len(links) == 2
    assert all(l["url"].startswith("https://firebasestorage.googleapis.com/v0/b/b/o/asks%2F") for l in links)
    assert [b[1:] for b in there.lent] == [(b"\xff\xd8\xff", "image/jpeg")] * 2
    assert there.deleted == [b[0] for b in there.lent]


def test_an_openrouter_account_gets_the_pictures_in_the_question(there):
    there.answer = lambda ask: (200, {"choices": [{"message": {"content": "```md\n# Seen\n```"}}]})
    who = ai.Who("someone", "openrouter", "sk")
    assert ai.ask(who, "Look", [b"\xff\xd8\xff"]) == "# Seen"
    path, auth, ask = there.seen[0]
    assert (path, auth) == ("/chat/completions", "Bearer sk")
    assert ask["messages"][0]["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    there.answer = lambda ask: (402, {"error": {"message": "no credit"}})
    with pytest.raises(ai.Unavailable, match="no credit"):
        ai.ask(who, "Look")


def test_waiting_and_failing(there):
    replies = iter([(502, {}), (202, {"status": "running", "run_id": "c/t"}), (200, {"status": "running"}), "Late."])
    there.answer = lambda ask: next(replies)
    assert ai.ask(ai.who_asks("owner"), "x") == "Late."
    assert there.seen[0][2]["requestId"] == there.seen[1][2]["requestId"]
    assert there.seen[-1][0] == "/ask/c/t?wait=45"
    there.answer = lambda ask: (503, {"error": {"reason": "allowance", "message": "all used up"}})
    with pytest.raises(ai.Unavailable, match="all used up"):
        ai.ask(ai.who_asks("owner"), "x")
    there.answer = lambda ask: (200, {"status": "failed", "errors": ["it broke"]})
    with pytest.raises(ai.NoAnswer, match="it broke") as failed:
        ai.ask(ai.who_asks("owner"), "x")
    assert not isinstance(failed.value, ai.Unavailable)


def test_a_paper_is_corrected_from_its_pages(there, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "_upload_image", lambda article, name, path: f"https://img/{name}")

    def answer(ask):
        prompt = ask["prompt"]
        if "document classifier" in prompt:
            return "COMPLEX"
        if "triaging" in prompt:
            return "1 KEEP\n2: DISCARD\n3 - KEEP"
        if "MACHINE-EXTRACTED TEXT" in prompt:
            text = prompt.split("MACHINE-EXTRACTED TEXT:\n\n")[1]
            return "short" if "Abstract" in text else text.upper()
        return "For listening."

    there.answer = answer
    who = ai.who_asks("owner")
    assert main._route_pipeline(who, PDF) == main.PIPELINE_DEEP
    path = tmp_path / "a.pdf"
    path.write_bytes(PDF)
    (tmp_path / "images").mkdir()
    see, hear, kept = main._run_deep_pipeline(who, PDF, str(path), str(tmp_path / "images"), "a")
    asked = [a for _, _, a in there.seen if "MACHINE-EXTRACTED" in a["prompt"]]
    assert asked and all(1 <= len(a["images"]) <= main.MAX_PAGES_PER_CHUNK for a in asked)
    assert "<p>short</p>" not in see  # an answer that lost most of the text isn't taken
    assert "For listening." in hear
    assert len(there.deleted) == len(there.lent)


def test_chunks_meet_without_losing_or_doubling_text():
    text = "".join(f"Paragraph {i}. {'word ' * (i % 90)}\n\n" for i in range(300))
    cuts = [main._cut_near(text, page * len(text) // 9) for page in range(10)]
    assert (cuts[0], cuts[-1]) == (0, len(text))
    assert "".join(text[a:b] for a, b in zip(cuts, cuts[1:])) == text
    assert all(text[c - 2:c] == "\n\n" for c in cuts[1:-1])
    assert main._cut_near("x" * 5000, 2000) == 2000
