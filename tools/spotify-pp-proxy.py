"""
Spotify PlayPlay Authorization-rewrite proxy.

SpotiRip-Lossless drives its own session and only fails at one point: its
spclient Authorization header carries the raw login5 access token, which
migrated accounts see refused (bare 403) on playplay/v1/key while a
keymaster `streaming`-scoped token gets a real 200 license. Everything else
in the binary (extended-metadata, storage-resolve, CDN fetch, the embedded
playplay cipher that actually decrypts the file) is already correct.

This is a minimal CONNECT proxy: it raw-tunnels every target except
*-spclient.spotify.com, which it TLS-terminates with a locally generated
CA + *.spotify.com leaf so it can replace the Authorization header on
playplay requests with the scoped token minted by tools/spotify-km-token.py.
The client (Go) trusts the leaf because the caller adds our CA to its trust
context (SSL_CERT_FILE on Linux, CurrentUser\\Root on Windows).

Usage:
    python tools/spotify-pp-proxy.py --token-file <path> --cert-dir <dir>
    # prints one JSON line: {"port": N, "ca": "<pem>", "bundle": "<pem>"}
"""

import argparse, json, os, socket, ssl, sys, threading, time, datetime


MITM_HOST_SUFFIX = "spclient.spotify.com"
_DNS_CACHE = {}
_DNS_LOCK = threading.Lock()


def connect_upstream(host, port, timeout=30):
    """The sandbox resolver flakes under concurrent CONNECT load — retry the
    lookup a few times and cache the answer per host so parallel tunnels
    share one resolution."""
    deadline = time.monotonic() + timeout
    last = None
    for _ in range(4):
        with _DNS_LOCK:
            addrs = _DNS_CACHE.get(host)
        if not addrs:
            try:
                addrs = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
            except OSError as e:
                addrs = None
                last = e
            if addrs:
                with _DNS_LOCK:
                    _DNS_CACHE[host] = addrs
        if addrs:
            for fam, typ, proto, _, sa in addrs:
                try:
                    s = socket.socket(fam, typ, proto)
                    s.settimeout(max(1, deadline - time.monotonic()))
                    s.connect(sa)
                    s.settimeout(None)
                    return s
                except OSError as e:
                    last = e
                    try:
                        s.close()
                    except OSError:
                        pass
            with _DNS_LOCK:
                _DNS_CACHE.pop(host, None)
        if time.monotonic() < deadline:
            time.sleep(0.4)
    raise (last or OSError("upstream connect failed"))
HOP_HEADERS = {"proxy-connection", "connection", "keep-alive", "te",
               "trailer", "transfer-encoding", "upgrade", "proxy-authorization",
               "proxy-authenticate"}


def ensure_certs(cert_dir):
    """Generate (once) a local CA and a *.spotify.com leaf signed by it."""
    os.makedirs(cert_dir, exist_ok=True)
    ca_key_p = os.path.join(cert_dir, "ca-key.pem")
    ca_p = os.path.join(cert_dir, "ca.pem")
    leaf_p = os.path.join(cert_dir, "leaf.pem")
    leaf_key_p = os.path.join(cert_dir, "leaf-key.pem")
    if all(os.path.exists(p) for p in (ca_key_p, ca_p, leaf_p, leaf_key_p)):
        return ca_p, leaf_p, leaf_key_p

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    now = datetime.datetime.now(datetime.timezone.utc)
    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "MaxTune PlayPlay Proxy CA")])
    ca = (x509.CertificateBuilder()
          .subject_name(ca_name).issuer_name(ca_name)
          .public_key(ca_key.public_key())
          .serial_number(x509.random_serial_number())
          .not_valid_before(now - datetime.timedelta(days=1))
          .not_valid_after(now + datetime.timedelta(days=3650))
          .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
          .add_extension(x509.KeyUsage(digital_signature=False, content_commitment=False,
                                       key_encipherment=False, data_encipherment=False,
                                       key_agreement=False, key_cert_sign=True,
                                       crl_sign=True, encipher_only=False, decipher_only=False),
                         critical=True)
          .sign(ca_key, hashes.SHA256()))

    leaf_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    leaf = (x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "*.spotify.com")]))
            .issuer_name(ca_name)
            .public_key(leaf_key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=825))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("*.spotify.com")]), critical=False)
            .add_extension(x509.ExtendedKeyUsage([x509.oid.ExtendedKeyUsageOID.SERVER_AUTH]),
                           critical=False)
            .sign(ca_key, hashes.SHA256()))

    for path, obj in ((ca_key_p, ca_key), (leaf_key_p, leaf_key)):
        with open(path, "wb") as f:
            f.write(obj.private_bytes(serialization.Encoding.PEM,
                    serialization.PrivateFormat.TraditionalOpenSSL,
                    serialization.NoEncryption()))
    for path, cert in ((ca_p, ca), (leaf_p, leaf)):
        with open(path, "wb") as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
    return ca_p, leaf_p, leaf_key_p


