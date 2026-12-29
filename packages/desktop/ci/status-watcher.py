"""A minimal StatusNotifierWatcher for CI: it records every item registered."""
import sys

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

DBusGMainLoop(set_as_default=True)
LOG = sys.argv[1]
IFACE = "org.kde.StatusNotifierWatcher"
items = []


class Watcher(dbus.service.Object):
    @dbus.service.method(IFACE, in_signature="s")
    def RegisterStatusNotifierItem(self, item):
        items.append(str(item))
        with open(LOG, "a") as out:
            out.write(f"{item}\n")
        self.StatusNotifierItemRegistered(str(item))

    @dbus.service.method(IFACE, in_signature="s")
    def RegisterStatusNotifierHost(self, host):
        pass

    @dbus.service.signal(IFACE, signature="s")
    def StatusNotifierItemRegistered(self, item):
        pass

    def values(self):
        return {
            "RegisteredStatusNotifierItems": dbus.Array(items, signature="s"),
            "IsStatusNotifierHostRegistered": dbus.Boolean(True),
            "ProtocolVersion": dbus.Int32(0),
        }

    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature="ss", out_signature="v")
    def Get(self, interface, name):
        return self.values()[name]

    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        return self.values()


bus = dbus.SessionBus()
name = dbus.service.BusName(IFACE, bus)
Watcher(bus, "/StatusNotifierWatcher")
GLib.MainLoop().run()
