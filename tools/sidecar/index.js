const Module = require("node:module");
const path = require("node:path");
const readline = require("node:readline");
const { createInternalDiagnostic, createRequestDiagnostic } = require("./lib/diagnostics");
const { createTransformerList, flattenIntoTransformers, getPluginConfigs } = require("./lib/plugins");
const { SidecarProjectSession, SidecarServer } = require("./lib/session");

let redirectedTypeScriptPath;
let resolveHookInstalled = false;

function setTypeScriptRedirect(targetPath) {
  redirectedTypeScriptPath = targetPath;
  if (!targetPath || resolveHookInstalled) {
    return;
  }
  const origResolveFilename = Module._resolveFilename;
  Module._resolveFilename = function rotorResolveFilename(request, parent, isMain, options) {
    if (request === "typescript" && redirectedTypeScriptPath) {
      return redirectedTypeScriptPath;
    }
    return origResolveFilename.call(this, request, parent, isMain, options);
  };
  const origLoad = Module._load;
  Module._load = function rotorLoad(request, parent, isMain) {
    if (request === "typescript" && redirectedTypeScriptPath) {
      return origLoad.call(this, redirectedTypeScriptPath, parent, isMain);
    }
    return origLoad.call(this, request, parent, isMain);
  };
  resolveHookInstalled = true;
}

function isUnsupportedNativeTypeScript(mod) {
  if (!mod || typeof mod !== "object") {
    return false;
  }
  if (typeof mod.createLanguageService === "function") {
    return false;
  }
  const major = parseInt(String(mod.version ?? "").split(".")[0], 10);
  return Number.isFinite(major) && major >= 7;
}

function hasCompilerAPI(mod) {
  return Boolean(
    mod &&
      typeof mod.createLanguageService === "function" &&
      typeof mod.createDocumentRegistry === "function" &&
      typeof mod.getParsedCommandLineOfConfigFile === "function",
  );
}

// resolveTypeScript loads the same `typescript` module instance the project's
// plugins resolve, so factory nodes and the transform context share one
// implementation (upstream roblox-ts guarantees this by construction).
// TypeScript 7+ is a native Go binary whose root export only carries version
// metadata (no JS compiler API). When the project's `typescript` is TS 7+,
// fall back to `@typescript/typescript6`, a nested `roblox-ts` TypeScript
// copy, or the sidecar's own copy, and redirect `require("typescript")` so
// transformer plugins share that same JS compiler instance.
function resolveTypeScript(projectDir) {
  setTypeScriptRedirect(undefined);
  let nativeTsVersion;
  let firstError;

  if (typeof projectDir === "string" && projectDir.length > 0) {
    try {
      const resolvedPath = require.resolve("typescript", { paths: [projectDir] });
      const mod = require(resolvedPath);
      if (!isUnsupportedNativeTypeScript(mod)) {
        setTypeScriptRedirect(undefined);
        return mod;
      }
      nativeTsVersion = String(mod.version);
    } catch (error) {
      firstError = error;
    }
  }

  const fallbacks = [];
  if (typeof projectDir === "string" && projectDir.length > 0) {
    fallbacks.push({ spec: "@typescript/typescript6", paths: [projectDir] });
    fallbacks.push({ spec: "typescript", paths: [path.join(projectDir, "node_modules", "roblox-ts")] });
  }
  fallbacks.push({ spec: "typescript", paths: [__dirname] });

  for (const candidate of fallbacks) {
    try {
      const resolvedPath = require.resolve(candidate.spec, { paths: candidate.paths });
      const mod = require(resolvedPath);
      if (hasCompilerAPI(mod)) {
        setTypeScriptRedirect(nativeTsVersion ? resolvedPath : undefined);
        return mod;
      }
    } catch (error) {
      if (!firstError) {
        firstError = error;
      }
    }
  }

  setTypeScriptRedirect(undefined);
  if (nativeTsVersion) {
    const error = new Error(
      `The project's installed \`typescript\` (${nativeTsVersion}) does not expose the JavaScript compiler API required by TypeScript transformer plugins (TypeScript 7+ is a native binary).\n` +
        `Install \`@typescript/typescript6\` (or pin \`typescript\` to 5.x/6.x) so transformer plugins can run.`,
    );
    error.code = "ROTOR_TS_UNSUPPORTED_VERSION";
    error.tsVersion = nativeTsVersion;
    throw error;
  }

  throw firstError ?? new Error("Cannot find module 'typescript'");
}

function transformSourceFiles(tsApi, program, sourceFiles, transforms) {
  const session = new SidecarProjectSession(tsApi, process.cwd(), process.cwd());
  return session.transformSourceFiles(program, sourceFiles, transforms);
}

function serveStdio(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const server = options.server ?? new SidecarServer(options.ts ?? resolveTypeScript);
  const lineReader = readline.createInterface({
    input,
    crlfDelay: Infinity,
  });

  lineReader.on("line", (line) => {
    if (!line.trim()) {
      return;
    }

    let response;
    try {
      const request = JSON.parse(line);
      response = server.handleRequest(request);
    } catch (error) {
      response = {
        diagnostics: [
          error instanceof SyntaxError
            ? createRequestDiagnostic(`invalid JSON request: ${error.message}`)
            : createInternalDiagnostic(error),
        ],
        transformed: [],
      };
    }

    output.write(`${JSON.stringify(response)}\n`);
  });

  return lineReader;
}

module.exports = {
  SidecarProjectSession,
  SidecarServer,
  createTransformerList,
  flattenIntoTransformers,
  getPluginConfigs,
  resolveTypeScript,
  serveStdio,
  transformSourceFiles,
};
