#!/usr/bin/env python3
"""Deploy an agent setup file to one Windows host over SMB, without WinRM or SSH.

Used by the ME Agent / Nessus install playbooks when the host does not answer SSH on port 22.
Everything happens over SMB (TCP 445): files are copied through the C$ admin share, and a command
is run ELEVATED as LocalSystem through a short-lived Windows service created over the SCM named
pipe (\\pipe\\svcctl) - the technique PsExec and impacket's smbexec use. Ansible stays the engine:
the playbook calls this helper once per step (mkdir, upload, stat, exec, service).

Secrets never travel in the arguments, because arguments show in this server's process list. The
password comes from --password-file (a 0600 file the caller writes and deletes), falling back to the
WIN_DEPLOY_PASSWORD environment variable for running this helper by hand; a command line that
carries a secret, such as a Tenable linking key, comes from --cmd-file the same way. Neither file's
contents nor its path is ever printed. Exactly one JSON object is printed on stdout. A handled
failure (host refused, logon failed, file missing, command failed to start, ...) prints
{"ok": false, "error": "<sentence>"} and exits 0; only a failure to start Python / import impacket
is allowed to exit non-zero (as a traceback on stderr, before main() runs). Every secret is scrubbed
from every string this helper prints. exec also reports "cleanup": "ok" or a sentence naming what it
had to leave behind on the host, so a stray service or temp file is visible instead of silent.

Needs:  pip install -r backend/scripts/requirements.txt   (impacket)
On the host: SMB over TCP 445 reachable, the C$ admin share enabled, and an administrator account.
"""
import argparse
import binascii
import io
import json
import os
import re
import socket
import sys
import time

from impacket.nmb import NetBIOSError, NetBIOSTimeout
from impacket.smbconnection import SMBConnection, SessionError, SMB_DIALECT
from impacket.dcerpc.v5 import transport, scmr

# The dialect list offered at negotiation. impacket's default also offers SMB1 ("NT LM 0.12") and
# lets the server choose it; this one holds only SMB 2.002 and the "SMB 2.???" wildcard, so the
# server answers with the best SMB2 or SMB3 dialect it has, and SMB1 is never spoken.
SMB2_ONLY_DIALECTS = "\x02SMB 2.002\x00\x02SMB 2.???\x00"

# NT status codes impacket returns from SessionError.getErrorCode() for the cases a sysadmin hits.
STATUS_NO_SUCH_FILE = 0xC000000F
STATUS_ACCESS_DENIED = 0xC0000022
STATUS_OBJECT_NAME_INVALID = 0xC0000033
STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034
STATUS_OBJECT_NAME_COLLISION = 0xC0000035
STATUS_OBJECT_PATH_NOT_FOUND = 0xC000003A
STATUS_LOGON_FAILURE = 0xC000006D
STATUS_ACCOUNT_RESTRICTION = 0xC000006E
STATUS_ACCOUNT_LOCKED_OUT = 0xC0000234
STATUS_PASSWORD_EXPIRED = 0xC0000071
STATUS_BAD_NETWORK_NAME = 0xC00000CC

NOT_FOUND = (STATUS_NO_SUCH_FILE, STATUS_OBJECT_NAME_NOT_FOUND, STATUS_OBJECT_PATH_NOT_FOUND)
LOGON_REJECTED = (STATUS_LOGON_FAILURE, STATUS_ACCESS_DENIED, STATUS_ACCOUNT_RESTRICTION,
                  STATUS_ACCOUNT_LOCKED_OUT, STATUS_PASSWORD_EXPIRED)

# Win32 service error 1053: a plain cmd.exe never reports itself as a service, so StartService always
# times out with this. It is expected here and tolerated; any other start error is a real failure.
ERROR_ACCESS_DENIED = 5
ERROR_SERVICE_REQUEST_TIMEOUT = 1053
ERROR_SERVICE_DOES_NOT_EXIST = 1060
# 1072: the service is already on its way out, which is as good as deleted for our purposes.
ERROR_SERVICE_MARKED_FOR_DELETE = 1072

# Clean-up matters more than speed: a temporary service or a batch file holding a linking key must
# not be left on a customer's server because one call happened to lose a race with the installer.
CLEANUP_ATTEMPTS = 3
CLEANUP_RETRY_SECONDS = 2

SERVICE_STATE_NAMES = {
    scmr.SERVICE_STOPPED: "stopped",
    scmr.SERVICE_START_PENDING: "start_pending",
    scmr.SERVICE_STOP_PENDING: "stop_pending",
    scmr.SERVICE_RUNNING: "running",
    scmr.SERVICE_CONTINUE_PENDING: "continue_pending",
    scmr.SERVICE_PAUSE_PENDING: "pause_pending",
    scmr.SERVICE_PAUSED: "paused",
}

