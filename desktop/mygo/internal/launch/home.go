package launch

import (
	"path/filepath"
	"strings"
)

const TradingHomeMarker = "-trading"

type HomeSelection struct {
	Home    string
	Ignored string
}

func SelectDshHome(getenv func(string) string, homedir string) HomeSelection {
	tradingHome := filepath.Join(homedir, ".dsh-trading")
	configured := strings.TrimSpace(getenv("DSH_HOME"))
	if configured == "" {
		return HomeSelection{Home: tradingHome}
	}
	if !strings.Contains(configured, TradingHomeMarker) {
		return HomeSelection{Home: tradingHome, Ignored: configured}
	}
	for _, prefix := range []string{"~/", `~\`} {
		if rest, ok := strings.CutPrefix(configured, prefix); ok {
			return HomeSelection{Home: filepath.Join(homedir, rest)}
		}
	}
	if abs, err := filepath.Abs(configured); err == nil {
		return HomeSelection{Home: abs}
	}
	return HomeSelection{Home: configured}
}
