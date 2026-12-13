# xtool 2 builds the iPhone app's Xcode project on Linux (scripts/ios-package.ts, ios/README.md,
# "Release"). nixpkgs does not package xtool or a Swift toolchain that works on aarch64-linux, so
# this fetches both pinned releases. aarch64-linux only.
#
# The wrapper runs xtool in a bubblewrap sandbox, for two reasons:
# - xtool 2 replaces the Darwin SDK of xtool 1 in ~/.swiftpm/swift-sdks, which other projects on the
#   same machine may use. The sandbox puts private folders over ~/.swiftpm, ~/.config/xtool and
#   ~/.cache/xtool, in $AGENTSPLIT_XTOOL_HOME (default ~/.local/state/agentsplit-xtool).
# - xtool 2 writes the whole process environment into its error lines. The wrapper starts xtool with
#   an empty environment, so no secret of the caller can reach a log.
{
  lib,
  stdenvNoCC,
  fetchurl,
  appimageTools,
  buildFHSEnv,
  writeShellApplication,
  ncurses,
  bubblewrap,
}:
let
  # swift.org's prebuilt toolchain for Fedora 41. Its clang looks for glibc's and GCC's files in
  # /usr, so it runs inside the FHS environment below.
  swiftToolchain = stdenvNoCC.mkDerivation {
    pname = "swift-toolchain";
    version = "6.4.1";
    src = fetchurl {
      url = "https://download.swift.org/swift-6.4.1-release/fedora41-aarch64/swift-6.4.1-RELEASE/swift-6.4.1-RELEASE-fedora41-aarch64.tar.gz";
      hash = "sha256-lWWmHomP1qh1762o3DEbco3RUMBudcgjnGyjTO6EcNs=";
    };
    dontConfigure = true;
    dontBuild = true;
    dontFixup = true;
    # SwiftPM finds libclang relative to the folder above usr/.
    installPhase = "mkdir -p $out && cp -a usr $out/";
  };

  xtoolApp = appimageTools.extractType2 {
    pname = "xtool";
    version = "2.0.0-beta.2";
    src = fetchurl {
      url = "https://github.com/xtool-org/xtool/releases/download/2.0.0-beta.2/xtool-aarch64.AppImage";
      hash = "sha256-lU2ka5g/h1lr+FADZbK1RYsn1TlPlcbsV5Qju2kOyRA=";
    };
  };

  # The toolchain links against Fedora's ncurses layout: narrow libncurses.so.6 and a separate
  # libtinfo.so.6.
  ncursesFedora = (ncurses.override { unicodeSupport = false; }).overrideAttrs (old: {
    configureFlags = old.configureFlags ++ [ "--with-termlib" ];
  });

  env = buildFHSEnv {
    name = "xtool-env";
    targetPkgs = p: [
      p.glibc
      p.glibc.dev
      p.linuxHeaders
      p.gcc.cc
      p.gcc.cc.lib
      p.binutils
      ncursesFedora
      p.libxml2_13
      p.zlib
      p.sqlite
      p.curl
      p.libuuid
      p.libedit
      p.python3
      p.gitMinimal
      p.gmp
      p.e2fsprogs
      p.openssl
      p.zip
      p.unzip
      p.xz
      p.cpio
    ];
    extraOutputsToInstall = [ "dev" ];
    runScript = "${xtoolApp}/AppRun";
  };
in
writeShellApplication {
  name = "xtool";
  text = ''
    state="''${AGENTSPLIT_XTOOL_HOME:-$HOME/.local/state/agentsplit-xtool}"
    for dir in .swiftpm .config/xtool .cache/xtool; do mkdir -p "$state/$dir" "$HOME/$dir"; done
    # xtool's event loop cannot watch /dev/null, so stdin is an empty pipe.
    : | exec env -i HOME="$HOME" USER="$USER" TERM=dumb LANG=C.UTF-8 \
      PATH="${swiftToolchain}/usr/bin:/run/current-system/sw/bin" \
      ${lib.getExe bubblewrap} --dev-bind / / \
      --bind "$state/.swiftpm" "$HOME/.swiftpm" \
      --bind "$state/.config/xtool" "$HOME/.config/xtool" \
      --bind "$state/.cache/xtool" "$HOME/.cache/xtool" \
      --chdir "$PWD" ${lib.getExe env} "$@"
  '';
}
