"""Development only: a tiny SCIM 2.0 "application" for trying provisioning end to end.

Point an application's provisioning at ``<API>/api/dev/scim/<name>/v2`` with the token
``dev-scim-token``. Accounts are kept in Redis.
"""

import json
import uuid

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.core.config import settings
from app.core.errors import APIError
from app.core.redis import redis_client

router = APIRouter(prefix="/dev/scim/{target}/v2", include_in_schema=False)
TOKEN = "dev-scim-token"  # noqa: S105 - development fixture


def _check(request: Request) -> None:
    if not settings.enable_demo_scim_target:
        raise APIError(404, "not_found", "Not found.")
    if request.headers.get("authorization", "") != f"Bearer {TOKEN}":
        raise APIError(401, "unauthorised", "Bad token.")


def _key(target: str) -> str:
    return f"devscim:{target[:40]}"


@router.get("/ServiceProviderConfig")
def spc(target: str, request: Request):
    _check(request)
    return {
        "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
        "patch": {"supported": True},
    }


@router.get("/Users")
def list_users(target: str, request: Request, filter: str | None = None):  # noqa: A002
    _check(request)
    users = [json.loads(v) for v in redis_client.hvals(_key(target))]
    if filter and " eq " in filter:
        value = filter.split(" eq ", 1)[1].strip().strip('"').lower()
        users = [u for u in users if u.get("userName", "").lower() == value]
    return {
        "schemas": ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
        "totalResults": len(users),
        "Resources": users,
    }


@router.post("/Users", status_code=201)
async def create_user(target: str, request: Request):
    _check(request)
    body = await request.json()
    body["id"] = uuid.uuid4().hex
    redis_client.hset(_key(target), body["id"], json.dumps(body))
    return JSONResponse(body, status_code=201)


@router.get("/Users/{uid}")
def get_user(target: str, uid: str, request: Request):
    _check(request)
    raw = redis_client.hget(_key(target), uid)
    if not raw:
        return JSONResponse({"detail": "not found"}, status_code=404)
    return json.loads(raw)


@router.put("/Users/{uid}")
async def replace_user(target: str, uid: str, request: Request):
    _check(request)
    body = await request.json()
    body["id"] = uid
    redis_client.hset(_key(target), uid, json.dumps(body))
    return body


@router.patch("/Users/{uid}")
async def patch_user(target: str, uid: str, request: Request):
    _check(request)
    raw = redis_client.hget(_key(target), uid)
    if not raw:
        return JSONResponse({"detail": "not found"}, status_code=404)
    user = json.loads(raw)
    for op in (await request.json()).get("Operations", []):
        if isinstance(op.get("value"), dict):
            user.update(op["value"])
        elif op.get("path"):
            user[op["path"]] = op.get("value")
    redis_client.hset(_key(target), uid, json.dumps(user))
    return user


@router.delete("/Users/{uid}", status_code=204)
def delete_user(target: str, uid: str, request: Request):
    _check(request)
    redis_client.hdel(_key(target), uid)
    return JSONResponse(None, status_code=204)