OUTPUT_CAP = 64 * 1024


class Handled(Exception):
    """A failure the caller can act on. Its message is shown to a sysadmin and must read as a sentence.

    extra carries the keys that belong in the failure's JSON alongside the message - "cleanup" above
    all, so a run that failed still says what it left behind on the host.
    """

    def __init__(self, message, extra=None):
        super().__init__(message)
        self.extra = extra or {}


# The shapes a linking key takes inside a command line: the .msi property (NESSUS_KEY=<key>) and the
# nessuscli option (--key=<key> or --key <key>). An installer echoes the KEY on its own ("Property(S):
# NESSUS_KEY = <key>"), so scrubbing only the whole command line would let it through.
KEY_IN_COMMAND = re.compile(r'(?i)(?:\bNESSUS_KEY\s*=\s*|--key(?:=|\s+)|-key(?:=|\s+))"?([^\s"]+)')


def make_scrubber(*secrets):
    """Return a function that removes every secret from a string before it is printed.

    Both the password and a command line read from --cmd-file count: an installer that echoes its own
    arguments would otherwise copy a linking key straight into the output this helper returns. The
    key inside a command line counts on its own as well, because it is echoed on its own.
    """
    values = []
    for secret in secrets:
        if not secret:
            continue
        values.append(secret)
        values.extend(k for k in KEY_IN_COMMAND.findall(secret) if len(k) >= 4)
    # Longest first, so a whole command line is replaced before the key inside it is.
    values = sorted(set(values), key=len, reverse=True)

    def scrub(text):
        if text:
            for secret in values:
                text = text.replace(secret, "***")
        return text

    return scrub


# The keys whose text can carry something a secret got into: a message built from an exception, the
# host's own output, or the clean-up report. The others ("dest", "path", "name", "state") are echoes
# of what the caller passed and are read by the playbook, so they are left byte for byte as they are.
SCRUBBED_KEYS = ("error", "output", "cleanup")


# Jinja opens an expression with "{{", a statement with "{%" and a comment with "{#". Text that came from the asset
# - an installer's output, a service's display name - is read back by the playbook and put into other expressions, and
# Ansible before 2.19 can evaluate such text as a template on THIS server. A hostile asset, or anything that answers on
# TCP 445 in its place, could otherwise run code here. The backend already refuses the same three sequences in a saved
# username or password, so the rule is house policy.
TEMPLATE_OPENER = re.compile(r"\{(?=[{%#])")


def defang(text):
    """Break up every "{{", "{%" and "{#" so no template engine can read the text as code. "{{" becomes "{ {"."""
    return TEMPLATE_OPENER.sub("{ ", text)


def emit(obj, scrub):
    """Print exactly one JSON object on stdout, with every secret scrubbed out of its messages.

    Every string value is also defanged, whatever its key: "name" echoes a service name the asset chose, and
    "path" and "dest" echo what the caller passed, and all of them are read back into expressions by the play.
    """
    safe = {}
    for key, value in obj.items():
        if isinstance(value, str):
            if key in SCRUBBED_KEYS:
                value = scrub(value)
            value = defang(value)
        safe[key] = value
    print(json.dumps(safe))


def read_secret_file(path, label):
    """Read a secret the caller wrote into a 0600 file on this server.

    Neither the contents nor the path may appear in any message: the file holds the Windows password
    or a command line carrying a linking key, and everything this helper prints is logged by the
    playbook. One trailing line ending is dropped so an editor's final newline is not read as part
    of the secret.
    """
    try:
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError as e:
        raise Handled("The %s file for this run could not be read on this server (%s). Check that "
                      "the backend can read its own temporary folder."
                      % (label, e.strerror or "unknown error"))
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Handled("The %s file for this run is not valid UTF-8 text." % label)
    if text.endswith("\r\n"):
        return text[:-2]
    if text.endswith("\n"):
        return text[:-1]
    return text


def split_share_path(winpath):
    """Map a local Windows path to its admin share and the path within it.

    "C:\\Program Files (x86)\\x\\y.exe" -> ("C$", "Program Files (x86)\\x\\y.exe").
    """
    path = (winpath or "").strip().strip('"')
    if len(path) < 2 or path[1] != ":" or not path[0].isalpha():
        raise Handled('"%s" is not an absolute Windows path like C:\\Temp\\Agent.' % winpath)
    share = path[0].upper() + "$"
    rel = path[2:].replace("/", "\\").lstrip("\\")
    return share, rel


