"""Who may use bitsin, what other people's work may cost the house, and whose Drive folder is whose.

functions/src/auth.ts and meter.ts hold the first two for the Node functions and
count into the same documents.
"""

import hashlib
import hmac
import math
import re
import time
from contextlib import contextmanager
from datetime import datetime, timezone

from firebase_admin import auth as fb_auth, firestore
from firebase_functions import https_fn
from google.cloud.firestore_v1.base_query import FieldFilter
from googleapiclient.errors import HttpError

Code = https_fn.FunctionsErrorCode

MONTH_S = 60_000  # at most $1.75, as MONTH in meter.ts
ONE_PERSON = 1 / 4
ARTICLES = 1000  # for one person
BYTES = 1024 ** 3  # for one person, PDFs and all
EVERYBODY = 10 * 1024 ** 3  # about 25 cents a month
MAX_PDF = 20 * 1024 * 1024


def refuse(code, message: str) -> https_fn.HttpsError:
    return https_fn.HttpsError(code=code, message=message)


def of_the_house(uid: str) -> bool:
    return firestore.client().collection("allowedUsers").document(uid).get().exists


def _config() -> dict:
    return firestore.client().document("config/visitors").get().to_dict() or {}


def require_person(req: https_fn.CallableRequest) -> str:
    """Anybody whose email address is confirmed, as every Google account's is."""
    if not req.auth:
        raise refuse(Code.UNAUTHENTICATED, "Sign in first.")
    if of_the_house(req.auth.uid):
        return req.auth.uid
    if not (req.auth.token or {}).get("email_verified"):
        raise refuse(Code.PERMISSION_DENIED,
                     "This account's email address isn't confirmed. Sign in with Google instead.")
    if _config().get("closed") is True:
        raise refuse(Code.UNAVAILABLE, "bitsin isn't taking new articles or questions right now. "
                                       "Your library is still here.")
    return req.auth.uid


# ── What it may cost ──────────────────────────────────────────────────────────

def _meters(uid: str) -> tuple:
    month = datetime.now(timezone.utc).strftime("%Y-%m")
    meter = firestore.client().collection("meter")
    return meter.document(month), meter.document(f"{month}_{uid}")


def no_time_left(uid: str) -> str:
    """Why nothing more can be computed for this person this month; empty when it can."""
    if of_the_house(uid):
        return ""
    most = float(_config().get("monthlySeconds", MONTH_S))
    used, mine = ((ref.get().to_dict() or {}).get("seconds", 0) for ref in _meters(uid))
    after = " It goes on when the next one begins."
    if used >= most:
        return "bitsin has no more computing time for this month." + after
    if mine >= most * ONE_PERSON:
        return "You have used your share of bitsin's computing time for this month." + after
    return ""


@contextmanager
def metered(uid: str):
    """Counts the seconds spent for anybody but the house, and refuses past the limit."""
    if of_the_house(uid):
        yield
        return
    why = no_time_left(uid)
    if why:
        raise refuse(Code.RESOURCE_EXHAUSTED, why)
    begun = time.monotonic()
    try:
        yield
    finally:
        seconds = firestore.firestore.Increment(math.ceil(time.monotonic() - begun))
        for ref in _meters(uid):
            ref.set({"seconds": seconds}, merge=True)


def _sum_and_count(query) -> tuple[int, float]:
    got = {a.alias: a.value for row in query.count("n").sum("bytes", "b").get() for a in row}
    return int(got.get("n") or 0), float(got.get("b") or 0)


def no_room(uid: str, more: int = 0) -> str:
    """Why this person can't keep another article; empty when they can. functions-visitor/library.js asks the same."""
    if of_the_house(uid):
        return ""
    articles = firestore.client().collection("articles")
    count, kept = _sum_and_count(articles.where(filter=FieldFilter("userId", "==", uid)))
    if count >= ARTICLES:
        return f"Your library is full: {ARTICLES} articles is the most. Delete some to make room."
    if kept + more > BYTES:
        return "Your library is full. Delete some long articles to make room."
    _, everybody = _sum_and_count(articles.where(filter=FieldFilter("guest", "==", True)))
    if everybody + more > EVERYBODY:
        return "bitsin has no more room for new articles right now. What you have stays."
    return ""


# ── Whose folder ──────────────────────────────────────────────────────────────

def folder_id(said: str) -> str:
    """The id in a folder's address, or the id itself; empty when it is neither."""
    said = (said or "").strip()
    found = re.search(r"/folders/([\w-]{10,100})", said) or re.search(r"[?&]id=([\w-]{10,100})", said)
    if found:
        return found.group(1)
    return said if re.fullmatch(r"[\w-]{10,100}", said) else ""


def folder_code(uid: str, words: str) -> str:
    """Written into a folder's name, it shows that this person may change the folder."""
    return "bitsin-" + hmac.new(words.encode(), f"folder|{uid}".encode(), hashlib.sha256).hexdigest()[:8]


class NotTheirs(Exception):
    """A folder that can't be read, or can't be shown to be this person's."""


def folder_of(drive, uid: str, folder: str, words: str, address: str) -> str:
    """The name of a folder this person may have watched.

    The folder is shared with bitsin's own account, and so are other people's. So
    it has to be theirs: owned by the Google account they sign in with, or named
    with their own code.
    """
    try:
        got = drive.files().get(
            fileId=folder, supportsAllDrives=True,
            fields="id,name,mimeType,trashed,owners(emailAddress)").execute()
    except HttpError as e:
        if e.resp.status in (403, 404):
            raise NotTheirs(f"bitsin can't see that folder. Share it with {address} as a viewer, then try again.") from e
        raise
    if got.get("mimeType") != "application/vnd.google-apps.folder" or got.get("trashed"):
        raise NotTheirs("That is not a folder in Google Drive.")
    person = fb_auth.get_user(uid)
    email = (person.email or "").lower() if person.email_verified else ""
    owners = {(o.get("emailAddress") or "").lower() for o in got.get("owners") or []}
    code = folder_code(uid, words)
    if (email and email in owners) or code in got.get("name", ""):
        return got["name"]
    raise NotTheirs(f"That folder belongs to another Google account than the one you signed in with. "
                    f"If it is yours, put {code} into its name, then try again.")
