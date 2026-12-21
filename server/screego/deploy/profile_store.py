import json
import os
import re
import tempfile
import threading
import unicodedata
from contextlib import contextmanager


USERNAME_RE = re.compile(r"^[a-zA-Z0-9_-]{2,20}$")
MAX_PROFILE_NAME_LENGTH = 64
_thread_lock = threading.RLock()


class ProfileError(ValueError):
    pass


@contextmanager
def _locked(path):
    lock_path = path + ".lock"
    with _thread_lock:
        with open(lock_path, "a+b") as lock_file:
            if hasattr(os, "fchmod"):
                os.fchmod(lock_file.fileno(), 0o600)
            if os.name == "nt":
                import msvcrt

                lock_file.seek(0, os.SEEK_END)
                if lock_file.tell() == 0:
                    lock_file.write(b"\0")
                    lock_file.flush()
                lock_file.seek(0)
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_LOCK, 1)
                unlock = lambda: msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
                unlock = lambda: fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
            try:
                yield
            finally:
                unlock()


def _profile_path(directory, username):
    if not isinstance(username, str) or not USERNAME_RE.fullmatch(username):
        raise ProfileError("invalid account")
    return os.path.join(directory, username + ".json")


def _validate_name(value, field):
    if not isinstance(value, str):
        raise ProfileError(field + "必须是字符串")
    value = value.strip()
    if not value:
        raise ProfileError(field + "不能为空")
    if len(value) > MAX_PROFILE_NAME_LENGTH:
        raise ProfileError(field + "最多64个字符")
    if any(unicodedata.category(char) in ("Cc", "Cs") for char in value):
        raise ProfileError(field + "不能包含控制字符")
    return value


_UNSET = object()


def _read_saved_profile(path, username):
    try:
        with open(path, "r", encoding="utf-8") as profile_file:
            data = json.load(profile_file)
    except (FileNotFoundError, UnicodeError, json.JSONDecodeError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    if not data.get("version"):
        # The previous release used the account as both defaults and saved both fields at once.
        data = {key: value for key, value in data.items() if value != username}
    display_name = data.get("displayName")
    if data.get("version") == 1 and display_name == "成员":
        # Version 1 could save the default just by changing the room name.
        display_name = None
    try:
        display_name = validate_display_name(display_name)
    except ProfileError:
        display_name = username
    try:
        room_name = _normalize_room_name(data.get("roomName"))
    except ProfileError:
        room_name = None
    return {"displayName": display_name, "roomName": room_name}


def validate_display_name(value):
    return _validate_name(value, "用户名")


def _normalize_room_name(value):
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    return _validate_name(value, "房间名")


def _present_profile(profile):
    return {
        "displayName": profile["displayName"],
        "roomName": profile["roomName"] or profile["displayName"],
        "customRoomName": profile["roomName"],
    }


def read_profile(directory, username):
    return _present_profile(_read_saved_profile(_profile_path(directory, username), username))


def write_profile(directory, username, display_name=_UNSET, room_name=_UNSET):
    path = _profile_path(directory, username)
    changes = {}
    if display_name is not _UNSET:
        changes["displayName"] = validate_display_name(display_name)
    if room_name is not _UNSET:
        changes["roomName"] = _normalize_room_name(room_name)
    if not changes:
        raise ProfileError("没有可保存的修改")
    os.makedirs(directory, mode=0o700, exist_ok=True)
    with _locked(path):
        profile = _read_saved_profile(path, username)
        profile.update(changes)
        _write_profile(path, dict(profile, version=2))
    return _present_profile(profile)


def _write_profile(path, profile):
    directory = os.path.dirname(path)
    encoded = (json.dumps(profile, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    file_descriptor = None
    temp_path = None
    try:
        file_descriptor, temp_path = tempfile.mkstemp(
            dir=directory, prefix="." + os.path.basename(path) + ".", suffix=".tmp"
        )
        if hasattr(os, "fchmod"):
            os.fchmod(file_descriptor, 0o600)
        with os.fdopen(file_descriptor, "wb") as profile_file:
            file_descriptor = None
            profile_file.write(encoded)
            profile_file.flush()
            os.fsync(profile_file.fileno())
        if not hasattr(os, "fchmod"):
            os.chmod(temp_path, 0o600)
        os.replace(temp_path, path)
        temp_path = None
    except OSError as error:
        raise ProfileError("资料保存失败") from error
    finally:
        if file_descriptor is not None:
            os.close(file_descriptor)
        if temp_path:
            try:
                os.unlink(temp_path)
            except OSError:
                pass
