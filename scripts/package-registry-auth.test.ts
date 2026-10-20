/** @fileoverview Prove local-home and CI environment authentication with synthetic loopback packages. */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);

describe("private package authentication configuration", () => {
  it("preserves home auth without NODE_AUTH_TOKEN and uses an ephemeral CI placeholder", async () => {
    const root = await mkdtemp(join(tmpdir(), "mandem-synthetic-registry-"));
    const packageRoot = join(root, "package");
    await mkdir(packageRoot);
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({
        name: "@twelveapart/auth-fixture",
        version: "1.0.0",
        files: ["index.js"],
      }),
    );
    await writeFile(
      join(packageRoot, "index.js"),
      "export const fixture = 73;\n",
    );
    // Bun prefers XDG config when present; HOME alone selects this owned login fixture.
    const setupEnvironment: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: root,
    };
    delete setupEnvironment.NODE_AUTH_TOKEN;
    await execute(
      "bun",
      ["pm", "pack", "--destination", root, "--ignore-scripts"],
      { cwd: packageRoot, env: setupEnvironment },
    );
    const archiveName = (await readdir(root)).find((path) =>
      path.endsWith(".tgz"),
    );
    expect(archiveName).toBeDefined();
    const archive = await readFile(join(root, archiveName ?? ""));
    const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
    const requests: Array<{
      path: string;
      authorized: boolean;
      marker: string;
    }> = [];
    let expectedMarker = "";
    let origin = "";
    const server = createServer((request, response) => {
      const path = request.url ?? "";
      const authorized =
        request.headers.authorization === `Bearer ${expectedMarker}`;
      requests.push({
        path,
        authorized,
        marker:
          request.headers.authorization === undefined
            ? "absent"
            : request.headers.authorization === "Bearer synthetic-home-marker"
              ? "home"
              : request.headers.authorization === "Bearer synthetic-ci-marker"
                ? "ci"
                : "unexpected",
      });
      if (!authorized) {
        response.writeHead(401);
        response.end("synthetic auth rejection");
        return;
      }
      if (path === "/archive.tgz") {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(archive);
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          name: "@twelveapart/auth-fixture",
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              name: "@twelveapart/auth-fixture",
              version: "1.0.0",
              dist: { tarball: `${origin}/archive.tgz`, integrity },
            },
          },
        }),
      );
    });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("loopback registry needs a TCP address");
      origin = `http://127.0.0.1:${address.port}`;
      const host = `127.0.0.1:${address.port}`;
      const projectConfig = await readFile(".npmrc", "utf8");
      const workflow = await readFile(
        ".github/workflows/repository-quality.yml",
        "utf8",
      );
      for (const mode of ["local-home", "ci-env"] as const) {
        requests.length = 0;
        expectedMarker =
          mode === "local-home"
            ? "synthetic-home-marker"
            : "synthetic-ci-marker";
        const home = join(root, mode, "home");
        const project = join(root, mode, "project");
        await mkdir(home, { recursive: true });
        await mkdir(project);
        await writeFile(
          join(home, ".npmrc"),
          `@twelveapart:registry=${origin}\n//${host}/:_authToken=synthetic-home-marker\n`,
        );
        await writeFile(
          join(project, "package.json"),
          JSON.stringify({
            private: true,
            dependencies: { "@twelveapart/auth-fixture": "1.0.0" },
          }),
        );
        await writeFile(
          join(project, ".npmrc"),
          projectConfig
            .replaceAll("https://npm.pkg.github.com", origin)
            .replaceAll("npm.pkg.github.com", host),
        );
        const environment: NodeJS.ProcessEnv = {
          ...setupEnvironment,
          HOME: home,
        };
        let append = "";
        if (mode === "ci-env") {
          environment.NODE_AUTH_TOKEN = expectedMarker;
          const line = workflow
            .split("\n")
            .find(
              (line) => line.includes("printf") && line.includes("_authToken"),
            );
          expect(line).toContain(
            "'//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}'",
          );
          append = `${line?.trim().replaceAll("npm.pkg.github.com", host)}\n`;
        }
        // A fresh cache forces both metadata and archive requests. This fixture has no product lock.
        const command = `${append}bun install --ignore-scripts --cache-dir ${JSON.stringify(join(root, mode, "cache"))}`;
        const result = await execute("sh", ["-c", command], {
          cwd: project,
          env: environment,
        }).then(
          () => 0,
          () => 1,
        );
        expect(
          requests.some(({ path }) => path !== "/archive.tgz"),
          mode,
        ).toBe(true);
        expect(
          requests.every(({ authorized }) => authorized),
          `${mode}: ${JSON.stringify(requests)}`,
        ).toBe(true);
        expect(result, mode).toBe(0);
        expect(
          requests.some(({ path }) => path === "/archive.tgz"),
          mode,
        ).toBe(true);
        expect(
          await readFile(
            join(project, "node_modules/@twelveapart/auth-fixture/index.js"),
            "utf8",
          ),
        ).toBe("export const fixture = 73;\n");
        if (mode === "ci-env")
          expect(await readFile(join(project, ".npmrc"), "utf8")).toContain(
            "${NODE_AUTH_TOKEN}",
          );
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
