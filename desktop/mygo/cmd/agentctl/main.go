// Command agentctl drives a running DSH Trading mygo shell over MYGO_AUTOMATION.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/dshtrading/desktop-mygo/internal/automation"
)

const usage = "Usage: agentctl [-socket path] [-window id] <windows|eval <js>|capture <png>|idle [dur]|tree>"

var errUsage = errors.New("usage")

func main() {
	if err := run(os.Args[1:]); err != nil {
		if errors.Is(err, errUsage) {
			fmt.Fprintln(os.Stderr, usage)
			os.Exit(2)
		}
		fmt.Fprintln(os.Stderr, "agentctl: "+err.Error())
		os.Exit(1)
	}
}

func run(args []string) error {
	fs := flag.NewFlagSet("agentctl", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	socket := fs.String("socket", os.Getenv(automation.Env), "")
	window := fs.Int("window", 0, "")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Println(usage)
			return nil
		}
		return fmt.Errorf("%w: %v", errUsage, err)
	}
	rest := fs.Args()
	if len(rest) == 0 {
		return fmt.Errorf("%w: no command", errUsage)
	}
	if *socket == "" {
		return fmt.Errorf("no socket: set %s or pass -socket", automation.Env)
	}
	client, err := automation.Dial(*socket)
	if err != nil {
		return err
	}
	defer client.Close()

	printJSON := func(v any) error {
		data, err := json.MarshalIndent(v, "", "  ")
		if err == nil {
			fmt.Println(string(data))
		}
		return err
	}
	cmd, argv := rest[0], rest[1:]
	switch cmd {
	case "windows":
		wins, err := client.Windows()
		if err != nil {
			return err
		}
		return printJSON(wins)
	case "eval", "tree":
		var raw json.RawMessage
		if cmd == "eval" {
			if len(argv) != 1 {
				return fmt.Errorf("%w: eval takes one script", errUsage)
			}
			raw, err = client.Eval(*window, argv[0])
		} else {
			raw, err = client.Tree(*window)
		}
		if err == nil {
			fmt.Println(string(raw))
		}
		return err
	case "capture":
		if len(argv) != 1 {
			return fmt.Errorf("%w: capture takes one output file", errUsage)
		}
		cap, err := client.Capture(*window)
		if err != nil {
			return err
		}
		if err := os.WriteFile(argv[0], cap.PNG, 0o644); err != nil {
			return err
		}
		return printJSON(struct {
			Path   string `json:"path"`
			Bytes  int    `json:"bytes"`
			Width  int    `json:"width"`
			Height int    `json:"height"`
		}{argv[0], len(cap.PNG), cap.Width, cap.Height})
	case "idle":
		timeout := 2 * time.Second
		if len(argv) > 1 {
			return fmt.Errorf("%w: idle takes at most one timeout", errUsage)
		}
		if len(argv) == 1 {
			if timeout, err = time.ParseDuration(argv[0]); err != nil {
				return fmt.Errorf("%w: idle %q", errUsage, argv[0])
			}
		}
		if err := client.Idle(*window, timeout); err != nil {
			return err
		}
		return printJSON(struct {
			Settled bool `json:"settled"`
		}{true})
	}
	return fmt.Errorf("%w: unknown command %q", errUsage, cmd)
}
