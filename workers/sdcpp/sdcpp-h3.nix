# stable-diffusion.cpp (Vulkan) at an upstream commit newer than nixpkgs: native HyperFlow H3 Flash support
# (two-time conditioning, `--sigmas hyperflow-h3-flash-N`) landed in 80c4707, after nixpkgs' master-1043.
# Built from the nixpkgs package so the toolchain and Vulkan setup are the same. Used by local/minimax-h3*.
# Realise once on the GPU box: nix build --impure --no-link --expr "import ./sdcpp-h3.nix"
let
  pkgs = (builtins.getFlake "github:NixOS/nixpkgs/f4a03c008967841f2a0b3cb7c436fc6fc31671f6").legacyPackages.x86_64-linux;
  rev = "32d516c0197ed5ca31305b8575e14eb1451fad33";
in
pkgs.stable-diffusion-cpp-vulkan.overrideAttrs (old: {
  version = "master-${builtins.substring 0 7 rev}";
  src = pkgs.fetchFromGitHub {
    owner = "leejet";
    repo = "stable-diffusion.cpp";
    inherit rev;
    fetchSubmodules = true;
    hash = "sha256-mol5vbiySg45n0bnuQGDniQHfWvwlPDyDe9ixkxFlzA=";
  };
})
