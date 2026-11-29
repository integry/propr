"""Decide whether a changed OAuth credential looks like a genuine token refresh.

Pi, OpenCode and Antigravity write OAuth token fields the run changed in its
disposable credential copy back to the host store. The agent CLI and the task
run as the same user, so the task can rewrite those fields too; this check is
what keeps a task edit from being persisted as if the provider had refreshed
the login. It cannot tell a forged but plausible refresh from a real one, only
refuse every change that does not look like one.

A refreshed entry is accepted only when all of these hold:

1. The access token changed and is not empty.
2. The expiry moved forward: later than the seeded expiry, later than now and
   at most MAX_EXPIRY_AHEAD_SECONDS ahead.
3. The refresh token is unchanged or rotated to a non-empty value.
4. Every token field has the seeded type, at most MAX_TOKEN_CHARS characters
   and no whitespace or control characters. A JWT-shaped seeded access token
   (three base64url segments whose header and payload are JSON objects) must
   stay JWT-shaped, and the payload's `exp`, when present (even as null), must
   be a finite number matching the new expiry within
   JWT_EXP_TOLERANCE_SECONDS.

(The host entry must also still equal the baseline: that compare-and-swap is
done by each caller, under its own lock.)

The credential helpers load this module by path from the root-owned
directory they are installed in (load_refresh_policy in each), never through
sys.path, and without writing bytecode there.
"""

import base64
import binascii
import json
import math
import re
import sys
import time
import unicodedata
from datetime import datetime, timedelta, timezone

# Google refresh tokens and opaque access tokens are a few hundred characters;
# JWT access tokens a few kilobytes.
MAX_TOKEN_CHARS = 16 * 1024
# Refresh tokens expire long before this; an access token never lives this long.
MAX_EXPIRY_AHEAD_SECONDS = 400 * 24 * 60 * 60
# Pi stores expires as the server's expires_in minus a five minute margin, so
# the JWT's own exp is a few minutes later; allow that and some clock skew.
JWT_EXP_TOLERANCE_SECONDS = 15 * 60

EPOCH_MS = "epoch-ms"
RFC3339 = "rfc3339"

# Per store format: (access field, refresh field, expiry field, expiry encoding).
FORMATS = {
    "pi": ("access", "refresh", "expires", EPOCH_MS),
    "opencode": ("access", "refresh", "expires", EPOCH_MS),
    "antigravity": ("access_token", "refresh_token", "expiry", RFC3339),
}

# Only the form Go's time.Time JSON decoding reads back: ASCII digits (not
# every Unicode digit int() accepts) and uppercase T and Z (RFC 3339 allows
# lowercase, Go does not). The expiry is persisted as written, unnormalized.
RFC3339_PATTERN = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?(?:(Z)|([+-])([0-9]{2}):([0-9]{2}))"
)
BASE64URL_SEGMENT = re.compile(r"[A-Za-z0-9_-]+")
MISSING_EXP = object()


def finite_number(value):
    """A JSON number as a finite float, else None. An integer too large for a
    float (valid JSON of any length) is no number here, not an OverflowError."""
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) else None


def value_type(value):
    """The JSON type name of a token field value."""
    if isinstance(value, str):
        return "string"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return "number"
    if isinstance(value, bool):
        return "boolean"
    if value is None:
        return "null"
    return "array" if isinstance(value, list) else "object" if isinstance(value, dict) else "unknown"


def parse_rfc3339(value):
    """Seconds since the epoch of an RFC 3339 timestamp (as Go writes time.Time), else None."""
    if not isinstance(value, str):
        return None
    match = RFC3339_PATTERN.fullmatch(value)
    if match is None:
        return None
    year, month, day, hour, minute, second, fraction, utc, sign, offset_hours, offset_minutes = match.groups()
    # RFC 3339 offsets are 00-23 hours and 00-59 minutes. timedelta would
    # normalize an out-of-range minute (+00:99 as +01:39), letting an
    # unreadable timestamp through as a valid expiry.
    if not utc and (int(offset_hours) > 23 or int(offset_minutes) > 59):
        return None
    try:
        offset = timezone.utc if utc else timezone((-1 if sign == "-" else 1) * timedelta(hours=int(offset_hours), minutes=int(offset_minutes)))
        moment = datetime(int(year), int(month), int(day), int(hour), int(minute), int(second), tzinfo=offset)
    except ValueError:
        return None
    return moment.timestamp() + (int(fraction) / 10 ** len(fraction) if fraction else 0)