def write_bundle(cert_dir, ca_p):
    """CA + system roots → one bundle for SSL_CERT_FILE (Go honors it on unix)."""
    bundle_p = os.path.join(cert_dir, "bundle.pem")
    with open(bundle_p, "wb") as out:
        with open(ca_p, "rb") as f:
            out.write(f.read())
        for cand in ("/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem",
                     "/etc/pki/tls/certs/ca-bundle.crt"):
            if os.path.exists(cand):
                with open(cand, "rb") as f:
                    out.write(f.read())
                break
    return bundle_p


def read_headers(sock_file, limit=65536):
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = sock_file.read(1)
        if not chunk:
            raise ConnectionError("eof reading headers")
        data += chunk
        if len(data) > limit:
            raise ConnectionError("headers too large")
    head, _, rest = data.partition(b"\r\n\r\n")
    lines = head.split(b"\r\n")
    start = lines[0].decode("latin1")
    headers = []
    for ln in lines[1:]:
        if b":" in ln:
            k, _, v = ln.partition(b":")
            headers.append((k.decode("latin1").strip(), v.decode("latin1").strip()))
    return start, headers, rest


def read_chunked_body(cf, initial):
    """Go's http.Transport streams protobuf POSTs chunked (no Content-Length).
    De-chunk so upstream gets a normal identity body."""
    buf = initial
    out = bytearray()

    def fill(n):
        nonlocal buf
        while len(buf) < n:
            chunk = cf.read(min(65536, n - len(buf)))
            if not chunk:
                raise ConnectionError("eof in chunked body")
            buf += chunk

    def readline():
        nonlocal buf
        while b"\r\n" not in buf:
            chunk = cf.read(65536)
            if not chunk:
                raise ConnectionError("eof in chunked body")
            buf += chunk
        line, _, buf = buf.partition(b"\r\n")
        return line

    def readn(n):
        nonlocal buf
        fill(n)
        data, buf = buf[:n], buf[n:]
        return data

    while True:
        size = int(readline().split(b";")[0], 16)
        if size == 0:
            while readline() != b"":  # trailers
                pass
            break
        out += readn(size)
        readn(2)  # trailing CRLF
    return bytes(out)


def splice(a, b):
    """Bidirectional relay: one thread per direction, shutdown-write on EOF
    so the peer's FIN propagates without killing the reverse flow."""
    def pump(src, dst, tag):
        n = 0
        try:
            while True:
                data = src.recv(65536)
                if not data:
                    break
                n += len(data)
                dst.sendall(data)
        except OSError:
            pass
        finally:
            print(f"[pp-proxy]   pump {tag} relayed {n}B", file=sys.stderr, flush=True)
            try:
                dst.shutdown(socket.SHUT_WR)
            except OSError:
                pass
    ta = threading.Thread(target=pump, args=(a, b, "c->u"), daemon=True)
    tb = threading.Thread(target=pump, args=(b, a, "u->c"), daemon=True)
    ta.start()
    tb.start()
    ta.join()
    tb.join()
    for s in (a, b):
        try:
            s.close()
        except OSError:
            pass


