/** @fileoverview The pure parts of the service installer: layout, quoting, the unit text, the flags a unit names, and the command line. */
import { describe, expect, it } from "vitest";
import { consumerDatabasePath } from "../infrastructure/serve-options";
import { execStartWords, quoteArg, serviceLayout, servicePort, splitWords, systemctlArgs, unitFlags, unitText, versionFolderName, versionFromOutput } from "../domain/service-layout";

const env = { HOME: "/home/u", XDG_DATA_HOME: "/data", XDG_STATE_HOME: "/state", XDG_CONFIG_HOME: "/config" };

describe("service layout", () => {
  it("puts versions in one shared folder, and current, state, backups, config and the unit under the consumer's name", () => {
    expect(serviceLayout(env, "alpha")).toMatchObject({
      unitName: "mandem-alpha.service", unitFile: "/config/systemd/user/mandem-alpha.service", versions: "/data/mandem/versions", current: "/data/mandem/consumers/alpha/current",
      database: "/state/mandem/consumers/alpha/coordination.sqlite", backups: "/state/mandem/consumers/alpha/backups", launchFile: "/config/mandem/consumers/alpha/launch.json",
      journalCommand: "journalctl --user -u mandem-alpha.service",
    });
    expect(serviceLayout({ HOME: "/home/u" }, "alpha").versions).toBe("/home/u/.local/share/mandem/versions");
    expect(() => serviceLayout({}, "alpha")).toThrow(/HOME/u);
    expect(() => serviceLayout(env, "Bad Name")).toThrow(/consumer name/u);
  });

  it("agrees with the database path that `mandem serve --consumer` chooses", () => {
    expect(serviceLayout(env, "alpha").database).toBe(consumerDatabasePath("alpha", env));
  });

  it("accepts a whole port from 1 to 65535 and never 8991", () => {
    expect(servicePort("8201")).toBe(8201);
    for (const bad of [undefined, "", "0", "65536", "12a", "-1", "8991"]) expect(() => servicePort(bad), String(bad)).toThrow();
  });

  it("names a version folder by the version and the start of the server's hash", () => {
    expect(versionFolderName("0.1.0", "abcdef0123456789")).toBe("0.1.0-abcdef012345");
    expect(() => versionFolderName("../x", "ab")).toThrow(/cannot name a folder/u);
    expect(versionFromOutput("mandem-server 0.1.0\n")).toBe("0.1.0");
    expect(() => versionFromOutput("garbage")).toThrow(/holds no version/u);
  });
});

describe("the unit", () => {
  const words = { name: "alpha", port: 8201, current: "/data/mandem/consumers/alpha/current", herdr: { command: "/bin/herdr", socket: "/run/h.sock" }, launchFile: "/config/mandem/consumers/alpha/launch.json" };

  it("has an absolute ExecStart through current with the consumer, port, Herdr command and socket, and the launch file", () => {
    expect(execStartWords(words)).toEqual(["/data/mandem/consumers/alpha/current/mandem-server", "serve", "--consumer", "alpha", "--port", "8201", "--herdr-command", "/bin/herdr", "--herdr-socket", "/run/h.sock", "--launch-config", "/config/mandem/consumers/alpha/launch.json"]);
    const text = unitText(words);
    for (const line of ["Restart=on-failure", "RestartSec=5", "UMask=0077", "WantedBy=default.target", "Type=simple"]) expect(text).toContain(line);
    expect(unitText({ ...words, herdr: "none" })).toContain("--no-herdr");
    expect(unitText({ name: "a", port: 1, current: "/c", herdr: "none" })).not.toContain("--launch-config");
  });

  it("quotes only what systemd needs quoted, and reads its own quoting back", () => {
    expect(quoteArg("/plain/path-1.2")).toBe("/plain/path-1.2");
    for (const hard of ["/with space/x", "a\"b", "100%", "$HOME", "back\\slash", "x y%z$w\"q"]) expect(splitWords(quoteArg(hard)), hard).toEqual([hard]);
    expect(splitWords("a \"b c\" d")).toEqual(["a", "b c", "d"]);
  });

  it("reads the port, consumer, database and launch file a unit names, whoever wrote it", () => {
    expect(unitFlags(unitText(words))).toEqual({ noHerdr: false, consumer: "alpha", port: 8201, launchFile: "/config/mandem/consumers/alpha/launch.json" });
    expect(unitFlags("[Service]\nExecStart=/x/mandem serve --db \"/a b/c.sqlite\" --port 9000 --no-herdr\n")).toEqual({ noHerdr: true, port: 9000, database: "/a b/c.sqlite" });
    expect(unitFlags("[Service]\nRestart=always\n")).toBeUndefined();
  });

  it("prints a systemctl command exactly as it runs", () => {
    expect(systemctlArgs({ kind: "daemon-reload" })).toEqual(["--user", "daemon-reload"]);
    expect(systemctlArgs({ kind: "enable-now", unit: "u.service" })).toEqual(["--user", "enable", "--now", "u.service"]);
    expect(systemctlArgs({ kind: "disable-now", unit: "u.service" })).toEqual(["--user", "disable", "--now", "u.service"]);
    expect(systemctlArgs({ kind: "restart", unit: "u.service" })).toEqual(["--user", "restart", "u.service"]);
    expect(systemctlArgs({ kind: "stop", unit: "u.service" })).toEqual(["--user", "stop", "u.service"]);
  });
});
