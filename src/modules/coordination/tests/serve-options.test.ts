/** @fileoverview What `mandem serve` flags and environment mean: Herdr on by default with no pane, a named consumer, and the unnamed one unchanged. */
import { describe, expect, it } from "vitest";
import { consumerDatabasePath, serveOptions } from "../infrastructure/serve-options";

const env = { XDG_STATE_HOME: "/state", HOME: "/home/u" };

describe("serve options", () => {
  it("an unnamed service is the existing consumer's: its database and port, and Herdr on without any pane variable", () => {
    expect(serveOptions([], {})).toMatchObject({ herdr: {} });
    expect(serveOptions(["--port", "8123", "--db", "/x/c.sqlite"], {})).toMatchObject({ port: 8123, databasePath: "/x/c.sqlite" });
    const options = serveOptions([], {});
    expect(options.databasePath).toBeUndefined();
    expect(options.port).toBeUndefined();
    expect(options.herdr).not.toHaveProperty("consumer");
  });

  it("inside a pane the parent pane is still passed, for the older pane launch", () => {
    expect(serveOptions([], { HERDR_PANE_ID: "w1:p2", HERDR_ENV: "1" }).herdr).toMatchObject({ parentPaneId: "w1:p2" });
  });

  it("--no-herdr switches Herdr off, and cannot be combined with a command or socket", () => {
    expect(serveOptions(["--no-herdr"], {}).herdr).toBe(false);
    expect(() => serveOptions(["--no-herdr", "--herdr-command", "/bin/herdr"], {})).toThrow(/--no-herdr/u);
    expect(() => serveOptions(["--no-herdr", "--herdr-socket", "/s.sock"], {})).toThrow(/--no-herdr/u);
  });

  it("the command comes from the flag, then HERDR_BIN_PATH, and the socket from its flag", () => {
    expect(serveOptions(["--herdr-command", "/opt/herdr", "--herdr-socket", "/run/h.sock"], { HERDR_BIN_PATH: "/other" }).herdr).toMatchObject({ command: "/opt/herdr", socketPath: "/run/h.sock" });
    expect(serveOptions([], { HERDR_BIN_PATH: "/other/herdr" }).herdr).toMatchObject({ command: "/other/herdr" });
  });

  it("a named consumer needs a port, has its own database, and labels its panes with its name", () => {
    expect(() => serveOptions(["--consumer", "alpha"], env)).toThrow(/--port is required with --consumer/u);
    const options = serveOptions(["--consumer", "alpha", "--port", "8201"], env);
    expect(options).toMatchObject({ port: 8201, databasePath: "/state/mandem/consumers/alpha/coordination.sqlite", herdr: { consumer: "alpha" } });
    expect(consumerDatabasePath("alpha", { HOME: "/home/u" })).toBe("/home/u/.local/state/mandem/consumers/alpha/coordination.sqlite");
    expect(() => serveOptions(["--consumer", "Bad Name", "--port", "8201"], env)).toThrow(/consumer name/u);
  });

  it("an empty or malformed port is refused, not read as a random port", () => {
    for (const port of ["", " ", "12a", "-1", "65536", "1.5"]) expect(() => serveOptions(["--consumer", "a", "--port", port], env), JSON.stringify(port)).toThrow(/--port must be a whole number/u);
    expect(serveOptions(["--port", "0"], env)).toMatchObject({ port: 0 });
  });

  it("a consumer's port must be a whole number, and never the existing consumer's by accident", () => {
    expect(() => serveOptions(["--consumer", "alpha", "--port", "abc"], env)).toThrow(/port/u);
    expect(() => serveOptions(["--consumer", "alpha", "--port", "8991"], env)).toThrow(/8991.*existing consumer/u);
  });

  it("the launch, review, slot and repair config paths pass through", () => {
    expect(serveOptions(["--launch-config", "/l.json", "--review-config", "/r.json", "--slot-config", "/s.json", "--repair-config", "/p.json"], {}))
      .toMatchObject({ launchConfigPath: "/l.json", reviewConfigPath: "/r.json", slotConfigPath: "/s.json", repairConfigPath: "/p.json" });
  });
});
