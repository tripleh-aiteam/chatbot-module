"""
Minimal FastAPI service showing what the reference server's HTTP adapters expect from an EXISTING project backend.
Nothing here needs to change in your project except the body of `answer()` and `search()`.

    pip install fastapi uvicorn
    uvicorn main:app --host 127.0.0.1 --port 8000

projects.json entry (format "json"):
    "provider": {"kind": "http", "url": "http://127.0.0.1:8000/assistant/answer", "format": "json",
                 "replyPath": "answer", "actionsPath": "actions"}
and, for the project's own search ("rag": {"kind": "http"}):
    "rag": {"kind": "http", "url": "http://127.0.0.1:8000/assistant/search", "resultsPath": "results"}
"""
from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI()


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
def answer(req: AnswerRequest):
    # call your own model / RAG / business logic here
    reply = f"(example backend) You asked: {req.message}"
    # actions are optional and are sanitized by the chatbot server: navigate (internal path or http/https URL),
    # ui_command (a name your page registered), suggest_replies. Anything else is dropped.
    return {"answer": reply, "actions": [{"type": "suggest_replies", "replies": ["Tell me more"]}]}


class SearchRequest(BaseModel):
    query: str
    top_k: int = 4


@app.post("/assistant/search")
def search(req: SearchRequest):
    return {"results": [{"id": "doc-1", "title": "Example document", "snippet": "Example text.", "score": 0.5}]}
