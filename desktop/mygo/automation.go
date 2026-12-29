package main

// The mygo automation plugin is the shell's agent channel: it listens on a
// Unix domain socket and answers windows, tree, eval, capture and idle (see
// internal/automation for the client and cmd/agentctl for the command).
//
// In mygo v1.0.0-beta.15+ (v1.0.0-beta.18), leaving MYGO_AUTOMATION unset on
// desktop advertises a user-private discovery socket (mode 0700/0600 on Unix,
// private user DACL on Windows, removed on quit) discoverable by
// `mygo-automation list` / `open --pid`. Setting MYGO_AUTOMATION binds that
// explicit socket path and opts out of discovery.
//
// The import is unconditional, so the switch that decides whether the channel
// exists is the build's: mygo build -debug and MYGO_INSPECTOR=1 mygo build keep
// the inspector and with it the plugin, while a release build without it passes
// -tags mygo_noinspector and the plugin's own off.go says the channel is not
// there instead of leaving a client waiting.
import (
	_ "github.com/egoist/mygo/plugins/automation"
)
