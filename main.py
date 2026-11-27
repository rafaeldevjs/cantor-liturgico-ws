
import asyncio
import json
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from starlette.websockets import WebSocketState


# ============================================================
# CONFIGURAÇÕES
# ============================================================

BASE_DIR = Path(__file__).resolve().parent

DATA_DIR = Path(
    os.getenv("DATA_DIR", str(BASE_DIR / "data" / "rooms"))
).resolve()

DATA_DIR.mkdir(parents=True, exist_ok=True)

MAX_PDF_MB = int(os.getenv("MAX_PDF_MB", "50"))
MAX_PDF_BYTES = MAX_PDF_MB * 1024 * 1024

PORT = int(os.getenv("PORT", "8000"))

app = FastAPI(
    title="Cantor Litúrgico",
    version="1.0.0"
)

# Durante a configuração inicial, permite a comunicação
# entre a hospedagem estática e o backend.
# Depois configuraremos os domínios permitidos.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


# ============================================================
# ESTADO E CONEXÕES
# ============================================================

room_states: dict[str, dict] = {}
clients: dict[WebSocket, dict] = {}

state_locks: dict[str, asyncio.Lock] = {}


def clean_room(value: str | None) -> str:
    value = str(value or "missa-principal").lower()
    value = re.sub(r"[^a-z0-9_-]", "", value)
    return value[:64] or "missa-principal"


def room_dir(room: str) -> Path:
    return DATA_DIR / clean_room(room)


def state_file(room: str) -> Path:
    return room_dir(room) / "state.json"


def pdf_file(room: str) -> Path:
    return room_dir(room) / "repertorio.pdf"


def get_lock(room: str) -> asyncio.Lock:
    room = clean_room(room)

    if room not in state_locks:
        state_locks[room] = asyncio.Lock()

    return state_locks[room]


def default_state() -> dict:
    return {
        "currentPage": 1,
        "moments": [],
        "pdf": None
    }


def read_state(room: str) -> dict:
    room = clean_room(room)

    if room in room_states:
        return room_states[room]

    path = state_file(room)

    try:
        state = json.loads(path.read_text(encoding="utf-8"))

        if not isinstance(state, dict):
            raise ValueError("Estado inválido")

    except (FileNotFoundError, json.JSONDecodeError, ValueError):
        state = default_state()

    if not isinstance(state.get("currentPage"), int):
        state["currentPage"] = 1

    if state["currentPage"] < 1:
        state["currentPage"] = 1

    if not isinstance(state.get("moments"), list):
        state["moments"] = []

    if "pdf" not in state:
        state["pdf"] = None

    room_states[room] = state

    return state


def save_state(room: str) -> None:
    room = clean_room(room)

    directory = room_dir(room)
    directory.mkdir(parents=True, exist_ok=True)

    path = state_file(room)
    temporary = path.with_suffix(".tmp")

    temporary.write_text(
        json.dumps(read_state(room), ensure_ascii=False, indent=2),
        encoding="utf-8"
    )

    temporary.replace(path)


# ============================================================
# WEBSOCKET
# ============================================================

def room_clients(room: str) -> list[WebSocket]:
    room = clean_room(room)

    return [
        ws
        for ws, client in list(clients.items())
        if client["roomId"] == room
        and ws.client_state == WebSocketState.CONNECTED
    ]


async def send_message(ws: WebSocket, message: dict) -> None:
    if ws.client_state == WebSocketState.CONNECTED:
        await ws.send_json(message)


