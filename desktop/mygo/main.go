// Command dsh-trading is the mygo desktop shell of dsh-trading.
package main

import (
	"fmt"
	"os"

	"github.com/dshtrading/desktop-mygo/internal/preflight"
	"github.com/dshtrading/desktop-mygo/internal/shell"
	_ "github.com/dshtrading/desktop-mygo/locales"
)

const appName = "dsh-trading"

func main() {
	// On Windows the window is a WebView2 page, so the runtime is asked for
	// before the shell starts: without it no window can show, and the guidance
	// window says where the runtime comes from instead of the shell dying on a
	// line of stderr.
	if preflight.Missing() {
		os.Exit(preflight.Guide())
	}
	if err := shell.New(shell.Options{Name: appName, StateKey: "main"}).Run(); err != nil {
		fmt.Fprintln(os.Stderr, "dsh-trading: "+err.Error())
		os.Exit(1)
	}
}