def expiry_seconds(value, encoding):
    """The expiry in seconds since the epoch, or None when it is not of the encoding."""
    if encoding == EPOCH_MS:
        number = finite_number(value)
        return None if number is None else number / 1000
    return parse_rfc3339(value)


def has_bad_characters(value):
    return any(character.isspace() or unicodedata.category(character).startswith("C") for character in value)


def decode_segment(segment):
    padded = segment + "=" * (-len(segment) % 4)
    try:
        value = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
    except (binascii.Error, ValueError, UnicodeDecodeError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def jwt_payload(token):
    """The payload of a JWT-shaped token, else None."""
    if not isinstance(token, str):
        return None
    segments = token.split(".")
    if len(segments) != 3 or not all(BASE64URL_SEGMENT.fullmatch(segment) for segment in segments):
        return None
    if decode_segment(segments[0]) is None:
        return None
    return decode_segment(segments[1])


def refusal(store_format, seeded, refreshed, now=None):
    """Why `refreshed` is no genuine refresh of `seeded`, or None when it looks like one."""
    access, refresh, expiry, encoding = FORMATS[store_format]
    if not isinstance(seeded, dict) or not isinstance(refreshed, dict):
        return "the credential is not a JSON object"
    now = time.time() if now is None else now

    # Rule 4 (types first, so a mistyped field is reported as such).
    for name in (access, refresh, expiry):
        if name not in seeded:
            return f"the seeded entry has no {name}"
        if name not in refreshed:
            return f"{name} was removed"
        if value_type(refreshed[name]) != value_type(seeded[name]):
            return f"{name} changed type from {value_type(seeded[name])} to {value_type(refreshed[name])}"
    for name in (access, refresh):
        if not isinstance(seeded[name], str):
            return f"the seeded {name} is not a string"
    seeded_expiry = expiry_seconds(seeded[expiry], encoding)
    if seeded_expiry is None:
        return f"the seeded {expiry} is not a valid expiry"
    new_expiry = expiry_seconds(refreshed[expiry], encoding)
    if new_expiry is None:
        return f"{expiry} is not a valid {'RFC 3339 timestamp' if encoding == RFC3339 else 'epoch milliseconds value'}"

    # Rule 1.
    if refreshed[access] == "":
        return f"{access} is empty"
    if refreshed[access] == seeded[access]:
        return f"{access} did not change"
    # Rule 2.
    if new_expiry <= seeded_expiry:
        return f"{expiry} did not move forward"
    if new_expiry <= now:
        return f"{expiry} is not in the future"
    if new_expiry > now + MAX_EXPIRY_AHEAD_SECONDS:
        return f"{expiry} is more than {MAX_EXPIRY_AHEAD_SECONDS // 86400} days in the future"
    # Rule 3.
    if refreshed[refresh] == "" and seeded[refresh] != "":
        return f"{refresh} was emptied"
    # Rule 4: the token values themselves.
    for name in (access, refresh):
        value = refreshed[name]
        if len(value) > MAX_TOKEN_CHARS:
            return f"{name} is longer than {MAX_TOKEN_CHARS} characters"
        if has_bad_characters(value):
            return f"{name} contains whitespace or control characters"
    if jwt_payload(seeded[access]) is not None:
        payload = jwt_payload(refreshed[access])
        if payload is None:
            return f"{access} is no longer a JWT"
        # A present exp (even null) must be a number matching the new expiry.
        exp = finite_number(payload["exp"]) if "exp" in payload else MISSING_EXP
        if exp is not MISSING_EXP and (exp is None or abs(exp - new_expiry) > JWT_EXP_TOLERANCE_SECONDS):
            return f"the JWT exp of {access} does not match {expiry}"
    return None


def warn_refused(agent, provider, reason):
    """The one warning for a refused write-back of one provider entry."""
    print(
        f"Warning: not writing {agent} OAuth credentials back for {provider}: {reason}, "
        f"so the change does not look like a token refresh. The host keeps its previous login.",
        file=sys.stderr,
    )

