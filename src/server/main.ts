/** @fileoverview Thin Mandem server command presentation root. */
import { runtimeVersion } from "@/modules/runtime";
import { runningBuild, serveOptions, startCoordinationServer } from "@/modules/coordination";
const args = Bun.argv.slice(2);
try {
  if (args[0] === "--version") console.log(runtimeVersion("mandem-server"));
  else if (args[0] === "--help" || args.length === 0) console.log("mandem-server: --version | --help | serve [--db PATH] [--port NUMBER] [--consumer NAME] [--launch-config PATH] [--review-config PATH] [--slot-config PATH] [--repair-config PATH] [--herdr-command PATH] [--herdr-socket PATH] [--no-herdr]");
  else if (args[0] === "serve") {
    const service = startCoordinationServer({ ...serveOptions(args.slice(1)), build: runningBuild(runtimeVersion("mandem-server")) });
    console.log(`mandem-server: listening on ${service.url}`);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void service.stop().then(() => process.exit(0)); });
  } else throw new Error("unknown argument");
} catch (error) { console.error(`mandem-server: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