def path_exists(conn, share, rel):
    """True when an entry (file or directory) named by rel exists in the share."""
    try:
        conn.listPath(share, rel if rel else "*")
        return True
    except SessionError as e:
        if (e.getErrorCode() & 0xFFFFFFFF) in NOT_FOUND:
            return False
        raise


def remote_size(conn, share, rel):
    """Size in bytes of the remote file rel, or None when it is absent."""
    try:
        entries = conn.listPath(share, rel)
    except SessionError as e:
        if (e.getErrorCode() & 0xFFFFFFFF) in NOT_FOUND:
            return None
        raise
    for entry in entries:
        if entry.get_longname() not in (".", ".."):
            return entry.get_filesize()
    return None


def read_remote(conn, share, rel):
    """Read a remote file whole and return its bytes."""
    chunks = []
    conn.getFile(share, rel, chunks.append)
    return b"".join(chunks)


def connect_error_sentence(e, host, port):
    """Classify the socket failure impacket raises on connect. It wraps the real error in a plain
    OSError whose text carries the Winsock/errno code, so the type alone is not enough to tell apart."""
    msg = str(e).lower()
    if isinstance(e, socket.gaierror) or "getaddrinfo" in msg or "name or service" in msg \
            or "11001" in msg or "11004" in msg:
        return ('The host name "%s" could not be resolved. Check the asset\'s IP address or host name.'
                % host)
    if isinstance(e, ConnectionRefusedError) or "refused" in msg or "10061" in msg \
            or e.errno == 111:
        return ("%s refused the connection on port %d. Enable File and Printer Sharing (SMB over "
                "TCP 445) through the firewall on that host, or install OpenSSH Server so it can be "
                "reached over SSH." % (host, port))
    if isinstance(e, (TimeoutError, socket.timeout)) or "timed out" in msg or "timeout" in msg \
            or "10060" in msg:
        return ("No answer from %s on port %d (timed out). The host may be off, unreachable from "
                "this server, or a firewall is dropping SMB (TCP 445)." % (host, port))
    return "Could not reach %s on port %d: %s." % (host, port, e.strerror or e)


def no_smb2_sentence(host, port):
    """What to tell a sysadmin when the host answered but would not speak SMB2 or later."""
    return ("%s answered on port %d but did not agree on SMB2 or later. SMB1 is not used because it "
            "is obsolete and insecure. Enable SMB2 on that host - it is standard from Windows 8 and "
            "Windows Server 2012 onwards - or install OpenSSH Server so it can be reached over SSH."
            % (host, port))


def connect(args, password):
    """Open an authenticated SMB session over SMB2 or later, mapping the usual failures to sentences.

    Negotiation is done by hand so the dialect list can leave SMB1 out: with impacket's default list
    the server picks the dialect, and an old or misconfigured host could drag the session down to
    SMB1. The dialect is checked afterwards as well, because port 139 forces impacket to send its own
    list regardless of what is asked for here.
    """
    try:
        conn = SMBConnection(args.host, args.host, sess_port=args.port, timeout=args.timeout,
                             manualNegotiate=True)
    except OSError as e:
        raise Handled(connect_error_sentence(e, args.host, args.port))

    try:
        conn.negotiateSession(negoData=SMB2_ONLY_DIALECTS)
    except OSError as e:
        raise Handled(connect_error_sentence(e, args.host, args.port))
    except SessionError as e:
        raise Handled(session_error_sentence(e, args.host))
    except NetBIOSTimeout:
        raise Handled("No answer from %s on port %d (timed out while negotiating SMB). The host may be "
                      "busy, or a firewall is dropping SMB (TCP 445)." % (args.host, args.port))
    except NetBIOSError:
        raise Handled("%s accepted the connection on port %d and then closed it without speaking SMB. "
                      "Check that the port really is SMB (TCP 445) and that no firewall accepts the "
                      "connection and then drops it." % (args.host, args.port))
    except Exception as e:
        if "no answer" in str(e).lower():
            # impacket raises a bare Exception("No answer!") when nothing came back: the host took
            # the connection and then closed it, or was silent for longer than the timeout. That is
            # not an SMB1 host, so it must not be reported as one.
            raise Handled("%s accepted the connection on port %d but gave no answer to the SMB "
                          "negotiation (it closed the connection, or took longer than %d seconds). "
                          "Check that the port really is SMB (TCP 445) and that no firewall accepts "
                          "the connection and then drops it." % (args.host, args.port, args.timeout))
        # An SMB1-only server cannot answer a list it has no dialect in, and fails while impacket
        # parses the reply. That is this sentence, not an internal error.
        raise Handled(no_smb2_sentence(args.host, args.port))
    if conn.getDialect() == SMB_DIALECT:
        raise Handled(no_smb2_sentence(args.host, args.port))

    try:
        conn.login(args.user, password, args.domain)
    except SessionError as e:
        code = e.getErrorCode() & 0xFFFFFFFF
        if code in LOGON_REJECTED:
            raise Handled("%s rejected the credentials for \"%s\". The account must be a local "
                          "administrator of that host, and the admin share C$ must be reachable."
                          % (args.host, args.user))
        raise Handled("Logon to %s failed (SMB status 0x%08x)." % (args.host, code))
    return conn


