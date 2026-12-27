"""Which files the Drive sync takes. Needs the Firestore emulator:

    firebase emulators:exec --project demo-bitsin --only firestore "python -m pytest functions-python/test"
"""
import os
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
    for name in ("articles", "syncFailures"):
        for doc in db.collection(name).stream():
            doc.reference.delete()
    monkeypatch.setattr(main.firestore, "client", lambda: db)
    monkeypatch.setattr(main, "_drive_folder", lambda uid: "f")
    monkeypatch.setattr(main, "_download_pdf", lambda drive, file_id: b"")
    drive = mock.Mock()
    drive.files().get.side_effect = lambda fileId, fields: mock.Mock(execute=lambda: {"id": fileId, "name": fileId, "trashed": fileId == "thrown away"})
    monkeypatch.setattr(main, "_get_drive_service", lambda: drive)

    def run(listed, read=lambda file_id: None):
        monkeypatch.setattr(main, "_list_drive_pdfs", lambda *a, **k: [{"id": i, "name": i} for i in listed])

        def process(pdf, file_id, name, **k):
            read(file_id)
            db.collection("articles").add({"driveFileId": file_id})
            return {"articleId": file_id}

        monkeypatch.setattr(main, "_process_pdf", process)
        done = main._sync_impl(WHO)
        return [a["articleId"] for a in done["added"]], len(done["errors"])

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
