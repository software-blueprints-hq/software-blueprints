---
sidebar_position: 2
title: "OIDC Login & Refresh-Token Rotation: PKCE, ID Token Validation & Theft Detection"
description: "Sign users in with any OpenID Connect provider using Authorization Code + PKCE, validate ID tokens strictly, and run your own sessions with short-lived Ed25519 access tokens and rotating, hashed refresh tokens with reuse detection, grace windows, absolute lifetimes and key rotation."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# OIDC Login & Refresh-Token Rotation

<BlueprintVerificationBadge
  blueprintId="security-oidc-sessions"
  lastVerifiedDate="December 2026"
  runtimeVersion="Python 3.12 + PyJWT 2 + cryptography + FastAPI + PostgreSQL 16"
  dockerStatus="API + Postgres + OIDC provider (mock-oauth2-server); browser flow, refresh, replay verified over HTTP"
  testSuite="PKCE, state, ID-token attacks, rotation, reuse detection, 20-way race, real IdP flow (37/37)"
  ciStatus="Passing"
/>

Authentication bugs are rarely in the cryptography. They're in the glue around it:

1. **Missing or reusable `state`**: an attacker logs the victim into the attacker's account (login CSRF), or a callback URL is replayed.
2. **Authorization codes without PKCE**: an intercepted code (a malicious app on mobile, a leaky log) can be redeemed by anyone.
3. **Weak ID-token checks**: skipping `aud` accepts tokens issued to other apps. Skipping `nonce` accepts replayed tokens. Trusting the header's `alg` enables `alg: none` and the **HS256 key-confusion** attack.
4. **Long-lived access tokens**: a leaked token works for days, and logout means nothing.
5. **Static refresh tokens**: a refresh token copied once grants access for months, and nobody can tell.
6. **Plaintext tokens in the database**: one SQL injection or backup leak exposes every session.

This blueprint implements both halves of real-world auth:
- **Login:** a relying party for any OIDC provider (Okta, Entra ID, Auth0, Google, Keycloak) with Authorization Code + PKCE and strict ID-token validation.
- **Sessions:** your own tokens, with short-lived Ed25519 access JWTs that any service can verify through a JWKS endpoint, and opaque refresh tokens that are **hashed at rest** and **rotated on every use**. Replaying a rotated token is treated as theft and kills the whole session.

---

## 1. Architecture

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as App (this blueprint)
    participant I as Identity provider
    participant DB as Postgres (refresh_tokens)

    B->>A: GET /login
    A->>A: state, nonce, PKCE verifier (server-side, single use, 10 min)
    A-->>B: 302 to IdP /authorize (code_challenge=S256)
    B->>I: user signs in
    I-->>B: 302 /callback?code&state
    B->>A: GET /callback
    A->>I: POST /token (code + code_verifier)
    I-->>A: id_token (RS256)
    A->>A: verify signature (JWKS), alg allowlist, iss, aud, exp, nonce
    A->>DB: INSERT sha256(refresh), new family
    A-->>B: access JWT (10 min) + refresh cookie (HttpOnly, SameSite=Strict, Path=/token)
    Note over B,A: later
    B->>A: POST /token/refresh (cookie)
    A->>DB: UPDATE ... SET status='used' WHERE hash=? AND status='active'
    A-->>B: new access + new refresh (same family)
    Note over A,DB: an already-used token arrives later: revoke the whole family
```

---

## 2. Architectural Decision Record (ADR-025)

### Options considered
1. **Server-side sessions only (session id cookie + Redis)**: simple and instantly revocable, but every service must call the session store.
2. **Long-lived JWTs**: stateless, but impossible to revoke, and a leak lasts as long as the token does.
3. **Short access JWT + static refresh token**: common, but a stolen refresh token works silently until it expires.
4. **Short access JWT + rotating refresh tokens with reuse detection (this blueprint)**: stateless verification on the hot path, revocation within one access-token lifetime, and detection of stolen refresh tokens. This is the pattern recommended by the OAuth 2.0 Security Best Current Practice.

### Decision
* **Authorization Code + PKCE (S256) for every client**, confidential ones included. `state` is server-side, single-use and expires in 10 minutes. `nonce` is bound into the ID token.
* **The ID-token algorithm comes from our allowlist, never from the token**: `RS256`, `ES256`, `PS256` or `EdDSA`. This blocks `alg: none` and HS256 key confusion. We also validate `iss`, `aud`, `exp` and `iat` (60 s leeway) and `nonce`. An unknown `kid` triggers exactly one JWKS refetch, for IdP key rotation.
* **Access tokens**: Ed25519 (`EdDSA`), 10 minutes, with `kid` in the header. They're verifiable by any service from `/.well-known/jwks.json`. `check_revoked=True` adds instant logout for sensitive endpoints, at the cost of one lookup.
* **Refresh tokens**: 256-bit random, stored as SHA-256 only, and single-use. Rotation is one conditional `UPDATE`, so concurrent use has exactly one winner (verified with 20 parallel refreshes).
* **Reuse detection**: a token already used more than 5 s ago means someone else has a copy, so the whole family is revoked. A reuse inside the grace window is a benign race (two tabs), so it's rejected without revoking.
* **Lifetimes**: a 14-day sliding window and a 30-day absolute cap per login.
* **Cookie, not localStorage**, for the refresh token: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/token`, so JavaScript can't read it and it's sent only to the token endpoints.

### Framework integrations
Framework libraries such as Auth.js v5 (Next.js), Spring Security and ASP.NET Core implement Part A for you: PKCE, `state` and `nonce`. Check that yours validates `aud`, `iss` and `nonce`, and pins the ID-token algorithms. Part B (rotating, hashed refresh tokens with reuse detection) is usually where they stop, so keep the `SessionService` logic server-side even when a framework handles login. If you use database sessions instead of refresh tokens, the same rules apply: store a hash, rotate on privilege change, and cap the absolute lifetime.

---

## 3. Capacity & Sizing

```text
Refresh rows      = active_users x sessions_per_user x refreshes_per_session_lifetime
                  (each refresh adds a row; prune rows whose family expired)
Refreshes per sec = concurrent_users / ACCESS_TTL           (one per user per 10 minutes)
Revocation delay  = ACCESS_TTL for stateless checks, 0 with check_revoked=True
Signing cost      = one Ed25519 signature per refresh (tens of microseconds)
```

