"""Which files the Drive sync takes. Needs the Firestore emulator:

    firebase emulators:exec --project demo-bitsin --only firestore "python -m pytest functions-python/test"
"""
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pytest

if os.environ.get("FIRESTORE_EMULATOR_HOST", "127.0.0.1:1") == "127.0.0.1:1":  # what test_ai.py sets, where nothing listens
    pytest.skip("no Firestore emulator", allow_module_level=True)
os.environ.setdefault("GOOGLE_CLOUD_PROJECT", "demo-bitsin")
sys.path.insert(0, str(Path(__file__).parents[1]))
import ai  # noqa: E402
import main  # noqa: E402
from google.auth.credentials import AnonymousCredentials  # noqa: E402
from google.cloud import firestore as cloud  # noqa: E402

WHO = SimpleNamespace(uid="owner")


@pytest.fixture
def sync(monkeypatch):
    """Runs the sync on a folder with `listed`; `read` stands for the import and may raise."""
    db = cloud.Client(project="demo-bitsin", credentials=AnonymousCredentials())
    for name in ("articles", "syncFailures", "driveSeen", "settings", "meter", "allowedUsers", "config"):
        for doc in db.collection(name).stream():
            doc.reference.delete()
    monkeypatch.setattr(main.firestore, "client", lambda: db)
    monkeypatch.setattr(main, "_drive_folder", lambda drive, uid: "f")
    monkeypatch.setattr(ai.SecretParam, "value", property(lambda self: "owner"))
    db.document("allowedUsers/owner").set({})
    monkeypatch.setattr(main, "_download_pdf", lambda drive, file_id: b"")
    drive = mock.Mock()
    drive.files().get.side_effect = lambda fileId, fields, **k: mock.Mock(execute=lambda: {"id": fileId, "name": fileId, "trashed": fileId == "thrown away"})
    monkeypatch.setattr(main, "_get_drive_service", lambda: drive)

    def run(listed, read=lambda file_id: None, who=WHO):
        monkeypatch.setattr(main, "_list_drive_pdfs", lambda *a, **k: [{"id": i, "name": i} for i in listed])

        def process(pdf, file_id, name, **k):
            read(file_id)
            db.collection("articles").add({"driveFileId": file_id, "userId": k["who"].uid})
            return {"articleId": file_id}

        monkeypatch.setattr(main, "_process_pdf", process)
        done = main._sync_impl(who)
        return [a["articleId"] for a in done["added"]], len(done["errors"])

    run.db, run.drive = db, drive
    run.failures = db.collection("syncFailures")
    run.count = lambda i: (run.failures.document(i).get().to_dict() or {}).get("count")
    return run


def test_a_file_that_is_being_read_is_left_alone(sync):
    inner = []
    assert sync(["a"], lambda i: inner.append(sync(["a"]))) == (["a"], 0)
    assert inner == [([], 0)]
    assert sync(["a"]) == ([], 0)
    assert sync.count("a") is None


def test_a_try_that_ended_the_function_is_taken_up_later(sync):
    past = datetime.now(timezone.utc) - timedelta(minutes=1)
    sync.failures.document("a").set({"count": 1, "busyUntil": past})
    assert sync(["a"]) == (["a"], 0)


def test_a_failing_file_is_tried_three_times(sync):
    def broken(file_id):
        raise ValueError("bad file")

    for count in (1, 2, 3):
        assert sync(["a"], broken) == ([], 1)
        assert sync.count("a") == count
    assert sync(["a"], broken) == ([], 0)
    assert sync.failures.document("a").get().to_dict()["lastError"] == "bad file"


def test_an_outage_is_not_the_files_fault(sync):
    def out(file_id):
        raise ai.Unavailable("all used up")

    sync.failures.document("a").set({"count": 1})
    assert sync(["a", "b"], out) == ([], 1)
    assert (sync.count("a"), sync.count("b")) == (1, None)
    assert sync(["a", "b"]) == (["a", "b"], 0)


