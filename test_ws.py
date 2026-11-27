
import asyncio
import json
import websockets


async def receber_tipo(ws, tipo):
    while True:
        mensagem = json.loads(await ws.recv())
        if mensagem.get("type") == tipo:
            return mensagem


async def testar():
    uri = "ws://127.0.0.1:8000/ws"

    async with (
        websockets.connect(uri) as aparelho1,
        websockets.connect(uri) as aparelho2
    ):
        for ws, cliente in [
            (aparelho1, "aparelho-1"),
            (aparelho2, "aparelho-2")
        ]:
            await ws.send(json.dumps({
                "type": "join",
                "roomId": "TESTE01",
                "clientId": cliente,
                "name": cliente
            }))
            await receber_tipo(ws, "joined")

        await receber_tipo(aparelho1, "presence")

        momentos = [
            {"id": "entrada", "page": 3},
            {"id": "salmo", "page": 8},
            {"id": "ofertorio", "page": 12}
        ]

        await aparelho1.send(json.dumps({
            "type": "moments_updated",
            "roomId": "TESTE01",
            "moments": momentos
        }))

        resposta1 = await receber_tipo(
            aparelho1, "moments_updated"
        )
        resposta2 = await receber_tipo(
            aparelho2, "moments_updated"
        )

        print("Marcadores no aparelho 1:")
        print(json.dumps(resposta1["moments"], indent=4))

        print("\nMarcadores no aparelho 2:")
        print(json.dumps(resposta2["moments"], indent=4))


asyncio.run(testar())