def session_error_sentence(e, host, share="C$"):
    """Turn an SMB SessionError raised during an operation into a sysadmin-ready sentence.

    share is the admin share the operation was about (C$ unless the destination folder is on another
    drive), so a missing D$ is not reported as a missing C$.
    """
    code = e.getErrorCode() & 0xFFFFFFFF
    if code == STATUS_BAD_NETWORK_NAME:
        return ("The admin share %s is not available on %s. Turn on File and Printer Sharing and "
                "administrative shares so the agent can be installed over SMB." % (share, host))
    if code in LOGON_REJECTED:
        return ("%s denied access. The account must be a local administrator of that host, and the "
                "admin share %s must be reachable." % (host, share))
    if code in NOT_FOUND:
        return "The path was not found on %s." % host
    if code == STATUS_OBJECT_NAME_INVALID:
        return "The path is not valid on %s." % host
    return "SMB error 0x%08x talking to %s." % (code, host)


# --- subcommands -----------------------------------------------------------------------------------

def do_mkdir(conn, directory):
    share, rel = split_share_path(directory)
    if not rel:
        return {"ok": True, "path": directory, "created": False}
    if path_exists(conn, share, rel):
        return {"ok": True, "path": directory, "created": False}

    current = ""
    for part in [p for p in rel.split("\\") if p]:
        current = part if not current else current + "\\" + part
        if path_exists(conn, share, current):
            continue
        try:
            conn.createDirectory(share, current)
        except SessionError as e:
            # Another step may have created it between the check and now - that is fine.
            if (e.getErrorCode() & 0xFFFFFFFF) == STATUS_OBJECT_NAME_COLLISION:
                continue
            raise
    return {"ok": True, "path": directory, "created": True}


def do_upload(conn, directory, src):
    if not os.path.isfile(src):
        raise Handled('The setup file "%s" was not found on this server.' % src)
    local_size = os.path.getsize(src)
    base = os.path.basename(src.replace("\\", "/"))
    share, reldir = split_share_path(directory)
    rel = (reldir + "\\" + base) if reldir else base
    dest = directory.rstrip("\\") + "\\" + base

    with open(src, "rb") as fh:
        conn.putFile(share, rel, fh.read)

    written = remote_size(conn, share, rel)
    if written != local_size:
        raise Handled('The upload of "%s" did not complete: the local file is %d bytes but the '
                      "remote copy is %s bytes." % (base, local_size, written))
    return {"ok": True, "dest": dest, "size": local_size}


def do_stat(conn, path):
    share, rel = split_share_path(path)
    try:
        entries = conn.listPath(share, rel if rel else "*")
    except SessionError as e:
        if (e.getErrorCode() & 0xFFFFFFFF) in NOT_FOUND:
            return {"ok": True, "exists": False, "size": None}
        raise
    for entry in entries:
        if entry.get_longname() not in (".", ".."):
            size = None if entry.is_directory() else entry.get_filesize()
            return {"ok": True, "exists": True, "size": size}
    # The name resolved but matched nothing (an empty directory listing) - treat as present.
    return {"ok": True, "exists": True, "size": None}


def scm_error_sentence(e, host):
    """Say that it was the Service Control Manager that failed, and what a sysadmin can do about it.

    Without this a refused \\pipe\\svcctl read as "The path was not found", and an access-denied service
    query came out as a raw exception string.
    """
    if isinstance(e, scmr.DCERPCSessionError):
        code = e.get_error_code()
        if code == ERROR_ACCESS_DENIED:
            return ("%s denied the request to manage Windows services. The account must be a local "
                    "administrator of that host." % host)
        return "The Service Control Manager on %s answered with error %d." % (host, code)
    return ("The Service Control Manager on %s could not be reached over SMB (the \\pipe\\svcctl pipe "
            "was refused or is missing). The account must be a local administrator, and remote service "
            "management must not be blocked on that host." % host)