| Concurrent users | Refreshes per second | Rows per day (before pruning) |
| :--- | :--- | :--- |
| 10,000 | ~17 | ~1.4 M |
| 1,000,000 | ~1,700 | ~144 M (prune daily, or partition by day) |

Ed25519 verification is cheap enough that every service can verify every request locally, so no auth round trip sits on the hot path.

---

## 4. Project Structure

```text
blueprints/security-oidc-sessions/
├── main.py              # PKCE, OIDCClient, KeyRing, SessionService, token stores, FakeIdP, FastAPI app
├── schema.sql           # refresh_tokens (hashes only), family and user indexes
├── requirements.txt     # pyjwt[crypto], psycopg, fastapi, uvicorn
├── docker-compose.yml   # Postgres, OIDC provider, API, verification job
├── chaos-test.py        # 11 scenarios: offline, Postgres race, real OIDC flow
└── README.md
```

---

## 5. Production Implementation (`main.py`)

```python
#!/usr/bin/env python3
"""
OIDC login (Authorization Code + PKCE) and app sessions with rotating refresh tokens.

Part A - log users in through an identity provider (Okta, Entra ID, Auth0, Google, Keycloak):
  start_login()   -> state + nonce + PKCE verifier kept server-side for 10 minutes; redirect URL
  finish_login()  -> state is single-use (CSRF), code exchanged with the verifier, ID token verified:
                     signature against the IdP JWKS, alg allowlist, iss, aud, exp, nonce

Part B - our own session tokens:
  access token    Ed25519-signed JWT, 10 minutes, verified statelessly by every service (JWKS endpoint)
  refresh token   opaque random string, stored only as a SHA-256 hash, rotated on every use
  rotation rules  - each refresh token works once; using it returns a new pair in the same family
                  - presenting an already-used token = theft signal: the whole family is revoked
                  - a second refresh within GRACE_SECONDS of the first is a benign race (two tabs):
                    rejected without revoking
                  - families end after ABSOLUTE_LIFETIME no matter how often they are refreshed

Usage:
  python main.py           # offline demo: fake IdP, login, refresh, replay attack, logout
  python main.py serve     # FastAPI app (fastapi, uvicorn, psycopg; OIDC_ISSUER, OIDC_CLIENT_ID, ...)
"""

import base64
import hashlib
import json
import os
import secrets
import threading
import time
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Callable, Protocol

import jwt                                   # PyJWT[crypto]
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ACCESS_TTL = 600
REFRESH_TTL = 14 * 86_400                    # sliding: each rotation extends it
ABSOLUTE_LIFETIME = 30 * 86_400              # hard cap per login
GRACE_SECONDS = 5
LOGIN_STATE_TTL = 600
CLOCK_LEEWAY = 60
ID_TOKEN_ALGS = ["RS256", "ES256", "PS256", "EdDSA"]   # never "none", never HMAC with a public key


class AuthError(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


# ============================================================================
# Part A: OIDC relying party (Authorization Code + PKCE)
# ============================================================================
def pkce_pair() -> tuple[str, str]:
    verifier = b64url(secrets.token_bytes(48))                       # 64 chars, within 43..128
    challenge = b64url(hashlib.sha256(verifier.encode()).digest())
    return verifier, challenge


@dataclass
class LoginState:
    nonce: str
    verifier: str
    redirect_uri: str
    created_at: float


class LoginStateStore:
    """Server-side, single-use. Production: Redis with TTL, or an encrypted short-lived cookie."""

    def __init__(self) -> None:
        self._states: dict[str, LoginState] = {}
        self._lock = threading.Lock()

    def put(self, state: str, value: LoginState) -> None:
        with self._lock:
            self._states[state] = value

    def pop(self, state: str) -> LoginState | None:
        with self._lock:
            return self._states.pop(state, None)


HttpPost = Callable[[str, dict], dict]
HttpGet = Callable[[str], dict]


def http_get_json(url: str) -> dict:
    with urllib.request.urlopen(url, timeout=10) as r:
        return json.loads(r.read())


def http_post_form(url: str, form: dict) -> dict:
    req = urllib.request.Request(url, data=urllib.parse.urlencode(form).encode(), method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


class OIDCClient:
    def __init__(self, issuer: str, client_id: str, client_secret: str | None = None, *,
                 http_get: HttpGet = http_get_json, http_post: HttpPost = http_post_form,
                 clock: Callable[[], float] = time.time) -> None:
        self.issuer, self.client_id, self.client_secret = issuer.rstrip("/"), client_id, client_secret
        self.http_get, self.http_post, self.clock = http_get, http_post, clock
        self.states = LoginStateStore()
        self._config: dict | None = None
        self._jwks: dict | None = None

    @property
    def config(self) -> dict:
        if self._config is None:
            cfg = self.http_get(f"{self.issuer}/.well-known/openid-configuration")
            if cfg.get("issuer", "").rstrip("/") != self.issuer:
                raise AuthError("discovery_mismatch", "discovery document issuer does not match")
            self._config = cfg
        return self._config

    def start_login(self, redirect_uri: str, scope: str = "openid email profile") -> str:
        state, nonce = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
        verifier, challenge = pkce_pair()
        self.states.put(state, LoginState(nonce, verifier, redirect_uri, self.clock()))
        query = urllib.parse.urlencode({
            "response_type": "code", "client_id": self.client_id, "redirect_uri": redirect_uri, "scope": scope,
            "state": state, "nonce": nonce, "code_challenge": challenge, "code_challenge_method": "S256"})
        return f"{self.config['authorization_endpoint']}?{query}"

    def finish_login(self, state: str, code: str) -> dict:
        login = self.states.pop(state)                               # single use: replayed callbacks fail
        if login is None:
            raise AuthError("invalid_state", "unknown or already used state (possible CSRF)")
        if self.clock() - login.created_at > LOGIN_STATE_TTL:
            raise AuthError("invalid_state", "login took too long; start again")
        form = {"grant_type": "authorization_code", "code": code, "redirect_uri": login.redirect_uri,
                "client_id": self.client_id, "code_verifier": login.verifier}
        if self.client_secret:
            form["client_secret"] = self.client_secret
        tokens = self.http_post(self.config["token_endpoint"], form)
        return self.verify_id_token(tokens["id_token"], login.nonce)

    def _signing_key(self, kid: str | None):
        for attempt in range(2):                                     # refetch once on unknown kid (IdP rotated)
            if self._jwks is None or attempt == 1:
                self._jwks = self.http_get(self.config["jwks_uri"])
            for k in self._jwks.get("keys", []):
                if kid is None or k.get("kid") == kid:
                    return jwt.PyJWK(k).key
        raise AuthError("unknown_key", f"no IdP signing key with kid {kid!r}")

    def verify_id_token(self, id_token: str, nonce: str) -> dict:
        try:
            header = jwt.get_unverified_header(id_token)
            if header.get("alg") not in ID_TOKEN_ALGS:
                raise AuthError("bad_alg", f"ID token alg {header.get('alg')!r} not allowed")
            claims = jwt.decode(id_token, self._signing_key(header.get("kid")), algorithms=ID_TOKEN_ALGS,
                                audience=self.client_id, issuer=self.config["issuer"], leeway=CLOCK_LEEWAY,
                                options={"require": ["exp", "iat", "iss", "aud", "sub"]})
        except jwt.PyJWTError as e:
            raise AuthError("invalid_id_token", str(e)) from e
        if claims.get("nonce") != nonce:
            raise AuthError("invalid_nonce", "nonce mismatch (replayed ID token)")
        return claims


# ============================================================================
# Part B: our own tokens
# ============================================================================
class KeyRing:
    """Active key signs; previous keys stay published until every token they signed has expired."""

    def __init__(self) -> None:
        self.keys: list[tuple[str, Ed25519PrivateKey]] = []
        self.rotate()

    def rotate(self) -> str:
        kid = f"k{int(time.time())}-{secrets.token_hex(3)}"
        self.keys.insert(0, (kid, Ed25519PrivateKey.generate()))
        return kid

    def retire_older_than(self, keep: int = 2) -> None:
        self.keys = self.keys[:keep]

    @property
    def active(self) -> tuple[str, Ed25519PrivateKey]:
        return self.keys[0]

    def jwks(self) -> dict:
        out = []
        for kid, priv in self.keys:
            jwk = json.loads(jwt.algorithms.OKPAlgorithm.to_jwk(priv.public_key()))
            out.append({**jwk, "kid": kid, "use": "sig", "alg": "EdDSA"})
        return {"keys": out}


@dataclass
class RefreshRecord:
    token_hash: str
    family_id: str
    user_id: str
    status: str                 # active | used | revoked
    expires_at: float
    family_expires_at: float
    used_at: float | None = None


class TokenStore(Protocol):
    def insert(self, r: RefreshRecord) -> None: ...
    def get(self, token_hash: str) -> RefreshRecord | None: ...
    def mark_used(self, token_hash: str, now: float) -> bool: ...          # atomic: True only for the winner
    def revoke_family(self, family_id: str) -> int: ...
    def family_revoked(self, family_id: str) -> bool: ...


class InMemoryTokenStore:
    def __init__(self) -> None:
        self.rows: dict[str, RefreshRecord] = {}
        self._lock = threading.Lock()

    def insert(self, r):
        with self._lock:
            self.rows[r.token_hash] = r

    def get(self, token_hash):
        r = self.rows.get(token_hash)
        return RefreshRecord(**r.__dict__) if r else None

    def mark_used(self, token_hash, now):
        with self._lock:
            r = self.rows.get(token_hash)
            if r is None or r.status != "active":
                return False
            r.status, r.used_at = "used", now
            return True

    def revoke_family(self, family_id):
        with self._lock:
            hits = [r for r in self.rows.values() if r.family_id == family_id and r.status != "revoked"]
            for r in hits:
                r.status = "revoked"
            return len(hits)

    def family_revoked(self, family_id):
        rows = [r for r in self.rows.values() if r.family_id == family_id]
        return bool(rows) and all(r.status == "revoked" for r in rows)


class PostgresTokenStore:
    """psycopg 3 connection; see schema.sql. mark_used is a single conditional UPDATE (row-level race safe)."""

    def __init__(self, conn) -> None:
        self.conn = conn

    def insert(self, r):
        with self.conn.cursor() as cur:
            cur.execute("INSERT INTO refresh_tokens (token_hash, family_id, user_id, status, expires_at, family_expires_at) "
                        "VALUES (%s, %s, %s, %s, to_timestamp(%s), to_timestamp(%s))",
                        (r.token_hash, r.family_id, r.user_id, r.status, r.expires_at, r.family_expires_at))
        self.conn.commit()

    def get(self, token_hash):
        with self.conn.cursor() as cur:
            cur.execute("SELECT token_hash, family_id::text, user_id, status, extract(epoch FROM expires_at), "
                        "extract(epoch FROM family_expires_at), extract(epoch FROM used_at) "
                        "FROM refresh_tokens WHERE token_hash = %s", (token_hash,))
            row = cur.fetchone()
        self.conn.commit()
        if not row:
            return None
        return RefreshRecord(row[0], row[1], row[2], row[3], float(row[4]), float(row[5]),
                             float(row[6]) if row[6] is not None else None)

    def mark_used(self, token_hash, now):
        with self.conn.cursor() as cur:
            cur.execute("UPDATE refresh_tokens SET status = 'used', used_at = to_timestamp(%s) "
                        "WHERE token_hash = %s AND status = 'active'", (now, token_hash))
            won = cur.rowcount == 1
        self.conn.commit()
        return won

    def revoke_family(self, family_id):
        with self.conn.cursor() as cur:
            cur.execute("UPDATE refresh_tokens SET status = 'revoked' WHERE family_id = %s AND status <> 'revoked'",
                        (family_id,))
            n = cur.rowcount
        self.conn.commit()
        return n

    def family_revoked(self, family_id):
        with self.conn.cursor() as cur:
            cur.execute("SELECT bool_and(status = 'revoked') FROM refresh_tokens WHERE family_id = %s", (family_id,))
            v = cur.fetchone()[0]
        self.conn.commit()
        return bool(v)


@dataclass
class TokenPair:
    access_token: str
    refresh_token: str
    expires_in: int = ACCESS_TTL


class SessionService:
    def __init__(self, store: TokenStore, keys: KeyRing, *, issuer: str = "https://app.example.com",
                 audience: str = "app-api", clock: Callable[[], float] = time.time) -> None:
        self.store, self.keys, self.issuer, self.audience, self.clock = store, keys, issuer, audience, clock

    def _access(self, user_id: str, family_id: str) -> str:
        kid, key = self.keys.active
        now = int(self.clock())
        return jwt.encode({"iss": self.issuer, "aud": self.audience, "sub": user_id, "sid": family_id,
                           "iat": now, "exp": now + ACCESS_TTL, "jti": uuid.uuid4().hex},
                          key, algorithm="EdDSA", headers={"kid": kid})

    def _new_refresh(self, user_id: str, family_id: str, family_expires_at: float) -> str:
        token = "rt_" + secrets.token_urlsafe(32)
        now = self.clock()
        self.store.insert(RefreshRecord(sha256_hex(token), family_id, user_id, "active",
                                        min(now + REFRESH_TTL, family_expires_at), family_expires_at))
        return token

    def login(self, user_id: str) -> TokenPair:
        family_id = str(uuid.uuid4())
        family_expires = self.clock() + ABSOLUTE_LIFETIME
        return TokenPair(self._access(user_id, family_id), self._new_refresh(user_id, family_id, family_expires))

    def refresh(self, refresh_token: str) -> TokenPair:
        now = self.clock()
        rec = self.store.get(sha256_hex(refresh_token))
        if rec is None or rec.status == "revoked":
            raise AuthError("invalid_grant", "unknown or revoked refresh token")
        if rec.status == "used":
            if rec.used_at is not None and now - rec.used_at <= GRACE_SECONDS:
                raise AuthError("refresh_in_progress", "token was just rotated by a parallel request")
            self.store.revoke_family(rec.family_id)                  # replay of a rotated token: assume theft
            raise AuthError("token_reuse", "refresh token reuse detected; session revoked")
        if now >= rec.expires_at or now >= rec.family_expires_at:
            raise AuthError("invalid_grant", "refresh token expired")
        if not self.store.mark_used(rec.token_hash, now):            # lost a race to a parallel request
            raise AuthError("refresh_in_progress", "token was just rotated by a parallel request")
        return TokenPair(self._access(rec.user_id, rec.family_id),
                         self._new_refresh(rec.user_id, rec.family_id, rec.family_expires_at))

    def logout(self, refresh_token: str) -> None:
        rec = self.store.get(sha256_hex(refresh_token))
        if rec:
            self.store.revoke_family(rec.family_id)

    def verify_access(self, token: str, *, check_revoked: bool = False) -> dict:
        """Stateless by default. check_revoked=True adds one store lookup for instant logout."""
        try:
            kid = jwt.get_unverified_header(token).get("kid")
            key = next((k for kid_, k in self.keys.keys if kid_ == kid), None)
            if key is None:
                raise AuthError("invalid_token", "unknown signing key")
            claims = jwt.decode(token, key.public_key(), algorithms=["EdDSA"], audience=self.audience,
                                issuer=self.issuer, leeway=0, options={"require": ["exp", "sub", "sid"]})
        except jwt.PyJWTError as e:
            raise AuthError("invalid_token", str(e)) from e
        if check_revoked and self.store.family_revoked(claims["sid"]):
            raise AuthError("invalid_token", "session revoked")
        return claims


# ============================================================================
# Fake identity provider (tests and the offline demo)
# ============================================================================
class FakeIdP:
    def __init__(self, issuer: str = "https://idp.example.com", client_id: str = "web-app") -> None:
        from cryptography.hazmat.primitives.asymmetric import rsa
        self.issuer, self.client_id = issuer, client_id
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.kid = "idp-key-1"
        self.codes: dict[str, dict] = {}
        self.jwks_fetches = 0

    def http_get(self, url: str) -> dict:
        if url.endswith("/.well-known/openid-configuration"):
            return {"issuer": self.issuer, "authorization_endpoint": f"{self.issuer}/authorize",
                    "token_endpoint": f"{self.issuer}/token", "jwks_uri": f"{self.issuer}/jwks"}
        if url.endswith("/jwks"):
            self.jwks_fetches += 1
            jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key()))
            return {"keys": [{**jwk, "kid": self.kid, "use": "sig", "alg": "RS256"}]}
        raise ValueError(url)

    def authorize(self, auth_url: str, sub: str = "user-123") -> tuple[str, str]:
        """What the IdP does after the user signs in: returns (code, state) to the redirect URI."""
        q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(auth_url).query))
        code = secrets.token_urlsafe(16)
        self.codes[code] = {"challenge": q["code_challenge"], "nonce": q["nonce"], "sub": sub}
        return code, q["state"]

    def id_token(self, sub: str, nonce: str, **overrides) -> str:
        now = int(time.time())
        claims = {"iss": self.issuer, "aud": self.client_id, "sub": sub, "nonce": nonce, "iat": now,
                  "exp": now + 300, "email": f"{sub}@example.com", **overrides}
        return jwt.encode(claims, self.key, algorithm="RS256", headers={"kid": self.kid})

    def http_post(self, url: str, form: dict) -> dict:
        grant = self.codes.pop(form["code"], None)                   # codes are single use
        if grant is None:
            raise AuthError("invalid_grant", "unknown code")
        if b64url(hashlib.sha256(form["code_verifier"].encode()).digest()) != grant["challenge"]:
            raise AuthError("invalid_grant", "PKCE verification failed")
        return {"id_token": self.id_token(grant["sub"], grant["nonce"]), "token_type": "Bearer"}


def demo() -> None:
    idp = FakeIdP()
    oidc = OIDCClient(idp.issuer, idp.client_id, http_get=idp.http_get, http_post=idp.http_post)
    sessions = SessionService(InMemoryTokenStore(), KeyRing())
    code, state = idp.authorize(oidc.start_login("https://app.example.com/callback"))
    claims = oidc.finish_login(state, code)
    pair = sessions.login(claims["sub"])
    second = sessions.refresh(pair.refresh_token)
    out = {"logged_in_as": claims["sub"], "access_valid": sessions.verify_access(second.access_token)["sub"]}
    sessions.clock = lambda: time.time() + 60                          # attacker replays the old token later
    try:
        sessions.refresh(pair.refresh_token)
    except AuthError as e:
        out["replay"] = e.code
    try:
        sessions.refresh(second.refresh_token)
    except AuthError as e:
        out["legit_token_after_replay"] = e.code
    print(json.dumps(out, indent=2))


# ============================================================================
# HTTP app (FastAPI)
# ============================================================================
def build_app():
    import psycopg
    from fastapi import Cookie, FastAPI, Header, HTTPException, Response
    from fastapi.responses import RedirectResponse

    oidc = OIDCClient(os.environ["OIDC_ISSUER"], os.environ["OIDC_CLIENT_ID"], os.getenv("OIDC_CLIENT_SECRET"))
    sessions = SessionService(PostgresTokenStore(psycopg.connect(os.environ["DATABASE_URL"])), KeyRing(),
                              issuer=os.getenv("APP_ISSUER", "http://localhost:8000"))
    redirect_uri = os.getenv("OIDC_REDIRECT_URI", "http://localhost:8000/callback")
    secure = os.getenv("COOKIE_SECURE", "1") == "1"
    app = FastAPI(title="Auth")

    def set_refresh_cookie(resp: Response, token: str) -> None:
        # HttpOnly: unreadable by JavaScript. Path-scoped: only sent to the token endpoints.
        resp.set_cookie("refresh_token", token, httponly=True, secure=secure, samesite="strict",
                        path="/token", max_age=REFRESH_TTL)

    def fail(e: AuthError) -> HTTPException:
        return HTTPException(401, {"error": e.code})

    @app.get("/login")
    def login():
        return RedirectResponse(oidc.start_login(redirect_uri))

    @app.get("/callback")
    def callback(code: str, state: str, response: Response):
        try:
            claims = oidc.finish_login(state, code)
        except AuthError as e:
            raise fail(e)
        pair = sessions.login(claims["sub"])
        set_refresh_cookie(response, pair.refresh_token)
        return {"access_token": pair.access_token, "expires_in": pair.expires_in, "sub": claims["sub"]}

    @app.post("/token/refresh")
    def refresh(response: Response, refresh_token: str | None = Cookie(default=None)):
        if not refresh_token:
            raise HTTPException(401, {"error": "invalid_grant"})
        try:
            pair = sessions.refresh(refresh_token)
        except AuthError as e:
            raise fail(e)
        set_refresh_cookie(response, pair.refresh_token)
        return {"access_token": pair.access_token, "expires_in": pair.expires_in}

    @app.post("/token/logout", status_code=204)
    def logout(response: Response, refresh_token: str | None = Cookie(default=None)):
        if refresh_token:
            sessions.logout(refresh_token)
        response.delete_cookie("refresh_token", path="/token")

    @app.get("/.well-known/jwks.json")
    def jwks():
        return sessions.keys.jwks()

    @app.get("/me")
    def me(authorization: str = Header(default="")):
        token = authorization.removeprefix("Bearer ").strip()
        try:
            return sessions.verify_access(token)
        except AuthError as e:
            raise fail(e)

    @app.get("/healthz")
    def healthz():
        return {"ok": True}

    return app


def main() -> None:
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == "serve":
        import uvicorn
        uvicorn.run(build_app(), host="0.0.0.0", port=int(os.getenv("PORT", "8000")))
    else:
        demo()


if __name__ == "__main__":
    main()
```