def mitm_conn(client_tls, host, token_file):
    import http.client
    upstream = http.client.HTTPSConnection(host, 443, timeout=60)
    cf = client_tls.makefile("rb", buffering=0)
    try:
        while True:
            try:
                start, headers, rest = read_headers(cf)
            except ConnectionError:
                return
            parts = start.split(" ", 2)
            if len(parts) < 2:
                return
            method, path = parts[0], parts[1]
            clen = 0
            chunked = False
            for k, v in headers:
                lk = k.lower()
                if lk == "content-length":
                    try:
                        clen = int(v)
                    except ValueError:
                        clen = 0
                elif lk == "transfer-encoding" and "chunked" in v.lower():
                    chunked = True
            if chunked:
                body = read_chunked_body(cf, rest)
            else:
                body = rest
                while len(body) < clen:
                    chunk = cf.read(min(65536, clen - len(body)))
                    if not chunk:
                        return
                    body += chunk

            out_headers = {}
            for k, v in headers:
                lk = k.lower()
                if lk in HOP_HEADERS or lk in ("host", "content-length"):
                    continue
                out_headers[k] = v
            if "/playplay/" in path and method == "POST":
                try:
                    tok = open(token_file).read().strip()
                    if tok:
                        out_headers["Authorization"] = f"Bearer {tok}"
                except OSError:
                    pass
            upstream.request(method, path, body=body if (clen or chunked) else None,
                             headers=out_headers)
            resp = upstream.getresponse()
            rbody = resp.read()
            print(f"[pp-proxy] {method} {path} -> {resp.status} ({len(rbody)}B)",
                  file=sys.stderr, flush=True)
            out = [f"HTTP/1.1 {resp.status} {resp.reason}"]
            for k, v in resp.getheaders():
                if k.lower() in HOP_HEADERS or k.lower() == "content-length":
                    continue
                out.append(f"{k}: {v}")
            out.append(f"Content-Length: {len(rbody)}")
            out.append("Connection: keep-alive")
            wire = ("\r\n".join(out) + "\r\n\r\n").encode("latin1") + rbody
            client_tls.sendall(wire)
    except (OSError, http.client.HTTPException):
        return
    finally:
        try:
            upstream.close()
        except Exception:
            pass


def handle(client, token_file, tls_ctx):
    try:
        cf = client.makefile("rb", buffering=0)
        start, _, _ = read_headers(cf)
        parts = start.split(" ")
        if len(parts) < 2 or parts[0].upper() != "CONNECT":
            client.close()
            return
        host = parts[1].split(":")[0]
        port = int(parts[1].split(":")[1]) if ":" in parts[1] else 443
        if host.lower().endswith(MITM_HOST_SUFFIX):
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            print(f"[pp-proxy] MITM {host}", file=sys.stderr, flush=True)
            tls = tls_ctx.wrap_socket(client, server_side=True)
            mitm_conn(tls, host, token_file)
            try:
                tls.close()
            except OSError:
                pass
        else:
            print(f"[pp-proxy] tunnel {host}:{port}", file=sys.stderr, flush=True)
            try:
                upstream = connect_upstream(host, port)
            except OSError as e:
                # A clean 502 lets the Go client retry the whole CONNECT
                # immediately instead of hanging on a dead tunnel.
                print(f"[pp-proxy] upstream failed {host}:{port}: {e}",
                      file=sys.stderr, flush=True)
                try:
                    client.sendall(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                except OSError:
                    pass
                client.close()
                return
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            splice(client, upstream)
            print(f"[pp-proxy] tunnel {host}:{port} closed", file=sys.stderr, flush=True)
    except Exception as e:
        print(f"[pp-proxy] handle error: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
        try:
            client.close()
        except OSError:
            pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--cert-dir", required=True)
    args = ap.parse_args()

    ca_p, leaf_p, leaf_key_p = ensure_certs(args.cert_dir)
    bundle_p = write_bundle(args.cert_dir, ca_p)
    tls_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls_ctx.load_cert_chain(leaf_p, leaf_key_p)

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(16)
    port = srv.getsockname()[1]
    print(json.dumps({"port": port, "ca": ca_p, "bundle": bundle_p}), flush=True)

    while True:
        client, _ = srv.accept()
        threading.Thread(target=handle, args=(client, args.token_file, tls_ctx),
                         daemon=True).start()


if __name__ == "__main__":
    main()
