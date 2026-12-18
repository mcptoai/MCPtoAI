"""Test ağ koruması (yalnızca tarayıcı gizlilik test düzeneği; üründe yüklenmez).

PYTHONPATH ile yalnızca test alt süreçlerine eklenir. Production host'larının (mcptoai.com ve
alt alan adları) isim çözümlemesi ve bağlantısı reddedilir; her deneme MCPTOAI_TEST_NET_GUARD_LOG
dosyasına yazılır. Ürün hatayı yutsa bile test düzeneği kaydı görür ve testi başarısız sayar.
"""
import os
import socket

_LOG = os.environ.get("MCPTOAI_TEST_NET_GUARD_LOG")


def _blocked(host):
    if isinstance(host, (bytes, bytearray)):
        host = bytes(host).decode("ascii", "ignore")
    if not isinstance(host, str):
        return False
    name = host.strip().lower().rstrip(".")
    return name == "mcptoai.com" or name.endswith(".mcptoai.com")


def _record(kind, host):
    if _LOG:
        with open(_LOG, "a", encoding="utf-8") as stream:
            stream.write(f"python pid={os.getpid()} {kind} {host}\n")


def _deny(kind, host):
    _record(kind, host)
    raise socket.gaierror(socket.EAI_NONAME, "blocked by MCPtoAI test network guard")


_getaddrinfo = socket.getaddrinfo
_gethostbyname = socket.gethostbyname
_gethostbyname_ex = socket.gethostbyname_ex
_create_connection = socket.create_connection


def getaddrinfo(host, *args, **kwargs):
    if _blocked(host):
        _deny("getaddrinfo", host)
    return _getaddrinfo(host, *args, **kwargs)


def gethostbyname(host):
    if _blocked(host):
        _deny("gethostbyname", host)
    return _gethostbyname(host)


def gethostbyname_ex(host):
    if _blocked(host):
        _deny("gethostbyname_ex", host)
    return _gethostbyname_ex(host)


def create_connection(address, *args, **kwargs):
    if isinstance(address, tuple) and address and _blocked(address[0]):
        _deny("create_connection", address[0])
    return _create_connection(address, *args, **kwargs)


socket.getaddrinfo = getaddrinfo
socket.gethostbyname = gethostbyname
socket.gethostbyname_ex = gethostbyname_ex
socket.create_connection = create_connection