```text title="requirements.txt"
pyjwt[crypto]>=2.9,<3
psycopg[binary]>=3.2,<4
fastapi>=0.115,<1
uvicorn>=0.32,<1
```

---

## 6. Database Schema (`schema.sql`)

```sql
-- Refresh tokens: only SHA-256 hashes are stored. A leaked table dump can't be replayed.
CREATE TABLE refresh_tokens (
    token_hash         TEXT        PRIMARY KEY,                    -- sha256(token)
    family_id          UUID        NOT NULL,                       -- one login = one family
    user_id            TEXT        NOT NULL,
    status             TEXT        NOT NULL CHECK (status IN ('active', 'used', 'revoked')),
    expires_at         TIMESTAMPTZ NOT NULL,                       -- sliding window (14 days)
    family_expires_at  TIMESTAMPTZ NOT NULL,                       -- absolute cap (30 days)
    used_at            TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_refresh_family ON refresh_tokens (family_id);
CREATE INDEX idx_refresh_user ON refresh_tokens (user_id) WHERE status = 'active';

-- "Sign out everywhere" for a user (password change, account compromise):
-- UPDATE refresh_tokens SET status = 'revoked' WHERE user_id = $1 AND status <> 'revoked';

-- Housekeeping: rows are useless after the family expires. Run daily:
-- DELETE FROM refresh_tokens WHERE family_expires_at < now() - interval '1 day';

-- Active sessions per user (for a "your devices" page):
-- SELECT family_id, min(created_at) AS signed_in_at, max(created_at) AS last_refresh
-- FROM refresh_tokens WHERE user_id = $1 AND status <> 'revoked' GROUP BY family_id;
```

