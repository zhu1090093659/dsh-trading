package launch

import (
	"strconv"
	"strings"
	"time"
)

type ExitDiagnostic struct {
	Message         string
	MissingVCRedist bool
}

func ExitDiagnosticFor(code *int, signal, goos string) ExitDiagnostic {
	if goos == "win32" && code != nil && (*code == 3221225781 || *code == -1073741515) {
		return ExitDiagnostic{
			Message:         "后台服务进程启动失败（错误代码 0xC0000135: STATUS_DLL_NOT_FOUND），缺少 Microsoft Visual C++ 2015-2022 运行库（x64）。",
			MissingVCRedist: true,
		}
	}
	if signal != "" {
		return ExitDiagnostic{Message: "后台服务进程被系统信号终止: " + signal}
	}
	if code != nil && *code != 0 {
		return ExitDiagnostic{Message: "后台服务进程异常退出，退出码: " + strconv.Itoa(*code)}
	}
	return ExitDiagnostic{Message: "后台服务进程意外停止。"}
}

func FormatExitLine(code *int, signal string, shellInitiated bool, elapsed time.Duration, message string) string {
	codeText, sigText, initiator := "null", "null", "host"
	if code != nil {
		codeText = strconv.Itoa(*code)
	}
	if signal != "" {
		sigText = signal
	}
	if shellInitiated {
		initiator = "shell"
	}
	parts := []string{"[desktop] host exited: code=" + codeText, "signal=" + sigText, "initiatedBy=" + initiator}
	if elapsed >= 0 {
		parts = append(parts, "after="+strconv.FormatInt(elapsed.Milliseconds(), 10)+"ms")
	}
	return strings.Join(parts, " ") + " (" + message + ")"
}
