"""Outbound address checks for webhooks: no private, loopback or metadata destinations."""

import ipaddress
import os
import socket


class UnsafeTarget(Exception):
    pass


def is_public_ip(value: str) -> bool:
    ip = ipaddress.ip_address(value.split("%")[0])
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if os.environ.get("ALLOW_PRIVATE_WEBHOOK_TARGETS", "false").lower() == "true":
        return not (ip.is_unspecified or ip.is_multicast)
    return ip.is_global and not ip.is_multicast


def resolve_public(host: str, port: int) -> str:
    if host.lower().rstrip(".") in {"metadata.google.internal", "metadata", "instance-data"}:
        raise UnsafeTarget("Blocked internal address")
    try:
        infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except (socket.gaierror, UnicodeError) as exc:
        raise LookupError(f"{host} could not be found") from exc
    addresses = sorted({info[4][0] for info in infos})
    for addr in addresses:
        if not is_public_ip(addr):
            raise UnsafeTarget(f"{host} points to a private or reserved address")
    if not addresses:
        raise LookupError(f"{host} could not be found")
    return addresses[0]
