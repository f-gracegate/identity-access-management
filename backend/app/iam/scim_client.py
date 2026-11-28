"""Outbound SCIM 2.0 (RFC 7643/7644) client for provisioning accounts into applications."""

from collections.abc import Callable
from typing import Any

import httpx

USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User"
ENTERPRISE_SCHEMA = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"
PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp"


class ScimError(Exception):
    def __init__(self, message: str, *, retryable: bool = True, status: int | None = None):
        super().__init__(message)
        self.retryable = retryable
        self.status = status


# Tests replace this to route requests to an in-process application.
client_factory: Callable[[], httpx.Client] = lambda: httpx.Client(timeout=10.0)  # noqa: E731


class ScimClient:
    def __init__(self, base_url: str, token: str):
        self.base = base_url.rstrip("/")
        self.headers = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/scim+json",
            "Accept": "application/scim+json",
        }

    def _call(self, method: str, path: str, ok=(200, 201, 204), **kw) -> httpx.Response:
        from app.services.net_safety import UnsafeTarget
        from app.services.webhooks import check_target

        url = f"{self.base}{path}"
        try:
            check_target(url)
        except UnsafeTarget as exc:
            raise ScimError(f"Refused to connect: {exc}", retryable=False) from exc
        except LookupError as exc:
            raise ScimError(f"Application address not found: {exc}") from exc
        try:
            with client_factory() as http:
                resp = http.request(method, url, headers=self.headers, **kw)
        except httpx.HTTPError as exc:
            raise ScimError(f"Application unreachable: {exc}") from exc
        if resp.status_code not in ok:
            raise ScimError(
                f"{method} {path} returned {resp.status_code}: {resp.text[:200]}",
                retryable=resp.status_code >= 500 or resp.status_code == 429,
                status=resp.status_code,
            )
        return resp

    def service_provider_config(self) -> dict[str, Any]:
        return self._call("GET", "/ServiceProviderConfig").json()

    def find_user(self, username: str) -> dict[str, Any] | None:
        resp = self._call("GET", "/Users", params={"filter": f'userName eq "{username}"'})
        items = resp.json().get("Resources", [])
        return items[0] if items else None

    def get_user(self, external_id: str) -> dict[str, Any] | None:
        resp = self._call("GET", f"/Users/{external_id}", ok=(200, 404))
        return resp.json() if resp.status_code == 200 else None

    @staticmethod
    def user_body(identity: Any, roles: list[str], active: bool) -> dict[str, Any]:
        body: dict[str, Any] = {
            "schemas": [USER_SCHEMA, ENTERPRISE_SCHEMA],
            "userName": identity.email,
            "externalId": str(identity.id),
            "name": {"givenName": identity.first_name, "familyName": identity.last_name},
            "displayName": identity.display_name,
            "emails": [{"value": identity.email, "primary": True, "type": "work"}],
            "active": active,
            "roles": [{"value": r} for r in roles],
            ENTERPRISE_SCHEMA: {"employeeNumber": identity.employee_id or ""},
        }
        if identity.job_title:
            body["title"] = identity.job_title
        return body

    def create_user(self, body: dict[str, Any]) -> dict[str, Any]:
        return self._call("POST", "/Users", json=body, ok=(201, 200)).json()

    def replace_user(self, external_id: str, body: dict[str, Any]) -> dict[str, Any]:
        return self._call("PUT", f"/Users/{external_id}", json=body).json()

    def set_active(self, external_id: str, active: bool) -> None:
        self._call(
            "PATCH",
            f"/Users/{external_id}",
            json={
                "schemas": [PATCH_SCHEMA],
                "Operations": [{"op": "replace", "value": {"active": active}}],
            },
            ok=(200, 204),
        )

    def delete_user(self, external_id: str) -> None:
        self._call("DELETE", f"/Users/{external_id}", ok=(204, 200, 404))
