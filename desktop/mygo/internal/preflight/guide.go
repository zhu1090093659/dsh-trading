package preflight

const (
	ActionOpen = iota
	ActionCopy
	ActionQuit
)

type Prompt struct {
	Title, Message, Detail string
	Buttons                []string
}

func Guidance() Prompt {
	return Prompt{
		Title:   "DSH Trading",
		Message: "Microsoft Edge WebView2 Runtime is missing / 缺少 Microsoft Edge WebView2 运行时",
		Detail: "DSH Trading 的窗口由 Microsoft Edge WebView2 渲染，这台机器上没有安装该运行时。\n" +
			"This window is drawn by Microsoft Edge WebView2, which this machine does not have.\n\n" +
			"Windows 10 需要安装一次；Windows 11 通常自带，缺失说明安装已损坏，重新安装可修复。\n" +
			"Windows 10 does not include it; Windows 11 usually does, so a missing one there is an installation to repair.\n\n" +
			"下载地址 / Download: " + Download,
		Buttons: []string{"打开下载页 / Open the download page", "复制地址 / Copy the link", "退出 / Quit"},
	}
}

type Effects struct {
	Ask  func(Prompt) (int, error)
	Open func(string) error
	Copy func(string) error
}

func Run(e Effects) error {
	var failure error
	keep := func(err error) {
		if failure == nil {
			failure = err
		}
	}
	for {
		button, err := e.Ask(Guidance())
		if err != nil {
			return err
		}
		switch button {
		case ActionOpen:
			keep(e.Open(Download))
		case ActionCopy:
			keep(e.Copy(Download))
		default:
			return failure
		}
	}
}
