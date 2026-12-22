# Bun 1.5.0 for the dev shell and the package, on top of the nixpkgs build of an
# older Bun. The pinned nixpkgs has no 1.5.0 yet, so the official release zips
# come through fetchurl. The hashes are those of the release's SHASUMS256.txt.
# x86_64 takes the baseline build, as nixpkgs does. Delete this file, and use
# pkgs.bun again, when the pinned nixpkgs has 1.5.0 or later.
{
  bun,
  fetchurl,
  stdenvNoCC,
}:
let
  version = "1.5.0";
  zips = {
    aarch64-linux = {
      name = "bun-linux-aarch64.zip";
      hash = "sha256-JPAjC8twdHz0iSAZeiK6TgV9Z2NjgaOnZLanf3Bi8Vk=";
    };
    x86_64-linux = {
      name = "bun-linux-x64-baseline.zip";
      hash = "sha256-leV+7L4V1FcLA1O60Onu4zZWyKTlM67oZ3ga2+LacB0=";
    };
  };
  zip = zips.${stdenvNoCC.hostPlatform.system};
in
bun.overrideAttrs {
  inherit version;
  src = fetchurl {
    url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/${zip.name}";
    inherit (zip) hash;
  };
}
