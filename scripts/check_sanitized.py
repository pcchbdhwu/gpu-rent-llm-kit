"""Scan the worktree, including ignored files, without following links."""
import ipaddress
import re
import stat
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RULES = {
    "local Windows path": r"\b[a-z]:[\\/]+(?:users|0[146]_(?:projects|output|personal)|windows|programdata)[\\/]",
    "private workspace": r"按这版开工[-－]|wxid" r"_[a-z0-9_]+|WeChat Files[\\/]|Weixin Files[\\/]|x_" r"military|bline[_-][a-z0-9_-]+|涉华" r"军事|学" r"姐|281" r"94",
    "personal email": r"[a-z0-9.!#$%&'*+/=?^_{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}",
    "secret material": (
        r"-{5}BEGIN (?:[A-Z0-9 ]+ )?(?:PRIVATE KEY|CERTIFICATE)-{5}"
        r"|\b(?:sk-(?:proj-|ant-)?[a-z0-9_-]{18,}|gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,}|"
        r"hf_[a-z0-9]{20,}|AKIA[A-Z0-9]{16}|AIza[a-z0-9_-]{30,}|xox[baprs]-[a-z0-9-]{12,})\b"
        r"|(?:https?|ssh)://[^/\s:@]+:[^/\s@]+@"
        r"|(?:\b(?:password|api[_-]?key|access[_-]?token|client[_-]?secret|session[_-]?id)\b)"
        r"""["']?\s*[:=]\s*["'][a-z0-9+/=_-]{12,}["']"""
    ),
}
IP = re.compile(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])")
SAFE_NETWORKS = tuple(map(ipaddress.ip_network, (
    "127.0.0.0/8", "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24",
)))
PRIVATE_NAME = re.compile(
    r"^(?:\.runtime(?:-.*)?|node_modules|__pycache__|dist|runs|browser-profile|cookies?(?:[-_.].*)?|"
    r"(?:session|storage[-_]?state|auth)(?:[-_.].*)?\.(?:json|sqlite|db)|"
    r"\.env(?:\..*)?|.*\.(?:env|local\.json|pem|key|pfx|p12)|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?)$", re.I
)


def inspect(text, *, scan_ip=True):
    for label, pattern in RULES.items():
        for match in re.finditer(pattern, text, re.I):
            if label == "personal email" and match.group().lower().endswith(("@example.com", "@example.org", "@example.net", "@users.noreply.github.com")):
                continue
            yield label, text.count("\n", 0, match.start()) + 1
    if scan_ip:
        for match in IP.finditer(text):
            try:
                address = ipaddress.ip_address(match.group())
            except ValueError:
                continue
            if not any(address in net for net in SAFE_NETWORKS):
                yield "non-loopback IPv4", text.count("\n", 0, match.start()) + 1


def scan(directory):
    for path in sorted(directory.iterdir()):
        if path.parent == ROOT and path.name == ".git":
            continue
        relative = path.relative_to(ROOT)
        for rule, _ in inspect(relative.as_posix()):
            yield relative, rule, 0
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 1024:
            yield relative, "link or reparse point", 0
        elif PRIVATE_NAME.fullmatch(path.name):
            yield relative, "generated or credential-related path", 0
        elif path.is_dir():
            yield from scan(path)
        elif stat.S_ISREG(info.st_mode):
            data = path.read_bytes()
            # Explicitly support the allowlisted image assets and scan metadata bytes too.
            binary = path.suffix == ".webp" and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
            if binary:
                contents = data.decode("utf-8", errors="replace")
            else:
                try:
                    contents = data.decode("utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
                    if "\0" in contents:
                        raise ValueError("unexpected NUL")
                except (UnicodeError, ValueError):
                    yield relative, "unexpected binary or unsupported encoding", 0
                    continue
            for rule, line in inspect(contents):
                yield relative, rule, line
        else:
            yield relative, "unsupported file type", 0


if __name__ == "__main__":
    findings = list(scan(ROOT))
    for path, rule, line in findings:
        # A rejected filename can itself contain private material.
        safe_path = str(path) if not list(inspect(str(path))) and not PRIVATE_NAME.fullmatch(path.name) else "[redacted path]"
        print(f"{safe_path}:{line}: {rule}")
    print(f"Sanitation findings: {len(findings)}")
    raise SystemExit(bool(findings))
