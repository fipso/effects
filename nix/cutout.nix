# What cutout/ runs on: Python, uv and ffmpeg, and in lib/ the system
# libraries PyTorch's ROCm wheel loads but doesn't bundle (the wheel is
# built for a usual Linux, where these sit in /usr/lib; on NixOS they don't).
# The Python packages themselves come from cutout/uv.lock: cutout/run puts
# this on PATH and LD_LIBRARY_PATH and syncs the venv from the lock.
{ pkgs ? (builtins.getFlake "nixpkgs").legacyPackages.${builtins.currentSystem} }:
let
  libs = pkgs.symlinkJoin {
    name = "effects-cutout-libs";
    paths = with pkgs; [
      stdenv.cc.cc.lib # libstdc++, libgcc_s
      zlib
      zstd.out
      bzip2.out
      xz.out # liblzma
      numactl # libnuma (ROCm)
      libdrm.out # (ROCm)
      elfutils.out # libelf (ROCm)
      libGL # (opencv)
      glib.out # (opencv)
    ];
  };
in
pkgs.runCommand "effects-cutout-env" { } ''
  mkdir -p $out/bin
  ln -s ${pkgs.python313}/bin/python3.13 $out/bin/python3.13
  ln -s ${pkgs.uv}/bin/uv $out/bin/uv
  ln -s ${pkgs.ffmpeg}/bin/ffmpeg ${pkgs.ffmpeg}/bin/ffprobe $out/bin/
  ln -s ${libs}/lib $out/lib
''
