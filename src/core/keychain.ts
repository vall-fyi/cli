// The session (a long-lived refresh token) in the OS keychain: macOS Keychain (`security`), Linux Secret Service
// (`secret-tool`, GNOME Keyring / KWallet). Elsewhere, or when that isn't usable (no D-Bus session on a server, Windows for
// now), a 0600 file in the config dir. VALL_KEYRING=0 forces the file.
import { readJson, writeJson } from "./config";
import { run, which } from "./sys";

const SERVICE = "vall.fyi", ACCOUNT = "cli-session";
const backend = () => {
  if (process.env.VALL_KEYRING === "0") return null;
  if (process.platform === "darwin" && which("security")) return "mac";
  if (process.platform === "linux" && which("secret-tool") && process.env.DBUS_SESSION_BUS_ADDRESS) return "linux";
  return null;
};

/** Stores the secret; returns where it went. */
export function save(secret: string): "keychain" | "file" {
  const b = backend();
  // over stdin first: as an argument the secret shows in the process list for a moment. -i has no useful exit code, so it is read back.
  if (b === "mac" && /^[\w.~+/=:-]+$/.test(secret)) {
    run(["security", "-i"], `add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -l "vAll CLI" -w "${secret}"\n`);
    if (run(["security", "find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"]).out.trim() === secret) return clearFile(), "keychain";
  }
  if (b === "mac" && run(["security", "add-generic-password", "-U", "-s", SERVICE, "-a", ACCOUNT, "-l", "vAll CLI", "-w", secret]).ok) return clearFile(), "keychain";
  if (b === "linux" && run(["secret-tool", "store", "--label=vAll CLI", "service", SERVICE, "account", ACCOUNT], secret).ok) return clearFile(), "keychain";
  writeJson("credentials.json", { session: secret });
  return "file";
}
export function load(store: "keychain" | "file" | undefined): string | null {
  if (store === "keychain") {
    const b = backend();
    const r = b === "mac" ? run(["security", "find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"])
      : b === "linux" ? run(["secret-tool", "lookup", "service", SERVICE, "account", ACCOUNT]) : { ok: false, out: "" };
    if (r.ok && r.out.trim()) return r.out.trim();
  }
  return readJson<{ session?: string }>("credentials.json", {}).session ?? null;
}
export function remove() {
  const b = backend();
  if (b === "mac") run(["security", "delete-generic-password", "-s", SERVICE, "-a", ACCOUNT]);
  if (b === "linux") run(["secret-tool", "clear", "service", SERVICE, "account", ACCOUNT]);
  clearFile();
}
function clearFile() { if (readJson<{ session?: string }>("credentials.json", {}).session) writeJson("credentials.json", {}); }