---

## 7. Docker Compose Stack

The local provider is [mock-oauth2-server](https://github.com/navikt/mock-oauth2-server), configured to sign users in without a form. To click through the flow in a browser, add `127.0.0.1 mock-idp` to your hosts file: the issuer URL must resolve the same for the browser and the API.

```yaml
services:
  auth-postgres:
    image: postgres:16-alpine
    container_name: auth-postgres
    environment:
      POSTGRES_USER: auth
      POSTGRES_PASSWORD: auth
      POSTGRES_DB: auth
    volumes:
      - ./schema.sql:/docker-entrypoint-initdb.d/01_schema.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U auth -d auth"]
      interval: 5s
      timeout: 3s
      retries: 10

  # Local OIDC provider (signs users in without a password form). Replace with Okta, Entra ID,
  # Auth0, Google or Keycloak by changing OIDC_ISSUER and the client credentials.
  mock-idp:
    image: ghcr.io/navikt/mock-oauth2-server:2.1.10
    container_name: mock-idp
    ports:
      - "8080:8080"
    environment:
      JSON_CONFIG: '{"interactiveLogin": false}'   # sign in without a form (automated tests)

  auth-api:
    image: python:3.12-slim
    container_name: auth-api
    working_dir: /app
    ports:
      - "8000:8000"
    environment:
      DATABASE_URL: postgresql://auth:auth@auth-postgres:5432/auth
      OIDC_ISSUER: http://mock-idp:8080/default
      OIDC_CLIENT_ID: web-app
      OIDC_CLIENT_SECRET: dev-only-secret
      OIDC_REDIRECT_URI: http://localhost:8000/callback
      COOKIE_SECURE: "0"                  # local http only; must be 1 behind TLS
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q -r requirements.txt && exec python main.py serve"
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:8000/healthz')"]
      interval: 5s
      timeout: 3s
      retries: 30
    depends_on:
      auth-postgres:
        condition: service_healthy
      mock-idp:
        condition: service_started

  # Verification: docker compose --profile verify up auth-verify
  auth-verify:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["verify"]
    environment:
      DATABASE_URL: postgresql://auth:auth@auth-postgres:5432/auth
      OIDC_ISSUER: http://mock-idp:8080/default
      OIDC_CLIENT_ID: web-app
      PYTHONUNBUFFERED: "1"
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q -r requirements.txt && python chaos-test.py"
    depends_on:
      auth-postgres:
        condition: service_healthy
      mock-idp:
        condition: service_started
```

---

## 8. Verification Suite (`chaos-test.py`)

```python
#!/usr/bin/env python3
"""
Chaos & verification suite for OIDC login and rotating refresh tokens.

Offline (PyJWT + cryptography, fake IdP):
   1. PKCE: S256 challenge, verifier length; the IdP rejects a wrong verifier
   2. Login state is single-use and expires (CSRF / replayed callbacks)
   3. ID token validation: wrong nonce, audience, issuer, expiry, tampering, alg=none and the
      HS256 key-confusion attack are rejected; unknown kid triggers one JWKS refetch
   4. Access tokens: valid, expired, wrong audience, tampered, revoked session (opt-in check)
   5. Rotation: each refresh token works once; replaying an old one revokes the whole family
   6. A parallel refresh inside the grace window is rejected without revoking
   7. Absolute session lifetime; logout revokes the family
   8. Signing-key rotation keeps existing tokens valid; retired keys stop verifying
   9. Only hashes of refresh tokens are stored

With DATABASE_URL: 10. rotation, reuse detection and a 20-way refresh race on Postgres.
With OIDC_ISSUER (mock-oauth2-server): 11. full Authorization Code + PKCE flow against a real IdP.
"""

import base64
import hashlib
import json
import os
import threading
import time
import urllib.parse
import urllib.request

import jwt

import main
from main import (AuthError, FakeIdP, InMemoryTokenStore, KeyRing, OIDCClient, SessionService, pkce_pair,
                  sha256_hex)

PASSED: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    if not ok:
        raise AssertionError(f"FAILED: {name} {detail}")
    PASSED.append(name)
    print(f"  ✔ {name}{(' - ' + detail) if detail else ''}")


def error_code(fn) -> str:
    try:
        fn()
        return "ok"
    except AuthError as e:
        return e.code


def client_for(idp: FakeIdP, clock=time.time) -> OIDCClient:
    return OIDCClient(idp.issuer, idp.client_id, http_get=idp.http_get, http_post=idp.http_post, clock=clock)


def test_pkce_and_state():
    print("\n▶ 1. PKCE")
    verifier, challenge = pkce_pair()
    expected = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    check("S256 challenge derived from a 43-128 char verifier", 43 <= len(verifier) <= 128 and challenge == expected)
    idp = FakeIdP()
    oidc = client_for(idp)
    code, state = idp.authorize(oidc.start_login("https://app/cb"))
    stolen = oidc.states._states[state]
    oidc.states._states[state] = main.LoginState(stolen.nonce, pkce_pair()[0], stolen.redirect_uri, stolen.created_at)
    check("IdP rejects a code redeemed with the wrong verifier (intercepted code is useless)",
          error_code(lambda: oidc.finish_login(state, code)) == "invalid_grant")

    print("\n▶ 2. Login state")
    oidc = client_for(idp)
    code, state = idp.authorize(oidc.start_login("https://app/cb"))
    check("first callback succeeds", oidc.finish_login(state, code)["sub"] == "user-123")
    check("replayed callback rejected (state is single use)", error_code(lambda: oidc.finish_login(state, code)) == "invalid_state")
    check("forged state rejected", error_code(lambda: oidc.finish_login("attacker-state", "x")) == "invalid_state")
    clock = [time.time()]
    oidc = client_for(idp, clock=lambda: clock[0])
    code, state = idp.authorize(oidc.start_login("https://app/cb"))
    clock[0] += main.LOGIN_STATE_TTL + 1
    check("login older than 10 minutes rejected", error_code(lambda: oidc.finish_login(state, code)) == "invalid_state")


def test_id_token():
    print("\n▶ 3. ID token validation")
    idp = FakeIdP()
    oidc = client_for(idp)
    good = idp.id_token("u1", "n1")
    check("valid ID token accepted", oidc.verify_id_token(good, "n1")["sub"] == "u1")
    now = int(time.time())
    cases = {
        "wrong nonce (replayed token)": (good, "n2"),
        "wrong audience (token for another app)": (idp.id_token("u1", "n1", aud="other-app"), "n1"),
        "wrong issuer": (idp.id_token("u1", "n1", iss="https://evil.example.com"), "n1"),
        "expired": (idp.id_token("u1", "n1", exp=now - 3600, iat=now - 7200), "n1"),
        "tampered payload": (good[: good.index(".") + 1] + base64.urlsafe_b64encode(
            json.dumps({"sub": "admin", "aud": idp.client_id, "iss": idp.issuer, "nonce": "n1", "exp": now + 300,
                        "iat": now}).encode()).rstrip(b"=").decode() + good[good.rindex("."):], "n1"),
        "alg=none": (jwt.encode({"sub": "admin", "aud": idp.client_id, "iss": idp.issuer, "nonce": "n1",
                                 "exp": now + 300, "iat": now}, None, algorithm="none"), "n1"),
    }
    # Key confusion: sign HS256 using the IdP's PUBLIC key as the HMAC secret
    pub_pem = idp.key.public_key().public_bytes(__import__("cryptography").hazmat.primitives.serialization.Encoding.PEM,
                                                __import__("cryptography").hazmat.primitives.serialization.PublicFormat.SubjectPublicKeyInfo)
    header = base64.urlsafe_b64encode(json.dumps({"alg": "HS256", "kid": idp.kid}).encode()).rstrip(b"=").decode()
    body = base64.urlsafe_b64encode(json.dumps({"sub": "admin", "aud": idp.client_id, "iss": idp.issuer, "nonce": "n1",
                                                "exp": now + 300, "iat": now}).encode()).rstrip(b"=").decode()
    sig = base64.urlsafe_b64encode(__import__("hmac").new(pub_pem, f"{header}.{body}".encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
    cases["HS256 key-confusion attack"] = (f"{header}.{body}.{sig}", "n1")
    for name, (token, nonce) in cases.items():
        check(f"rejects {name}", error_code(lambda: oidc.verify_id_token(token, nonce)) != "ok")
    fetches = idp.jwks_fetches
    rotated = jwt.encode({"sub": "u1", "aud": idp.client_id, "iss": idp.issuer, "nonce": "n1", "exp": now + 300,
                          "iat": now}, idp.key, algorithm="RS256", headers={"kid": "brand-new-kid"})
    check("unknown kid: refetches JWKS once, then rejects",
          error_code(lambda: oidc.verify_id_token(rotated, "n1")) == "unknown_key" and idp.jwks_fetches == fetches + 1)


def test_access_tokens():
    print("\n▶ 4. Access tokens")
    s = SessionService(InMemoryTokenStore(), KeyRing())
    pair = s.login("u1")
    check("valid access token", s.verify_access(pair.access_token)["sub"] == "u1")
    other = SessionService(InMemoryTokenStore(), s.keys, audience="billing-api")
    check("token for another audience rejected", error_code(lambda: other.verify_access(pair.access_token)) == "invalid_token")
    head, payload, sig = pair.access_token.split(".")
    forged = json.loads(base64.urlsafe_b64decode(payload + "=="))
    forged["sub"] = "admin"
    forged_payload = base64.urlsafe_b64encode(json.dumps(forged).encode()).rstrip(b"=").decode()
    check("tampered token rejected", error_code(lambda: s.verify_access(f"{head}.{forged_payload}.{sig}")) == "invalid_token")
    expired = jwt.encode({"iss": s.issuer, "aud": s.audience, "sub": "u1", "sid": "x", "iat": 0, "exp": 1},
                         s.keys.active[1], algorithm="EdDSA", headers={"kid": s.keys.active[0]})
    check("expired token rejected", error_code(lambda: s.verify_access(expired)) == "invalid_token")
    s2 = SessionService(InMemoryTokenStore(), KeyRing())
    p2 = s2.login("u2")
    s2.logout(p2.refresh_token)
    check("revoked session: valid until expiry by default, rejected with check_revoked=True",
          s2.verify_access(p2.access_token)["sub"] == "u2"
          and error_code(lambda: s2.verify_access(p2.access_token, check_revoked=True)) == "invalid_token")


def test_rotation(store_factory, label: str):
    print(f"\n▶ 5. Rotation and reuse detection ({label})")
    clock = [time.time()]
    s = SessionService(store_factory(), KeyRing(), clock=lambda: clock[0])
    first = s.login("u1")
    second = s.refresh(first.refresh_token)
    check("refresh returns a new pair", second.refresh_token != first.refresh_token and s.verify_access(second.access_token))
    clock[0] += 60                                           # attacker replays the stolen first token later
    check("replaying a rotated token is detected", error_code(lambda: s.refresh(first.refresh_token)) == "token_reuse")
    check("...and kills the legitimate newer token too", error_code(lambda: s.refresh(second.refresh_token)) == "invalid_grant")
    return s


def test_grace_and_lifetime():
    print("\n▶ 6. Parallel refresh (two browser tabs)")
    clock = [time.time()]
    s = SessionService(InMemoryTokenStore(), KeyRing(), clock=lambda: clock[0])
    p = s.login("u1")
    nxt = s.refresh(p.refresh_token)
    check("second use within the grace window: rejected as in-progress, not theft",
          error_code(lambda: s.refresh(p.refresh_token)) == "refresh_in_progress")
    check("family survives the race", s.refresh(nxt.refresh_token).refresh_token)

    print("\n▶ 7. Lifetimes and logout")
    clock[0] = time.time()
    s = SessionService(InMemoryTokenStore(), KeyRing(), clock=lambda: clock[0])
    p = s.login("u1")
    for _ in range(4):                                       # active user refreshes every 9 days...
        clock[0] += 9 * 86_400
        try:
            p = s.refresh(p.refresh_token)
        except AuthError as e:
            last = e.code
            break
    check("...but the session still ends at the 30-day absolute lifetime", last == "invalid_grant")
    p = s.login("u2")
    s.logout(p.refresh_token)
    check("logout revokes the refresh token", error_code(lambda: s.refresh(p.refresh_token)) == "invalid_grant")


def test_key_rotation_and_hashing():
    print("\n▶ 8. Signing-key rotation")
    store, keys = InMemoryTokenStore(), KeyRing()
    s = SessionService(store, keys)
    old = s.login("u1").access_token
    keys.rotate()
    new = s.login("u1").access_token
    check("tokens from the previous key still verify; new tokens use the new kid",
          s.verify_access(old)["sub"] == s.verify_access(new)["sub"] == "u1"
          and jwt.get_unverified_header(old)["kid"] != jwt.get_unverified_header(new)["kid"])
    check("JWKS publishes both keys", len(keys.jwks()["keys"]) == 2)
    keys.rotate()
    keys.retire_older_than(keep=2)
    check("after the oldest key is retired, its tokens stop verifying", error_code(lambda: s.verify_access(old)) == "invalid_token")

    print("\n▶ 9. Storage")
    p = s.login("u3")
    check("only SHA-256 hashes of refresh tokens are stored",
          p.refresh_token not in json.dumps([r.__dict__ for r in store.rows.values()])
          and sha256_hex(p.refresh_token) in store.rows)


def test_postgres(dsn: str):
    import psycopg
    from main import PostgresTokenStore
    s = test_rotation(lambda: PostgresTokenStore(psycopg.connect(dsn)), "PostgreSQL")
    print("\n▶ 10. 20 parallel refreshes of one token on PostgreSQL")
    p = s.login("racer")
    results = []

    def attempt():
        svc = SessionService(PostgresTokenStore(psycopg.connect(dsn)), s.keys)
        try:
            svc.refresh(p.refresh_token)
            results.append("ok")
        except AuthError as e:
            results.append(e.code)

    threads = [threading.Thread(target=attempt) for _ in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    check("exactly one refresh wins; the rest are in-progress, none treated as theft",
          results.count("ok") == 1 and set(results) <= {"ok", "refresh_in_progress"},
          f"{results.count('ok')} ok, {results.count('refresh_in_progress')} in-progress")


def test_real_idp(issuer: str, client_id: str):
    print("\n▶ 11. Authorization Code + PKCE against a real OIDC provider")
    oidc = OIDCClient(issuer, client_id, "secret")
    auth_url = oidc.start_login("http://localhost:8000/callback")

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None

    opener = urllib.request.build_opener(NoRedirect)
    try:
        opener.open(auth_url)                    # mock-oauth2-server signs in non-interactively and redirects
        location = ""
    except urllib.error.HTTPError as e:
        location = e.headers.get("Location", "")
    q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(location).query))
    claims = oidc.finish_login(q["state"], q["code"])
    check("code exchanged with PKCE, ID token verified against the provider's JWKS",
          bool(claims.get("sub")) and claims["iss"].rstrip("/") == issuer.rstrip("/"), f"sub={claims.get('sub')}")
    check("replaying the callback fails", error_code(lambda: oidc.finish_login(q["state"], q["code"])) == "invalid_state")


if __name__ == "__main__":
    print("🧪 OIDC + refresh-token rotation verification suite")
    test_pkce_and_state()
    test_id_token()
    test_access_tokens()
    test_rotation(InMemoryTokenStore, "in-memory")
    test_grace_and_lifetime()
    test_key_rotation_and_hashing()
    if os.getenv("DATABASE_URL"):
        test_postgres(os.environ["DATABASE_URL"])
    if os.getenv("OIDC_ISSUER"):
        test_real_idp(os.environ["OIDC_ISSUER"], os.getenv("OIDC_CLIENT_ID", "web-app"))
    print(f"\n✅ All {len(PASSED)} checks passed.")
```

Verified against PostgreSQL 16 and mock-oauth2-server 2.1.10 (`docker compose --profile verify up auth-verify`):

```text
  ✔ IdP rejects a code redeemed with the wrong verifier (intercepted code is useless)
  ✔ replayed callback rejected (state is single use)
  ✔ rejects alg=none
  ✔ rejects HS256 key-confusion attack
  ✔ unknown kid: refetches JWKS once, then rejects
  ✔ revoked session: valid until expiry by default, rejected with check_revoked=True
  ✔ replaying a rotated token is detected                           (in-memory and PostgreSQL)
  ✔ ...and kills the legitimate newer token too                     (in-memory and PostgreSQL)
  ✔ second use within the grace window: rejected as in-progress, not theft
  ✔ ...but the session still ends at the 30-day absolute lifetime
  ✔ after the oldest key is retired, its tokens stop verifying
  ✔ only SHA-256 hashes of refresh tokens are stored
  ✔ exactly one refresh wins; the rest are in-progress, none treated as theft - 1 ok, 19 in-progress
  ✔ code exchanged with PKCE, ID token verified against the provider's JWKS
✅ All 37 checks passed.
```

Browser flow over HTTP against the running stack:

```text
1 /login -> http://mock-idp:8080/default/authorize
2 IdP signs in -> http://localhost:8000/callback
3 callback: 200 access token issued; cookie flags: HttpOnly;Path=/token;SameSite=strict
4 /me: 200
5 refresh: 200 new cookie set: True
6 replay old cookie: 401 {'detail': {'error': 'token_reuse'}}
7 newer cookie after theft signal: 401 {'detail': {'error': 'invalid_grant'}}
```

---

## 9. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. `invalid_state` for real users** | Login fails after the IdP redirect | State lost (multiple app instances with in-memory state), or the login took over 10 minutes | Store login state in Redis or an encrypted cookie shared by all instances. |
| **2. `unknown_key` after IdP maintenance** | All logins fail | IdP rotated keys and the JWKS endpoint is unreachable | Check egress to the IdP. The client refetches JWKS automatically on an unknown `kid`. |
| **3. Users logged out at random** | `token_reuse` in logs, no attack | Refresh token persisted twice (mobile retry after a timeout, a buggy client) | Check the grace window covers your client's retry behaviour. Make clients refresh from one place, not per tab. |
| **4. `token_reuse` spike** | Many families revoked | Stolen cookies, or an infostealer campaign | Treat as an incident. Correlate user agents and IPs. Force re-login for affected users. |
| **5. Logout doesn't take effect** | Old access token still works | Stateless access tokens live up to 10 minutes | Expected. Use `check_revoked=True` on sensitive endpoints, or shorten `ACCESS_TTL`. |
| **6. Clock skew** | `iat`/`exp` errors on valid tokens | Server clocks drift | Run NTP. Leeway is 60 s for ID tokens and 0 for our own access tokens. |
| **7. Signing key compromise** | Forged access tokens possible | Private key leaked | `rotate()`, then immediately `retire_older_than(keep=1)`. Every token signed by the old key fails, and users refresh. |

---

## 10. Alert Rules

```yaml
groups:
  - name: auth_alerts
    rules:
      - alert: RefreshTokenReuseDetected
        expr: increase(auth_refresh_failures_total{reason="token_reuse"}[10m]) > 5
        for: 0m
        labels:
          severity: critical
        annotations:
          summary: "More than 5 refresh-token reuse events in 10 minutes"
          description: "Possible token theft. Review affected user_ids, IPs and user agents. Families are already revoked."

      - alert: LoginFailuresElevated
        expr: sum(rate(auth_login_failures_total[5m])) / sum(rate(auth_login_attempts_total[5m])) > 0.2
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "Over 20% of OIDC logins failing"
          description: "Check the reason label: invalid_state (state storage), unknown_key (IdP JWKS), invalid_id_token (clock or config)."
```

Emit `auth_refresh_failures_total{reason}` and `auth_login_failures_total{reason}` from the `AuthError.code` values.

---

## 11. Scaffold & Run

```bash
npx software-blueprints add security-oidc-sessions
cd blueprints/security-oidc-sessions
pip install -r requirements.txt

python main.py           # offline demo: fake IdP, login, refresh, replay attack
python chaos-test.py     # 31 offline checks

docker compose --profile verify up --exit-code-from auth-verify auth-verify
docker compose up -d --wait auth-api
```

---

## 12. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **Authorization Code + PKCE (S256)**, with single-use expiring `state` and `nonce`.
- [x] **Strict ID-token validation**: allowlisted algorithms, `iss`, `aud`, `exp`, `nonce`, and JWKS refresh on rotation.
- [x] **10-minute Ed25519 access tokens**, verifiable by any service through JWKS.
- [x] **Rotating, hashed refresh tokens** with reuse detection and a grace window.
- [x] **Sliding and absolute session lifetimes**, logout, and signing-key rotation.
- [x] **Refresh token in an `HttpOnly`, `SameSite=Strict`, path-scoped cookie.**
- [ ] **Shared login-state storage** (Redis) when running more than one instance.
- [ ] **Persist signing keys** in a KMS or secret manager. `KeyRing` generates them in memory, which logs everyone out on restart.
