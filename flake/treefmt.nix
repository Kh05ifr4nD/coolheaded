{ pkgs, ... }:
let
  rootMarkdown = [
    "AGENTS.md"
    "README.md"
  ];
in
{
  programs = {
    cue.enable = true;
    nixfmt = {
      enable = true;
      package = pkgs.nixfmt;
      strict = true;
    };
    "rumdl-format" = {
      enable = true;
      includes = rootMarkdown;
      package = pkgs.rumdl;
    };
    shfmt = {
      enable = true;
      includes = [
        "lib/package.sh"
        "packages/furyBrowser/script/checkMacos.sh"
      ];
      package = pkgs.shfmt;
    };
  };

  settings = {
    formatter.bun = {
      command = "${pkgs.bun}/bin/bun";
      options = [
        "fmt"
        "--no-script"
      ];
      includes = [
        "*.ts"
        "*.mjs"
        "*.json"
        "*.jsonc"
        "*.md"
        "*.yml"
        "*.yaml"
      ];
      excludes = rootMarkdown;
    };
    excludes = [
      "**/.gitignore"
      "flake.lock"
    ];
  };
}