def open_scm(conn, host, port):
    """Bind the SCM over \\pipe\\svcctl and return (dce, scmanager handle)."""
    try:
        rpc = transport.SMBTransport(host, port, r"\svcctl", smb_connection=conn)
        dce = rpc.get_dce_rpc()
        dce.connect()
        dce.bind(scmr.MSRPC_UUID_SCMR)
        scm = scmr.hROpenSCManagerW(dce)["lpScHandle"]
    except (SessionError, scmr.DCERPCSessionError) as e:
        raise Handled(scm_error_sentence(e, host))
    return dce, scm


def remove_remote_file(conn, rel):
    """Delete one temp file from C$, retrying. True when it is gone, or was never there."""
    for attempt in range(CLEANUP_ATTEMPTS):
        try:
            conn.deleteFile("C$", rel)
            return True
        except SessionError as e:
            if (e.getErrorCode() & 0xFFFFFFFF) in NOT_FOUND:
                return True
        except Exception:
            pass
        if attempt + 1 < CLEANUP_ATTEMPTS:
            time.sleep(CLEANUP_RETRY_SECONDS)
    return False


def blank_remote_file(conn, rel, size):
    """Overwrite a remote file with spaces, so its content is gone even if the delete then fails.

    The batch file holds the command line, which can carry a Tenable linking key. It normally deletes
    itself on its last line, so it is only rewritten when it is somehow still there, and with exactly
    as many bytes as it had, in case cmd.exe is still reading it.
    """
    try:
        if not path_exists(conn, "C$", rel):
            return True
        conn.putFile("C$", rel, io.BytesIO(b" " * max(size, 1)).read)
        return True
    except Exception:
        return False


def blank_existing_file(conn, rel):
    """Blank a remote file whose size is not known in advance. True when it is blanked or was never there."""
    try:
        size = remote_size(conn, "C$", rel)
    except Exception:
        return False
    if size is None:
        return True
    return blank_remote_file(conn, rel, size)


def remove_service(dce, service):
    """Remove the temporary service, retrying. True when it is gone."""
    for attempt in range(CLEANUP_ATTEMPTS):
        try:
            scmr.hRDeleteService(dce, service)
            return True
        except scmr.DCERPCSessionError as e:
            if e.get_error_code() in (ERROR_SERVICE_DOES_NOT_EXIST, ERROR_SERVICE_MARKED_FOR_DELETE):
                return True
        except Exception:
            pass
        if attempt + 1 < CLEANUP_ATTEMPTS:
            time.sleep(CLEANUP_RETRY_SECONDS)
    return False


def join_phrases(items):
    """"a", "a and b", "a, b and c" - for naming leftovers in a sentence."""
    if len(items) == 1:
        return items[0]
    return ", ".join(items[:-1]) + " and " + items[-1]


def exec_cleanup(conn, host, state):
    """Tear down the temporary service and temp files, and say what (if anything) survived.

    Returns "ok", or a sentence naming each leftover and where it is. Clean-up used to be silent
    best effort, which could leave a service installed on a customer's server with nothing to say so.
    """
    left = []
    dce, scm, service = state["dce"], state["scm"], state["service"]

    if dce is not None and service is not None:
        if not remove_service(dce, service):
            left.append('the temporary Windows service "%s"' % state["token"])
        try:
            scmr.hRCloseServiceHandle(dce, service)
        except Exception:
            pass
    if dce is not None and scm is not None:
        try:
            scmr.hRCloseServiceHandle(dce, scm)
        except Exception:
            pass
    if dce is not None:
        try:
            dce.disconnect()
        except Exception:
            pass

    if state["batch_attempted"]:
        # Blank it first: a batch left behind with its command still in it is the leak that matters.
        blanked = blank_remote_file(conn, state["bat_rel"], state["batch_size"])
        if not remove_remote_file(conn, state["bat_rel"]):
            left.append(state["bat_win"] if blanked
                        else "%s (it still holds the command it ran)" % state["bat_win"])
        # The output file holds whatever the command printed, and nessuscli echoes back the arguments it was given,
        # linking key included - so it is blanked before it is deleted, like the batch, and a leftover says so.
        out_blanked = blank_existing_file(conn, state["out_rel"])
        if not remove_remote_file(conn, state["out_rel"]):
            left.append(state["out_win"] if out_blanked
                        else "%s (it may still hold what the command printed, which can include a credential)"
                        % state["out_win"])
        if not remove_remote_file(conn, state["rc_rel"]):
            left.append(state["rc_win"])

    if not left:
        return "ok"
    return ("Clean-up on %s did not finish: %s %s still there. Remove %s by hand."
            % (host, join_phrases(left), "is" if len(left) == 1 else "are",
               "it" if len(left) == 1 else "them"))


