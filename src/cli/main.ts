/** @fileoverview Thin Mandem command-line presentation root. */
import { runtimeVersion } from "@/modules/runtime";
import { coordinationHelp, runCoordinationCommand, runServiceCli, serveOptions, serviceHelp, startCoordinationServer } from "@/modules/coordination";

const args = Bun.argv.slice(2);
try {
  if (args[0] === "--version") console.log(runtimeVersion("mandem"));
  else if (args[0] === "--help" || args.length === 0) console.log(`mandem: --version | --help\n${coordinationHelp}\n${serviceHelp}`);
  else if (args[0] === "service") process.exitCode = await runServiceCli(args.slice(1));
  else if (args[0] === "serve") {
    const service = startCoordinationServer(serveOptions(args.slice(1)));
    console.log(`mandem: coordination service listening on ${service.url}`);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void service.stop().then(() => process.exit(0)); });
  } else console.log(JSON.stringify(await runCoordinationCommand(args)));
} catch (error) {
  console.error(`mandem: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
