#!/usr/bin/env python3
"""At file-drop time, print apply_staged_env_secret arguments for the intended server."""

import argparse
import hashlib
import ipaddress
import json
import re
import unicodedata
from pathlib import Path
from urllib.parse import urlsplit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("endpoint", help="intended HTTP(S) endpoint, without credentials")
    parser.add_argument("stage", type=Path, help="the exact raw key file to drop")
    args = parser.parse_args()
    try:
        url = urlsplit(args.endpoint)
        host = url.hostname
        if (url.scheme not in ("http", "https") or not host or url.username is not None
                or "%" in host or "\\" in args.endpoint):
            raise ValueError()
        if ":" in host:
            host = "[" + ipaddress.IPv6Address(host).exploded + "]"
        else:
            labels = []
            for label in host.split("."):
                normalized = unicodedata.normalize("NFC", label.lower())
                ascii_label = normalized.encode("idna").decode("ascii")
                if not normalized.isascii() and ascii_label.encode("ascii").decode("idna") != normalized:
                    raise ValueError()
                labels.append(ascii_label)
            host = ".".join(labels)
            if not re.fullmatch(r"[a-z0-9.-]+", host):
                raise ValueError()
            last = host.rstrip(".").rsplit(".", 1)[-1]
            if re.fullmatch(r"[0-9]+|0x[0-9a-f]*", last):
                # The broker treats an ending number as IPv4. Accept only the
                # dotted-decimal spelling it emits, including on older Python.
                if str(ipaddress.IPv4Address(host)) != host:
                    raise ValueError()
        default_port = 443 if url.scheme == "https" else 80
        port = "" if url.port in (None, default_port) else f":{url.port}"
        origin = f"{url.scheme}://{host}{port}".encode("ascii")
    except ValueError:
        parser.exit(2, "Use an HTTP(S) endpoint without credentials. Use four decimal octets for IPv4 and the browser ASCII hostname for an ambiguous Unicode label.\n")
    try:
        with args.stage.open("rb") as stage:
            data = stage.read(514)
    except OSError:
        parser.exit(2, "Could not read the staged file.\n")
    if len(data) > 513 or not re.fullmatch(rb"[A-Za-z0-9._+/=:@%,\-]{8,}\n?", data):
        parser.exit(2, "Invalid staged file size or key format.\n")
    digest = hashlib.sha256(b"shelly-local-llm-stage-v1\0" + origin + b"\0" + data)
    print(json.dumps(dict(name="LOCAL_LLM_API_KEY", expectedBytes=len(data), expectedSha256=digest.hexdigest())))


if __name__ == "__main__":
    main()