def run_exec(conn, host, port, cmd, chdir, wait_timeout, state):
    """Run cmd elevated as LocalSystem and return its exit code and output. Clean-up is the caller's."""
    # The command runs from a batch file so cmd.exe does its own parsing - no quoting puzzles here.
    # A space before the redirect is required: "echo %ERRORLEVEL%>f" makes cmd read it as "echo" with
    # the number redirecting a stream, and nothing is written. The last line deletes the batch itself,
    # once the exit code is safely in the .rc file, so the command line - which can carry a linking
    # key - does not outlive the run even if this helper loses the connection. It has to be the last
    # line: cmd.exe reads the file as it goes and cannot read on past its own deletion. CRLF because
    # it is a Windows batch file.
    lines = ["@echo off"]
    if chdir:
        lines.append('cd /d "%s"' % chdir)
    lines.append(cmd)
    lines.append('echo %%ERRORLEVEL%% > "%s"' % state["rc_win"])
    lines.append('del "%~f0"')
    # cmd.exe reads a batch file in the console's OEM code page, not UTF-8, so a non-ASCII name would
    # reach it as mojibake and fail with "The system cannot find the path specified". Say so up front,
    # before anything is written to the host.
    try:
        batch = ("\r\n".join(lines) + "\r\n").encode("ascii")
    except UnicodeEncodeError:
        raise Handled("The folder or file name for this step has characters other than plain English "
                      "letters, digits and punctuation, which a Windows batch file cannot carry "
                      "reliably. Use a name made of plain characters only.")

    # Marked before the write, not after: a putFile that fails half way still leaves a file to remove.
    state["batch_size"] = len(batch)
    state["batch_attempted"] = True
    conn.putFile("C$", state["bat_rel"], io.BytesIO(batch).read)

    binary_path = "%%COMSPEC%% /Q /C %s > %s 2>&1" % (state["bat_win"], state["out_win"])

    state["dce"], state["scm"] = open_scm(conn, host, port)
    state["service"] = scmr.hRCreateServiceW(
        state["dce"], state["scm"], state["token"], state["token"],
        lpBinaryPathName=binary_path,
        dwStartType=scmr.SERVICE_DEMAND_START,
    )["lpServiceHandle"]

    try:
        scmr.hRStartServiceW(state["dce"], state["service"])
    except scmr.DCERPCSessionError as e:
        # cmd.exe cannot be a real service, so it always times out (1053) on start. Anything else
        # is a genuine failure. The command line is never echoed - it can carry a linking key.
        if e.get_error_code() != ERROR_SERVICE_REQUEST_TIMEOUT:
            raise Handled("The install helper could not be started on %s (service error %d)."
                          % (host, e.get_error_code()))

    deadline = time.time() + max(wait_timeout, 1)
    rc_bytes = None
    while time.time() < deadline:
        if path_exists(conn, "C$", state["rc_rel"]):
            data = read_remote(conn, "C$", state["rc_rel"])
            if data.strip():
                rc_bytes = data
                break
        time.sleep(2)

    if rc_bytes is None:
        raise Handled("The command did not finish within %d seconds on %s." % (wait_timeout, host))

    out_rel = state["out_rel"]
    try:
        out_bytes = read_remote(conn, "C$", out_rel) if path_exists(conn, "C$", out_rel) else b""
    except Exception:
        # The command has finished and its exit code is known. Failing to read what it printed must
        # not turn a good install into a reported failure.
        out_bytes = b""
    truncated = len(out_bytes) > OUTPUT_CAP
    output = out_bytes[:OUTPUT_CAP].decode("utf-8", errors="replace")
    try:
        rc = int(rc_bytes.decode("utf-8", errors="replace").split()[0])
    except (ValueError, IndexError):
        rc = -1
    return {"ok": True, "rc": rc, "output": output, "truncated": truncated}


def unexpected_sentence(e, host):
    """A full sentence for an error nobody planned for. The class name stays, as detail, for the log."""
    return ("The step stopped on %s because of an unexpected error (%s: %s)."
            % (host, type(e).__name__, e))