async def broadcast(room: str, message: dict) -> None:
    room = clean_room(room)

    for ws in room_clients(room):
        try:
            await send_message(ws, message)
        except Exception:
            clients.pop(ws, None)


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()

    current_client = None

    try:
        while True:
            msg = await ws.receive_json()

            if not isinstance(msg, dict):
                continue

            room = clean_room(msg.get("roomId"))
            message_type = msg.get("type")

            # ------------------------------------------------
            # ENTRADA NA SALA
            # ------------------------------------------------

            if message_type == "join":

                current_client = {
                    "roomId": room,
                    "clientId": str(
                        msg.get("clientId") or uuid.uuid4()
                    )[:80],
                    "name": str(
                        msg.get("name") or "Músico"
                    ).replace("<", "").replace(">", "")[:80]
                }

                clients[ws] = current_client

                state = read_state(room)

                await send_message(
                    ws,
                    {
                        "type": "joined",
                        "roomId": room,
                        "online": len(room_clients(room)),
                        "room": state
                    }
                )

                await broadcast(
                    room,
                    {
                        "type": "presence",
                        "online": len(room_clients(room))
                    }
                )

                continue

            # Não aceita mensagens antes de entrar na sala.
            if not current_client:
                continue

            if current_client["roomId"] != room:
                continue

            # ------------------------------------------------
            # SINCRONIZAÇÃO DE PÁGINA
            # ------------------------------------------------

            if message_type == "page_changed":

                try:
                    page = int(msg.get("page", 1))
                except (ValueError, TypeError):
                    page = 1

                page = max(1, min(10000, page))

                async with get_lock(room):
                    state = read_state(room)
                    state["currentPage"] = page
                    save_state(room)

                await broadcast(
                    room,
                    {
                        "type": "page_changed",
                        "roomId": room,
                        "clientId": current_client["clientId"],
                        "name": current_client["name"],
                        "page": page,
                        "at": msg.get("at") or int(time.time() * 1000)
                    }
                )

            # ------------------------------------------------
            # SINCRONIZAÇÃO DOS MARCADORES
            # ------------------------------------------------

            elif (
                message_type == "moments_updated"
                and isinstance(msg.get("moments"), list)
            ):

                moments = []

                for moment in msg["moments"][:30]:

                    if not isinstance(moment, dict):
                        continue

                    page = moment.get("page")

                    if page is not None:
                        try:
                            page = max(1, min(10000, int(page)))
                        except (ValueError, TypeError):
                            page = None

                    moments.append({
                        "id": str(moment.get("id") or "")[:50],
                        "page": page
                    })

                async with get_lock(room):
                    state = read_state(room)
                    state["moments"] = moments
                    save_state(room)

                await broadcast(
                    room,
                    {
                        "type": "moments_updated",
                        "roomId": room,
                        "clientId": current_client["clientId"],
                        "moments": moments
                    }
                )

    except WebSocketDisconnect:
        pass

    except Exception as error:
        print("Erro WebSocket:", error)

    finally:

        clients.pop(ws, None)

        if current_client:
            room = current_client["roomId"]

            await broadcast(
                room,
                {
                    "type": "presence",
                    "online": len(room_clients(room))
                }
            )


# ============================================================
# API HTTP
# ============================================================

@app.get("/api/health")
async def health():
    return {
        "ok": True,
        "service": "cantor-liturgico-python",
        "version": "1.0.0"
    }


@app.get("/api/rooms/{room}")
async def get_room(room: str):

    room = clean_room(room)

    return read_state(room)


# ============================================================
# DOWNLOAD DO PDF
# ============================================================

@app.get("/api/rooms/{room}/pdf")
async def download_pdf(room: str):

    room = clean_room(room)

    state = read_state(room)
    path = pdf_file(room)

    if not state.get("pdf") or not path.exists():
        raise HTTPException(
            status_code=404,
            detail="Nenhum PDF publicado nesta sala."
        )

    return FileResponse(
        path,
        media_type="application/pdf",
        filename="repertorio.pdf",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "Pragma": "no-cache"
        }
    )


# ============================================================
# ENVIO DO PDF
# ============================================================

@app.post("/api/rooms/{room}/pdf")
async def upload_pdf(
    room: str,
    pdf: UploadFile = File(...),
    uploadedBy: str = Form("Músico"),
    clientId: str = Form("")
):

    room = clean_room(room)

    filename = Path(pdf.filename or "Repertorio.pdf").name

    if not filename.lower().endswith(".pdf"):
        raise HTTPException(
            status_code=415,
            detail="Envie somente arquivos PDF."
        )

    content = await pdf.read(MAX_PDF_BYTES + 1)

    if len(content) > MAX_PDF_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"PDF maior que o limite de {MAX_PDF_MB} MB."
        )

    if len(content) < 5 or not content.startswith(b"%PDF-"):
        raise HTTPException(
            status_code=415,
            detail="O arquivo enviado não parece ser um PDF válido."
        )

    directory = room_dir(room)
    directory.mkdir(parents=True, exist_ok=True)

    revision_id = (
        str(int(time.time() * 1000))
        + "_"
        + uuid.uuid4().hex[:12]
    )

    destination = pdf_file(room)
    temporary = directory / f"repertorio.{revision_id}.tmp"

    temporary.write_bytes(content)
    temporary.replace(destination)

    safe_name = filename[:180]

    if not safe_name.lower().endswith(".pdf"):
        safe_name += ".pdf"

    state = read_state(room)

    state["pdf"] = {
        "revisionId": revision_id,
        "fileName": safe_name,
        "uploadedBy": uploadedBy.replace("<", "").replace(">", "")[:80],
        "updatedAt": int(time.time() * 1000)
    }

    state["currentPage"] = 1
    save_state(room)

    await broadcast(
        room,
        {
            "type": "pdf_updated",
            "roomId": room,
            "clientId": clientId[:80],
            "revisionId": revision_id,
            "fileName": safe_name,
            "name": uploadedBy,
            "at": int(time.time() * 1000)
        }
    )

    return {
        "ok": True,
        "roomId": room,
        "revisionId": revision_id,
        "fileName": safe_name,
        "size": len(content)
    }


# ============================================================
# INICIALIZAÇÃO
# ============================================================

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host="0.0.0.0",
        port=PORT
    )
