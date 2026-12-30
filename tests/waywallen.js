// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { watchWaywallen } from "../utils/waywallen.js";

const name = "org.waywallen.waywallen.Daemon";
const path = "/org/waywallen/waywallen/Daemon";
const iface = `${name}1`;
let id = "1";
const service = Gio.DBusExportedObject.wrapJSObject(
  `<node><interface name="${iface}">
    <property name="CurrentWallpaperId" type="s" access="read"/>
    <signal name="Ready"/>
  </interface></node>`,
  { get CurrentWallpaperId() { return id; } },
);
const bus = Gio.DBus.session;
const settings = new Gio.Settings({ schema_id: "org.gnome.shell.extensions.chromaleon" });
let next;
let event = new Promise(resolve => { next = resolve; });
const stop = watchWaywallen(settings, uri => next(uri));
async function takeEvent() {
  const uri = await event;
  event = new Promise(resolve => { next = resolve; });
  return uri;
}
async function expect(filename) {
  const uri = await takeEvent();
  const expected = filename
    ? Gio.File.new_for_path(`${GLib.get_home_dir()}/${filename}`).get_uri()
    : null;
  if (uri !== expected) throw Error(`Expected ${expected}, got ${uri}`);
}

await expect(null); // Disabled by default.
settings.set_boolean("use-waywallen", true);
await expect(null); // No daemon on this bus.
service.export(bus, path);
const owner = Gio.bus_own_name_on_connection(bus, name, Gio.BusNameOwnerFlags.NONE, null, null);
await expect("image.png");
id = "2";
service.emit_property_changed("CurrentWallpaperId", new GLib.Variant("s", id));
await expect("preview.gif");
GLib.unlink(`${GLib.get_home_dir()}/image.png`);
id = "1";
service.emit_signal("Ready", null);
await expect(null); // Unavailable source falls back.
GLib.file_set_contents(`${GLib.get_home_dir()}/image.png`, "");
service.emit_signal("Ready", null);
await expect("image.png"); // Retry the same ID.
id = "4";
service.emit_signal("Ready", null);
await expect("preview.gif");
if (GLib.file_test(`${GLib.get_home_dir()}/movie.mp4`, GLib.FileTest.IS_REGULAR)) {
  id = "3";
  service.emit_signal("Ready", null);
  const frame = Gio.File.new_for_uri(await takeEvent());
  if (!frame.get_path().startsWith(`${GLib.get_user_cache_dir()}/chromaleon/waywallen/`) ||
      !frame.query_exists(null))
    throw Error("Expected a cached video frame");
}
Gio.bus_unown_name(owner);
await expect(null);
stop();
service.unexport();
print("Waywallen integration checks passed");
