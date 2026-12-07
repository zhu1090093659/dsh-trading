//go:build windows

package preflight

import (
	"fmt"
	"os"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
)

func Missing() bool { _, ok := Locate(RootsFor(os.Getenv)); return !ok }

func Guide() int {
	fmt.Fprintln(os.Stderr, "[preflight] "+MissingLine(RootsFor(os.Getenv)))
	logErr := func(err error) {
		if err != nil {
			fmt.Fprintln(os.Stderr, "[preflight] showing the WebView2 guidance failed: "+err.Error())
		}
	}
	mygo.App.WhenReady(func() {
		go func() {
			logErr(Run(Effects{
				Ask: func(p Prompt) (int, error) {
					res, err := mygo.Dialog.Message(mygo.MessageOptions{
						Type: mygo.MessageWarning, Title: p.Title, Message: p.Message, Detail: p.Detail,
						Buttons: p.Buttons, DefaultButton: ActionOpen, CancelButton: ActionQuit,
					})
					if err != nil {
						return ActionQuit, err
					}
					return res.Button, nil
				},
				Open: mygo.Shell.OpenExternal,
				Copy: func(text string) error { return mygo.Clipboard.Write(transfer.TextData(text)) },
			}))
			mygo.App.Quit()
		}()
	})
	logErr(mygo.App.Run())
	return 1
}
