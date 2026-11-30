# Piko management CLI

For installation, follow the [macOS and Linux shell guide](../README.md#macos-and-linux) or the [Windows PowerShell guide](../README.md#windows-with-powershell).

During development, run `node cli/piko.ts status` from the repository root with the Node version in the [development setup](../README.md#development). Use a temporary
`PIKO_NEXT_STORAGE` for testing. No-argument startup opens the interactive menu
in a TTY. `start` starts or reuses the service and returns; `status` does not start
anything. `stop` refuses to interrupt live terminals or a different Piko build.
`extension` prints the folder to load in Chrome developer mode.
`piko .` registers the terminal's current directory in the side panel's folder menu.

To link elements in a running app to their source files, prefix the project's dev command with `piko source run --`, then check the bound page in Chrome. See the [Source Link guide](../README.md#link-a-vite-or-webpack-development-page-to-its-source).

Type-check this entrypoint with `npx tsc -p cli`. The service discovery file
contains a bearer credential; do not paste it into issues or terminal output.
