"""
Minimal FastAPI service showing what the reference server's HTTP adapters expect from an EXISTING project backend,
including the 2.1 identity DELEGATION CONTRACT. Change the bodies of `answer()`, `search()` and `readable_by()`.

    pip install fastapi uvicorn "pyjwt[crypto]"
    CHATBOT_ASSERTION_PUBLIC_KEY_FILE=chatbot-assertion.public.pem uvicorn main:app --host 127.0.0.1 --port 8000

projects.json entry for a VERIFIED project (the chatbot signs a short-lived assertion for this upstream):
    "rag": {"kind": "http", "url": "http://127.0.0.1:8000/assistant/search", "resultsPath": "results",
            "accessCheckUrl": "http://127.0.0.1:8000/assistant/access",
            "identity": {"mode": "signed-assertion", "audience": "my-project-search", "alg": "ES256",
                         "signingKey": "file:/run/secrets/chatbot-assertion.pem"}},
    "provider": {"kind": "http", "url": "http://127.0.0.1:8000/assistant/answer", "format": "json",
                 "replyPath": "answer", "actionsPath": "actions",
                 "identity": {"mode": "signed-assertion", "audience": "my-project-backend", ... }}

Delegation contract (what THIS service must do):
  1. Require `Authorization: Bearer <assertion>` on every call. It is NOT the user's browser token (that is never
     forwarded); it is a JWT signed by the chatbot server for this upstream only (aud), valid about 60 seconds.
  2. Verify signature (the chatbot's PUBLIC key), algorithm allowlist, iss, aud, exp. Reject otherwise with 401.
  3. Use the claims (sub, tenant, project, roles, groups) to apply YOUR OWN permissions BEFORE ranking / top-k.
     Never infer access from the query text. Never fall back to "everything in the project".
  4. Do not log the assertion. Log the claims if you need an audit trail.
Claims: iss, aud, sub, tenant, project, roles[], groups[], method (jwt|delegated|service), purpose
(search|access-check|chat), iat, exp, jti.
"""
import os

import jwt  # PyJWT
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel

ISSUER = os.environ.get("CHATBOT_ASSERTION_ISSUER", "triple-h-chatbot")
SEARCH_AUDIENCE = os.environ.get("CHATBOT_SEARCH_AUDIENCE", "my-project-search")
BACKEND_AUDIENCE = os.environ.get("CHATBOT_BACKEND_AUDIENCE", "my-project-backend")
with open(os.environ["CHATBOT_ASSERTION_PUBLIC_KEY_FILE"], encoding="utf-8") as f:
    PUBLIC_KEY = f.read()

app = FastAPI()


def verified(audience: str):
    def dependency(authorization: str = Header(default="")) -> dict:
        if not authorization.startswith("Bearer "):
            raise HTTPException(401, "missing assertion")
        try:
            return jwt.decode(
                authorization[7:],
                PUBLIC_KEY,
                algorithms=["ES256"],  # allowlist: never accept "none" or HS*
                audience=audience,
                issuer=ISSUER,
                options={"require": ["exp", "iat", "sub", "aud", "iss", "jti"]},
                leeway=5,
            )
        except jwt.PyJWTError as e:
            raise HTTPException(401, f"invalid assertion: {type(e).__name__}") from None

    return dependency


# --- your data and YOUR permission model (example: in-memory, fictional) ------------------------------------------
DOCS = [
    {"id": "doc-1", "title": "Example shared document", "text": "Example text everyone in tenant acme may read.", "tenant": "acme", "users": "*", "groups": []},
    {"id": "doc-2", "title": "Alice's private note", "text": "Example private text.", "tenant": "acme", "users": ["alice"], "groups": []},
]


def readable_by(doc: dict, claims: dict) -> bool:
    if doc["tenant"] != claims.get("tenant"):
        return False
    return doc["users"] == "*" or claims["sub"] in doc["users"] or any(g in claims.get("groups", []) for g in doc["groups"])


class SearchRequest(BaseModel):
    query: str
    top_k: int = 4


@app.post("/assistant/search")
def search(req: SearchRequest, claims: dict = Depends(verified(SEARCH_AUDIENCE))):
    allowed = [d for d in DOCS if readable_by(d, claims)]  # permissions FIRST
    words = [w for w in req.query.lower().split() if len(w) > 2]
    ranked = sorted(allowed, key=lambda d: -sum(w in (d["title"] + " " + d["text"]).lower() for w in words))
    return {"results": [{"id": d["id"], "title": d["title"], "snippet": d["text"], "score": 1.0} for d in ranked[: max(1, min(req.top_k, 10))]]}


class AccessRequest(BaseModel):
    source_ids: list[str]


@app.post("/assistant/access")
def access(req: AccessRequest, claims: dict = Depends(verified(SEARCH_AUDIENCE))):
    # Lets the chatbot keep earlier answers in a conversation only while their sources are still readable.
    return {"accessible": [d["id"] for d in DOCS if d["id"] in req.source_ids and readable_by(d, claims)]}


class Turn(BaseModel):
    role: str
    content: str


class AnswerRequest(BaseModel):
    # the generic adapter body sent by @triple-h/chatbot-server
    projectId: str
    conversationId: str
    userId: str
    message: str
    language: str = "en"
    history: list[Turn] = []
    citations: list[dict] = []
    context: dict | None = None


@app.post("/assistant/answer")
def answer(req: AnswerRequest, claims: dict = Depends(verified(BACKEND_AUDIENCE))):
    # Trust claims["sub"], not req.userId. Call your own model / RAG / business logic here, as that user.
    reply = f"(example backend) {claims['sub']} asked: {req.message}"
    # actions are optional and are sanitized by the chatbot server: navigate (internal path or http/https URL),
    # ui_command (a name your page registered), suggest_replies. Anything else is dropped.
    return {"answer": reply, "actions": [{"type": "suggest_replies", "replies": ["Tell me more"]}]}
