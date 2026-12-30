#!/usr/bin/env python3
"""Minimal Secret Service (libsecret / GNOME Keyring) helper for the AGY credential item.

Usage: keyring_helper.py lookup|store|clear
  lookup  -> prints the stored secret on stdout (exit 3 if not found)
  store   -> reads the secret from stdin and replaces the existing item in place
  clear   -> deletes the item

The AGY CLI keeps its Google OAuth token in the item service=gemini, username=antigravity.
"""
import sys
import dbus

SERVICE = "gemini"
USERNAME = "antigravity"
LABEL = "Password for 'antigravity' on 'gemini'"


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("lookup", "store", "clear"):
        print("usage: keyring_helper.py lookup|store|clear", file=sys.stderr)
        return 2
    action = sys.argv[1]

    bus = dbus.SessionBus()
    svc_obj = bus.get_object("org.freedesktop.secrets", "/org/freedesktop/secrets")
    svc = dbus.Interface(svc_obj, "org.freedesktop.Secret.Service")
    attrs = dbus.Dictionary({"service": SERVICE, "username": USERNAME}, signature="ss")
    unlocked, locked = svc.SearchItems(attrs)
    if locked:
        unlocked_now, _prompt = svc.Unlock(locked)
        unlocked = list(unlocked) + list(unlocked_now)
    items = list(unlocked)

    _out, session = svc.OpenSession("plain", dbus.String("", variant_level=1))

    if action == "lookup":
        if not items:
            return 3
        item = dbus.Interface(bus.get_object("org.freedesktop.secrets", items[0]), "org.freedesktop.Secret.Item")
        secret = item.GetSecret(session)
        sys.stdout.write(bytes(secret[2]).decode("utf-8"))
        return 0

    if action == "clear":
        for path in items:
            dbus.Interface(bus.get_object("org.freedesktop.secrets", path), "org.freedesktop.Secret.Item").Delete()
        return 0

    data = sys.stdin.read().strip().encode("utf-8")
    if not data:
        print("no secret on stdin", file=sys.stderr)
        return 2
    secret = dbus.Struct((session, dbus.ByteArray(b""), dbus.ByteArray(data), "text/plain"), signature="oayays")

    if items:
        # Update the existing item in place so its attributes/schema stay untouched.
        dbus.Interface(bus.get_object("org.freedesktop.secrets", items[0]), "org.freedesktop.Secret.Item").SetSecret(secret)
        return 0

    collection_path = svc.ReadAlias("default")
    collection = dbus.Interface(bus.get_object("org.freedesktop.secrets", collection_path), "org.freedesktop.Secret.Collection")
    full_attrs = dbus.Dictionary(
        {"service": SERVICE, "username": USERNAME, "xdg:schema": "org.freedesktop.Secret.Generic"}, signature="ss"
    )
    props = dbus.Dictionary(
        {
            "org.freedesktop.Secret.Item.Label": dbus.String(LABEL, variant_level=1),
            "org.freedesktop.Secret.Item.Attributes": dbus.Dictionary(full_attrs, signature="ss", variant_level=1),
        },
        signature="sv",
    )
    collection.CreateItem(props, secret, True)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
