# Replit build environment. better-sqlite3 is a native addon — when no prebuilt
# binary matches (Nix's libc detection often makes prebuild-install give up),
# node-gyp compiles it from source and needs python3 + a C++ toolchain.
{ pkgs }: {
  deps = [
    pkgs.nodejs_22
    pkgs.python3
    pkgs.gcc
    pkgs.gnumake
  ];
}