def do_exec(conn, host, port, cmd, chdir, wait_timeout):
    """Run one command elevated, then clean up and report whether the clean-up succeeded.

    Success and failure both carry "cleanup", so the playbook can show a leftover either way.
    """
    token = "invt" + binascii.hexlify(os.urandom(4)).decode("ascii")
    temp_rel = "Windows\\Temp"
    state = {
        "token": token,
        "dce": None, "scm": None, "service": None,
        "batch_attempted": False, "batch_size": 0,
        "bat_rel": temp_rel + "\\" + token + ".bat",
        "out_rel": temp_rel + "\\" + token + ".out",
        "rc_rel": temp_rel + "\\" + token + ".rc",
        "bat_win": "C:\\Windows\\Temp\\" + token + ".bat",
        "out_win": "C:\\Windows\\Temp\\" + token + ".out",
        "rc_win": "C:\\Windows\\Temp\\" + token + ".rc",
    }
    try:
        result = run_exec(conn, host, port, cmd, chdir, wait_timeout, state)
    except Exception as e:
        # Every exit from here is a Handled carrying the clean-up report, so main() cannot emit a
        # failure that says nothing about the service and files this run may have left on the host.
        cleanup = exec_cleanup(conn, host, state)
        if isinstance(e, Handled):
            raise Handled(str(e), {"cleanup": cleanup})
        if isinstance(e, SessionError):
            raise Handled(session_error_sentence(e, host), {"cleanup": cleanup})
        if isinstance(e, scmr.DCERPCSessionError):
            raise Handled(scm_error_sentence(e, host), {"cleanup": cleanup})
        raise Handled(unexpected_sentence(e, host), {"cleanup": cleanup})
    result["cleanup"] = exec_cleanup(conn, host, state)
    return result


def do_service(conn, host, port, name):
    """Report a service's state. name is one service name, or a list of candidates tried in order and
    the first that exists answers - with "index" saying which, so a caller that watches two names (the
    ManageEngine agent ships under either) polls both in the same call instead of one after the other.
    """
    names = [name] if isinstance(name, str) else list(name)
    dce = scm = None

    def answer(state, key, index):
        result = {"ok": True, "state": SERVICE_STATE_NAMES.get(state, "notfound"), "name": key}
        if len(names) > 1:
            result["index"] = index
        return result

    try:
        dce, scm = open_scm(conn, host, port)

        # Open by exact service (key) name first - cheap. Only enumerate if none of them is that.
        for index, candidate in enumerate(names):
            try:
                handle = scmr.hROpenServiceW(dce, scm, candidate, scmr.SERVICE_QUERY_STATUS)["lpServiceHandle"]
                state = scmr.hRQueryServiceStatus(dce, handle)["lpServiceStatus"]["dwCurrentState"]
                scmr.hRCloseServiceHandle(dce, handle)
                return answer(state, candidate, index)
            except scmr.DCERPCSessionError as e:
                if e.get_error_code() != ERROR_SERVICE_DOES_NOT_EXIST:
                    raise

        # The agents are usually looked up by DISPLAY name ("ManageEngine UEMS - Agent"), which
        # ROpenServiceW does not accept, so the whole list is walked, once for every candidate.
        # hREnumServicesStatusW takes the SCM handle as its second argument - without it this is a
        # TypeError, not a lookup. The handle opened above already carries SC_MANAGER_ENUMERATE_SERVICE.
        records = list(scmr.hREnumServicesStatusW(dce, scm))
        for index, candidate in enumerate(names):
            target = candidate.lower()
            for record in records:
                display = (record["lpDisplayName"] or "").rstrip("\x00")
                key = (record["lpServiceName"] or "").rstrip("\x00")
                if display.lower() == target or key.lower() == target:
                    return answer(record["ServiceStatus"]["dwCurrentState"], key, index)
        return {"ok": True, "state": "notfound", "name": names[0]}
    except scmr.DCERPCSessionError as e:
        raise Handled(scm_error_sentence(e, host))
    finally:
        if dce is not None and scm is not None:
            try:
                scmr.hRCloseServiceHandle(dce, scm)
            except Exception:
                pass
        if dce is not None:
            try:
                dce.disconnect()
            except Exception:
                pass


def share_of(args):
    """The admin share a step is about: the drive of its folder or file, C$ for everything else."""
    try:
        if args.command in ("mkdir", "upload"):
            return split_share_path(args.dir)[0]
        if args.command == "stat":
            return split_share_path(args.path)[0]
    except Handled:
        pass
    return "C$"


