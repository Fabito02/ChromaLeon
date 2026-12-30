// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { isCancelledError } from "./cancellation.js";

const NAME = "org.waywallen.waywallen.Daemon";
const PATH = "/org/waywallen/waywallen/Daemon";
const IFACE = `${NAME}1`;

function currentId(bus, owner, cancellable) {
  return new Promise((resolve, reject) => {
    bus.call(owner, PATH, "org.freedesktop.DBus.Properties", "Get",
      new GLib.Variant("(ss)", [IFACE, "CurrentWallpaperId"]),
      new GLib.VariantType("(v)"), Gio.DBusCallFlags.NO_AUTO_START, 2000,
      cancellable, (connection, result) => {
        try {
          resolve(connection.call_finish(result).deepUnpack()[0].deepUnpack());
        } catch (e) {
          reject(e);
        }
      });
  });
}

async function run(argv, cancellable) {
  const process = Gio.Subprocess.new(argv,
    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
  const cancelId = cancellable.connect(() => process.force_exit());
  try {
    return await new Promise((resolve, reject) => {
      process.communicate_utf8_async(null, cancellable, (source, result) => {
        try {
          const [, stdout] = source.communicate_utf8_finish(result);
          resolve(source.get_successful() ? stdout : null);
        } catch (e) {
          reject(e);
        }
      });
    });
  } finally {
    if (cancelId) cancellable.disconnect(cancelId);
  }
}

function libraryPath(library, item) {
  if (!item) return null;
  return Gio.File.new_for_path(library).resolve_relative_path(item).get_path();
}

async function videoFrame(path, cancellable) {
  const file = Gio.File.new_for_path(path);
  const info = file.query_info("time::modified,time::modified-usec",
    Gio.FileQueryInfoFlags.NONE, cancellable);
  const key = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256,
    `${path}:${info.get_attribute_uint64("time::modified")}:${info.get_attribute_uint32("time::modified-usec")}`, -1);
  const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), "chromaleon", "waywallen"]);
  GLib.mkdir_with_parents(dir, 0o700);
  const frame = `${dir}/${key}.png`;
  if (GLib.file_test(frame, GLib.FileTest.IS_REGULAR)) return frame;

  // Preferences and Shell can request the same frame concurrently. Publish
  // only a completed PNG; a cancelled extraction cannot poison the cache.
  const temp = `${dir}/${GLib.uuid_string_random()}.png`;
  try {
    const commands = [
      ["ffmpegthumbnailer", "-i", path, "-o", temp, "-s", "512", "-t", "10%", "-c", "png"],
      ["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-ss", "1", "-i", path,
        "-frames:v", "1", "-vf", "scale=512:-1", temp],
    ];
    for (const argv of commands) {
      if (!GLib.find_program_in_path(argv[0])) continue;
      if (await run(argv, cancellable) !== null && GLib.rename(temp, frame) === 0)
        return frame;
    }
    return null;
  } finally {
    GLib.unlink(temp);
  }
}

async function resolveUri(id, cancellable) {
  if (!/^[1-9]\d*$/.test(id)) return null;
  const databases = [
    `${GLib.get_user_data_dir()}/waywallen/waywallen-v2.db`,
    `${GLib.get_home_dir()}/.var/app/org.waywallen.waywallen/data/waywallen/waywallen-v2.db`,
  ];
  const sql = `SELECT i.type, l.path AS library, i.path, i.preview_path
    FROM item i JOIN library l ON i.library_id = l.id WHERE i.id = ${id}`;
  for (const db of databases) {
    if (!GLib.file_test(db, GLib.FileTest.IS_REGULAR)) continue;
    const output = await run(["sqlite3", "-readonly", "-json", db, sql], cancellable);
    const row = output && JSON.parse(output)[0];
    if (!row) continue;
    const source = libraryPath(row.library, row.path);
    let path = null;
    if (source && GLib.file_test(source, GLib.FileTest.IS_REGULAR)) {
      if (row.type === "image") path = source;
      if (row.type === "video") path = await videoFrame(source, cancellable);
    }
    path ??= libraryPath(row.library, row.preview_path);
    if (path && GLib.file_test(path, GLib.FileTest.IS_REGULAR))
      return Gio.File.new_for_path(path).get_uri();
  }
  return null;
}

// Report URI changes, including loss of the daemon. A missed signal or a
// temporarily locked catalog is retried only while the daemon owns the name.
function watchDaemon(onChange) {
  let stopWatchingOwner = null;
  let lastUri;
  function publish(uri) {
    if (lastUri === uri) return;
    lastUri = uri;
    onChange(uri);
  }
  const watch = Gio.bus_watch_name(Gio.BusType.SESSION, NAME, Gio.BusNameWatcherFlags.NONE,
    (bus, _name, owner) => {
      const cancellable = new Gio.Cancellable();
      let resolvedId = null;
      let busy = false;
      let pending = false;
      async function refresh() {
        if (cancellable.is_cancelled()) return;
        if (busy) {
          pending = true;
          return;
        }
        busy = true;
        try {
          const id = await currentId(bus, owner, cancellable);
          if (id === resolvedId || cancellable.is_cancelled()) return;
          const uri = await resolveUri(id, cancellable);
          if (cancellable.is_cancelled()) return;
          resolvedId = uri ? id : null;
          publish(uri);
        } catch (e) {
          if (isCancelledError(e) || cancellable.is_cancelled()) return;
          resolvedId = null;
          publish(null);
        } finally {
          busy = false;
          if (pending) {
            pending = false;
            refresh();
          }
        }
      }
      const properties = bus.signal_subscribe(owner, "org.freedesktop.DBus.Properties",
        "PropertiesChanged", PATH, IFACE, Gio.DBusSignalFlags.NONE, () => refresh());
      const ready = bus.signal_subscribe(owner, IFACE, "Ready", PATH, null,
        Gio.DBusSignalFlags.NONE, () => refresh());
      const poll = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 15, () => {
        refresh();
        return GLib.SOURCE_CONTINUE;
      });
      stopWatchingOwner = () => {
        cancellable.cancel();
        GLib.Source.remove(poll);
        bus.signal_unsubscribe(properties);
        bus.signal_unsubscribe(ready);
      };
      refresh();
    }, () => {
      stopWatchingOwner?.();
      stopWatchingOwner = null;
      publish(null);
    });
  return () => {
    Gio.bus_unwatch_name(watch);
    stopWatchingOwner?.();
  };
}

export function watchWaywallen(settings, onChange) {
  let stop = null;
  function update() {
    stop?.();
    stop = null;
    if (settings.get_boolean("use-waywallen")) stop = watchDaemon(onChange);
    else onChange(null);
  }
  const signal = settings.connect("changed::use-waywallen", update);
  update();
  return () => {
    settings.disconnect(signal);
    stop?.();
  };
}