def test_an_older_file_asked_for_again_is_found(sync):
    for name in ("old", "thrown away"):
        sync.failures.document(name).set({"count": 0, "retry": True})
    sync.failures.document("given up").set({"count": 3, "retry": True})
    assert sync(["a"]) == (["a", "old"], 0)
    assert sync.count("old") is None


GUEST = SimpleNamespace(uid="guest")


def test_each_person_has_a_library_of_their_own(sync):
    assert sync(["a"]) == (["a"], 0)
    assert sync(["a"], who=GUEST) == (["a"], 0)
    assert sync(["a"], who=GUEST) == ([], 0)


def test_one_persons_failures_are_not_anothers(sync):
    def broken(file_id):
        raise ValueError("bad file")

    for _ in range(3):
        sync(["a"], broken, GUEST)
    assert sync(["a"], who=GUEST) == ([], 0)
    assert sync(["a"]) == (["a"], 0)


def test_a_guest_is_counted_and_stops_at_the_limit(sync):
    sync(["a"], who=GUEST)
    sync(["b"])
    assert {d.id[7:] for d in sync.db.collection("meter").stream()} == {"", "_guest"}
    sync.db.document("config/visitors").set({"monthlySeconds": 1})
    assert sync(["a", "c"], who=GUEST) == ([], 1)
    assert sync.failures.document("guest_c").get().to_dict()["count"] == 0
    assert sync(["c"]) == (["c"], 0)


def test_a_folder_that_has_not_changed_does_not_read_the_library(sync, monkeypatch):
    sync(["a"])
    look = lambda: [f["id"] for f in main._new_files(sync.drive, "owner", 500, unless_seen=True)]
    assert look() == []
    read = mock.Mock(side_effect=main._get_existing_drive_ids_fast)
    monkeypatch.setattr(main, "_get_existing_drive_ids_fast", read)
    assert look() == [] and not read.called
    monkeypatch.setattr(main, "_list_drive_pdfs", lambda *a, **k: [{"id": i, "name": i} for i in ("a", "b")])
    assert look() == ["b"] and look() == ["b"]
    sync(["a", "b"])
    look()
    read.reset_mock()
    assert look() == [] and not read.called
    sync.failures.document("old").set({"count": 0, "retry": True})
    assert look() == ["old"]


def test_a_folder_has_to_be_the_persons_own(monkeypatch):
    import people

    def look(email="me@example.com", verified=True, owner="me@example.com", name="Papers", mime="application/vnd.google-apps.folder"):
        monkeypatch.setattr(people.fb_auth, "get_user", lambda uid: SimpleNamespace(email=email, email_verified=verified))
        drive = mock.Mock()
        drive.files().get().execute.return_value = {"id": "f", "name": name, "mimeType": mime, "owners": [{"emailAddress": owner}] if owner else []}
        return people.folder_of(drive, "guest", "f", "words", "robot@example.com")

    assert look() == "Papers"
    assert look(owner="Me@Example.com") == "Papers"
    for wrong in ({"owner": "other@example.com"}, {"verified": False}, {"owner": ""}, {"email": None, "owner": ""},
                  {"mime": "application/pdf"}, {"owner": "other@example.com", "name": people.folder_code("another", "words")}):
        with pytest.raises(people.NotTheirs):
            look(**wrong)
    mine = "Papers " + people.folder_code("guest", "words")
    assert look(owner="other@example.com", name=mine) == mine


def test_a_folders_address_is_read():
    import people
    key = "1AbC-dEf_GhIjKlMnOp"
    for said in (key, f"https://drive.google.com/drive/folders/{key}?usp=sharing", f"https://drive.google.com/drive/u/1/folders/{key}", f"https://drive.google.com/open?id={key}"):
        assert people.folder_id(said) == key
    for said in ("", "papers", "https://example.com/x y"):
        assert people.folder_id(said) == ""