def dispatch(args, password, command):
    conn = connect(args, password)
    try:
        if args.command == "mkdir":
            return do_mkdir(conn, args.dir)
        if args.command == "upload":
            return do_upload(conn, args.dir, args.src)
        if args.command == "stat":
            return do_stat(conn, args.path)
        if args.command == "exec":
            wait = args.cmd_timeout if args.cmd_timeout is not None else args.timeout
            return do_exec(conn, args.host, args.port, command, args.chdir, wait)
        if args.command == "service":
            return do_service(conn, args.host, args.port, args.name)
        raise Handled("Unknown command %r." % args.command)
    except SessionError as e:
        raise Handled(session_error_sentence(e, args.host, share_of(args)))
    finally:
        try:
            conn.close()
        except Exception:
            pass


class UsageError(Exception):
    """The helper was called wrongly. Its message is fixed text: it never contains an argument value."""


class QuietParser(argparse.ArgumentParser):
    """argparse prints "unrecognized arguments: ..." with the VALUES it did not understand, and a value
    can be a linking key; the playbook then shows this helper's stderr to the user. So argparse's own
    message is never used - a fixed sentence is raised instead, and main() prints it as JSON."""

    def error(self, message):
        raise UsageError("The SMB helper was called with arguments it does not accept. The install "
                         "playbook and the helper are out of step; this is a fault in the tool, not "
                         "in the asset.")


def parse_args(argv):
    parser = QuietParser(description="Deploy an agent to a Windows host over SMB.")
    parser.add_argument("--host", required=True)
    parser.add_argument("--user", required=True)
    parser.add_argument("--domain", default="")
    parser.add_argument("--port", type=int, default=445)
    parser.add_argument("--timeout", type=int, default=120, help="SMB connection timeout in seconds")
    parser.add_argument("--password-file",
                        help="file on this server holding the password; it wins over the "
                             "WIN_DEPLOY_PASSWORD environment variable")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("mkdir", help="create a folder (and every missing parent)")
    p.add_argument("--dir", required=True)

    p = sub.add_parser("upload", help="copy a local file into a remote folder")
    p.add_argument("--dir", required=True)
    p.add_argument("--src", required=True)

    p = sub.add_parser("stat", help="report whether a remote file exists and its size")
    p.add_argument("--path", required=True)

    p = sub.add_parser("exec", help="run a command elevated as LocalSystem")
    p.add_argument("--cmd", help="the command line to run; it is visible in this server's process "
                                 "list, so use --cmd-file when it carries a secret")
    p.add_argument("--cmd-file", help="file on this server holding the command line to run")
    p.add_argument("--chdir")
    p.add_argument("--timeout", dest="cmd_timeout", type=int, default=None,
                   help="how long to wait for the command, in seconds")

    p = sub.add_parser("service", help="report a Windows service's state")
    p.add_argument("--name", required=True, action="append",
                   help="the service's name or display name; give it more than once to try several "
                        "in order - the first that exists answers")

    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        raise UsageError("The port must be between 1 and 65535.")
    if args.command == "exec" and bool(args.cmd) == bool(args.cmd_file):
        raise UsageError("The exec step needs exactly one of a command and a command file.")

    # Split DOMAIN\\user or user@domain when --domain was not given on its own.
    if not args.domain and args.user:
        if "\\" in args.user:
            args.domain, args.user = args.user.split("\\", 1)
        elif "@" in args.user:
            args.user, args.domain = args.user.split("@", 1)
    return args


def main(argv):
    try:
        args = parse_args(argv)
    except UsageError as e:
        # Still one JSON object and exit 0, like every other handled failure.
        print(json.dumps({"ok": False, "error": str(e)}))
        return
    password = os.environ.get("WIN_DEPLOY_PASSWORD", "")
    command = getattr(args, "cmd", None)
    # Scrub with what is known now, in case reading a secret file is itself what fails.
    scrub = make_scrubber(password, command)
    try:
        if args.password_file:
            password = read_secret_file(args.password_file, "password")
        if getattr(args, "cmd_file", None):
            command = read_secret_file(args.cmd_file, "command")
        scrub = make_scrubber(password, command)
        if args.command == "exec" and not (command or "").strip():
            raise Handled("No command was given to run on the host.")
        emit(dispatch(args, password, command), scrub)
    except Handled as e:
        payload = {"ok": False, "error": str(e)}
        for key, value in e.extra.items():
            if key not in payload:
                payload[key] = value
        emit(payload, scrub)
    except SessionError as e:
        emit({"ok": False, "error": session_error_sentence(e, args.host)}, scrub)
    except Exception as e:  # handled failure: reported as JSON so the playbook can show it, exit 0
        emit({"ok": False, "error": unexpected_sentence(e, args.host)}, scrub)


if __name__ == "__main__":
    main(sys.argv[1:])
