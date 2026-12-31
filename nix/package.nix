# The production build: the client build, the
# server and the SQL migrations, plus a launcher that runs the server on the
# flake's Bun (nix/bun.nix). The output holds only dist/, because the server
# needs no node_modules at run time.
#
# The server is compiled ahead of time (`bun run compile`). It then needs about
# half the memory and 30% less CPU than its bundle (docs/CAPACITY.md). A compiled
# file runs only on the same Bun and the same kind of processor, so each system
# compiles its own. An x86_64 build on the aarch64 dev box does that under
# emulation, in about two minutes.
#
# Dependencies: node_modules is a fixed-output derivation (FOD) that runs
# `bun install --frozen-lockfile` with network access, and Nix checks its
# output against the hash below. We chose this over a generator such as
# bun2nix because it needs no extra flake input and no generated file to keep
# in step with bun.lock: bun.lock stays the one source of truth, and a changed
# lockfile only changes the hash. The cost is that the hash must be updated by
# hand after each dependency change (see `nodeModulesHashes`). Each system
# installs its own native optional packages (Rolldown, Lightning CSS, the
# Tailwind oxide), so each system has its own hash; `--cpu` and `--os` make
# the install the same on every build machine.
{
  lib,
  stdenvNoCC,
  bun,
  cacert,
  makeWrapper,
}:
let
  # After a change to package.json or bun.lock: set the hash of the dev box's
  # system to lib.fakeHash, build .#agentsplit, and copy the hash that Nix
  # reports. The x86_64 hash was taken on aarch64 with `--cpu=x64`
  # (`nix build .#agentsplit.nodeModules-x86_64`), which installs the same files.
  nodeModulesHashes = {
    aarch64-linux = "sha256-0OyCwsOamuYmAmNe/vFONp8CaaPmk4stUAPzYEBPnE8=";
    x86_64-linux = "sha256-h8XDokPkwd7Fs+nFmRiKOB04eAwL5hD1ZIT6C2g1EA4=";
  };
  bunCpu = {
    aarch64-linux = "arm64";
    x86_64-linux = "x64";
  };

  root = ../.;
  # Only the files that the build reads, so a change to docs or tests does not rebuild the package.
  installSrc = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions [
      (root + "/package.json")
      (root + "/bun.lock")
      (root + "/bunfig.toml")
    ];
  };
  buildSrc = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions [
      (root + "/package.json")
      (root + "/bun.lock")
      (root + "/bunfig.toml")
      (root + "/tsconfig.json")
      (root + "/vite.config.ts")
      (root + "/index.html")
      (root + "/public")
      (root + "/src")
      (root + "/db")
      (root + "/scripts/build-server.ts")
    ];
  };
  version = (lib.importJSON (root + "/package.json")).version;

  nodeModulesFor =
    { system, hash }:
    stdenvNoCC.mkDerivation {
      pname = "agentsplit-node-modules";
      inherit version;
      src = installSrc;
      nativeBuildInputs = [
        bun
        cacert
      ];
      dontConfigure = true;
      buildPhase = ''
        runHook preBuild
        export HOME="$TMPDIR"
        # package.json trusts no lifecycle scripts.
        bun install --frozen-lockfile --ignore-scripts --no-progress \
          --cache-dir="$TMPDIR/bun-cache" --os=linux --cpu=${bunCpu.${system}}
        runHook postBuild
      '';
      installPhase = ''
        runHook preInstall
        # Bun's own cache folder holds install times, which would change the hash.
        rm -rf node_modules/.cache
        mkdir -p "$out"
        cp -R node_modules "$out/"
        runHook postInstall
      '';
      # A fixed output must not refer to the store, so no shebang patching.
      dontFixup = true;
      outputHashMode = "recursive";
      outputHashAlgo = "sha256";
      outputHash = hash;
    };

  system = stdenvNoCC.hostPlatform.system;
  nodeModules = nodeModulesFor {
    inherit system;
    hash = nodeModulesHashes.${system};
  };
in
stdenvNoCC.mkDerivation {
  pname = "agentsplit";
  inherit version;
  src = buildSrc;
  nativeBuildInputs = [
    bun
    makeWrapper
  ];
  dontConfigure = true;
  buildPhase = ''
    runHook preBuild
    export HOME="$TMPDIR"
    cp -R ${nodeModules}/node_modules node_modules
    chmod -R u+w node_modules
    # The .bin launchers start with `#!/usr/bin/env node`, and the sandbox has
    # no /usr/bin/env. Point them at Bun, as the Bun image's `node` link does.
    mkdir -p "$TMPDIR/bin"
    ln -s ${lib.getExe bun} "$TMPDIR/bin/node"
    export PATH="$TMPDIR/bin:$PATH"
    for launcher in node_modules/.bin/*; do
      patchShebangs "$(readlink -f "$launcher")"
    done
    bun run build
    bun run compile
    # The bundle of the server is only for profiles and comparisons (docs/CAPACITY.md).
    rm dist/server/server.js dist/server/server.js.map
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/share/agentsplit" "$out/bin"
    cp -R dist/server dist/client dist/migrations "$out/share/agentsplit/"
    # The settings of every run; the service adds the rest.
    makeWrapper ${lib.getExe bun} "$out/bin/agentsplit-server" \
      --add-flags "--aot-program-file $out/share/agentsplit/server/server.aot" \
      --set-default NODE_ENV production \
      --set-default TZ UTC \
      --set-default CLIENT_DIR "$out/share/agentsplit/client" \
      --set-default MIGRATIONS_DIR "$out/share/agentsplit/migrations"
    # The operator commands (src/server/main/admin.ts), which agentsplit-delete-account runs.
    # --no-install: the bundle leaves optional imports to runtime, such as Better
    # Auth's import("@opentelemetry/api") in a try/catch. With no node_modules,
    # Bun would install them, and on a read-only file system that stops the
    # process ("bun is unable to write files: ReadOnlyFileSystem").
    makeWrapper ${lib.getExe bun} "$out/bin/agentsplit-admin" \
      --add-flags "--no-install $out/share/agentsplit/server/admin.js" \
      --set-default NODE_ENV production \
      --set-default TZ UTC
    runHook postInstall
  '';
  passthru = {
    inherit nodeModules;
    # The x86_64 install on any build machine, to take its hash (see nodeModulesHashes).
    nodeModules-x86_64 = nodeModulesFor {
      system = "x86_64-linux";
      hash = nodeModulesHashes.x86_64-linux;
    };
  };
  meta = {
    description = "AgentSplit server and client build";
    mainProgram = "agentsplit-server";
    platforms = builtins.attrNames nodeModulesHashes;
  };
}