def test_queue_names_are_ones_google_takes():
    """A task function's queue has its name, and a queue's name holds no underscore: the deploy fails on it."""
    source = Path(main.__file__).read_text()
    tasks = re.findall(r"@tasks_fn\.on_task_dispatched\(.*?\n\)\ndef (\w+)", source, re.S)
    assert set(tasks) == set(re.findall(r'task_queue\("([^"]+)"\)', source))
    assert tasks and all(re.fullmatch(r"[A-Za-z0-9-]+", name) for name in tasks)


def test_pages_are_saved_into_the_library_whose_key_it_is(sync, monkeypatch):
    import base64
    import hashlib
    from flask import Flask, request
    key = "bitsin_" + "k" * 43
    sync.db.document("keys/ann").set({"savingHash": hashlib.sha256(key.encode()).hexdigest()})
    monkeypatch.setattr(main.fb_auth, "get_user", lambda uid: SimpleNamespace(email=f"{uid}@example.com", email_verified=True))
    monkeypatch.setattr(main.storage, "bucket", lambda: mock.MagicMock())
    queued = []
    monkeypatch.setattr(main.fb_functions, "task_queue", lambda name: SimpleNamespace(enqueue=lambda d: queued.append(d)))
    html = "<article>" + "<p>One sentence with words enough to be an article.</p>" * 20 + "</article>"

    def send(bearer, method="POST", **more):
        page = {"filename": "a", "sourceUrl": "https://example.com/a", "readerHtml": html,
                "pdfBase64": base64.b64encode(b"%PDF-1.4 x").decode(), **more}
        with Flask("t").test_request_context("/?id=" + more.get("id", ""), method=method,
                                              headers={"Authorization": f"Bearer {bearer}"},
                                              json=page if method == "POST" else None):
            got = main.ingest_external.__wrapped__(request)
        return got.status_code, got.get_json()

    assert send("bitsin_" + "x" * 43)[0] == 401
    assert send("")[0] == 401
    status, hers = send(key)
    assert (status, hers["status"]) == (200, "ready")
    kept = sync.db.document(f"articles/{hers['articleId']}").get().to_dict()
    assert (kept["userId"], kept["guest"], kept["unlabelled"], kept["bytes"]) == ("ann", True, True, 10)
    assert send(key)[1]["status"] == "exists"
    his = send("owner")[1]  # the site's own secret, in these tests
    assert his["status"] == "ready" and his["articleId"] != hers["articleId"]
    assert "guest" not in sync.db.document(f"articles/{his['articleId']}").get().to_dict()
    assert send(key, "GET", id=his["articleId"])[0] == 404
    assert send(key, "GET", id=hers["articleId"]) == (200, {"status": "ready"})
    assert send(key, readerEmail="bob@example.com")[0] == 403
    assert len(queued) == 2

    sync.db.document("config/visitors").set({"closed": True})
    assert send(key)[0] == 401
    sync.db.document("config/visitors").delete()


def test_an_archive_is_its_readers_own(sync, monkeypatch):
    sent = []
    monkeypatch.setattr(main.httpx, "post", lambda url, json, **k: sent.append((url, json["secret"])) or SimpleNamespace(json=lambda: {"fileId": "F"}))
    own = {"address": "https://script.google.com/macros/s/x/exec", "secret": "hers"}
    monkeypatch.setattr(ai, "brought", lambda uid, what: own if uid == "ann" else {})
    ref = sync.db.collection("articles").document("x")
    ref.set({"userId": "ann"})
    main._archive_to_drive(ref, "ann", "x", "a.pdf", b"", "")
    main._archive_to_drive(ref, "bob", "x", "a.pdf", b"", "")
    assert sent == [(own["address"], "hers")]
    assert ref.get().to_dict()["driveFileId"] == "F"


def test_what_a_reader_brought_opens_as_in_the_page_functions():
    sealed = os.popen("cd " + str(Path(__file__).parents[2] / "functions") + " && node -e \""
                      "console.log(require('./lib/ownKey').sealOwnKey('ann|archive','{}','w'))\"").read().strip()
    assert ai.open_own_key("ann|archive", sealed, "w") == "{}"
    assert ai.open_own_key("ann|server", sealed, "w") == ""
    assert ai.open_own_key("bob|archive", sealed, "w") == ""
